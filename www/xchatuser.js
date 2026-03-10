const CONNECTION_STATES = {
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  CONNECTED: 'connected',
  FAILED: 'failed',
  CLOSED: 'closed'
};

const transferProtocol = (typeof window !== 'undefined' && window.TransferProtocol) ? window.TransferProtocol : null;
const transferAdaptive = (typeof window !== 'undefined' && window.TransferAdaptive) ? window.TransferAdaptive : null;

const CONTROL_CHANNEL_LABEL = 'control';
const FILE_CHANNEL_LABEL = 'file';
const LEGACY_CHANNEL_LABEL = 'chat';

const DEFAULT_CHUNK_SIZE = transferProtocol ? transferProtocol.DEFAULT_CHUNK_SIZE : 256 * 1024;
const DEFAULT_PACKET_SIZE = transferProtocol ? transferProtocol.DEFAULT_PACKET_SIZE : 16 * 1024;
const DEFAULT_SEND_WINDOW = transferProtocol ? transferProtocol.DEFAULT_SEND_WINDOW : 8;
const DEFAULT_MAX_BUFFERED_AMOUNT = transferProtocol ? transferProtocol.DEFAULT_MAX_BUFFERED_AMOUNT : 8 * 1024 * 1024;
const DEFAULT_BUFFERED_LOW_THRESHOLD = transferProtocol ? transferProtocol.DEFAULT_BUFFERED_LOW_THRESHOLD : 2 * 1024 * 1024;
const FILE_CHANNEL_COUNT = transferProtocol ? transferProtocol.FILE_CHANNEL_COUNT : 4;
const ACK_BATCH_SIZE = transferProtocol ? transferProtocol.ACK_BATCH_SIZE : 32;
const ACK_FLUSH_INTERVAL_MS = transferProtocol ? transferProtocol.ACK_FLUSH_INTERVAL_MS : 120;
const MIN_CHUNK_SIZE = 32 * 1024;
const MAX_CHUNK_SIZE = 256 * 1024;
const MIN_SEND_WINDOW = 4;
const MAX_SEND_WINDOW = 64;
const FILE_END_CONFIRM_TIMEOUT_MS = 120000;
const FILE_END_RESEND_INTERVAL_MS = 2500;
const FILE_END_MAX_RESEND = 32;
const DUPLICATE_FILE_END_ACK_WINDOW_MS = 180000;
const ACK_TIMEOUT_MIN_MS = 1200;
const ACK_TIMEOUT_MAX_MS = 6000;
const ACK_TIMEOUT_MULTIPLIER = 6;
const INFLIGHT_WATCHDOG_INTERVAL_MS = 500;
const CHUNK_RESEND_MAX_ATTEMPTS = 8;
const MISSING_AUDIT_INTERVAL_MS = 1500;
const MISSING_REQUEST_MIN_INTERVAL_MS = 1200;
const MISSING_REQUEST_MAX_ROUNDS = 64;

const controlConnOption = {
  ordered: true
};

const fileConnOption = {
  // Use reliable unordered delivery to avoid HOL blocking while keeping transport reliability.
  ordered: false
};
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function createChunkPolicy() {
  if (transferAdaptive && typeof transferAdaptive.createChunkPolicy === 'function') {
    return transferAdaptive.createChunkPolicy();
  }

  return {
    resolveChunkSizeByRtt(rttMs, fileSizeBytes) {
      const safeRtt = Number.isFinite(rttMs) ? rttMs : 80;
      const safeFileSize = Number.isFinite(fileSizeBytes) ? fileSizeBytes : 0;
      let chunkSize = safeRtt < 10 ? 64 * 1024 : 128 * 1024;
      if (safeRtt >= 120) {
        chunkSize = 64 * 1024;
      }
      if (safeFileSize >= 2 * 1024 * 1024 * 1024) {
        chunkSize = Math.max(chunkSize, 256 * 1024);
      } else if (safeFileSize >= 512 * 1024 * 1024) {
        chunkSize = Math.max(chunkSize, 128 * 1024);
      }
      return chunkSize;
    },
    resolvePacketSizeByRtt(rttMs, chunkSize) {
      const safeRtt = Number.isFinite(rttMs) ? rttMs : 80;
      const safeChunkSize = Math.max(16 * 1024, Math.floor(Number(chunkSize) || 0));
      if (safeRtt < 50) {
        return Math.min(64 * 1024, safeChunkSize);
      }
      if (safeRtt < 120) {
        return Math.min(32 * 1024, safeChunkSize);
      }
      return Math.min(16 * 1024, safeChunkSize);
    },
    resolveInitialWindowByRtt(rttMs, chunkSize, fileSizeBytes) {
      const safeRtt = Number.isFinite(rttMs) ? rttMs : 80;
      const resolvedChunkSize = Math.max(
        16 * 1024,
        Math.floor(Number(chunkSize) || this.resolveChunkSizeByRtt(safeRtt, fileSizeBytes))
      );
      const targetInflightBytes = safeRtt < 50 ? 2 * 1024 * 1024 : (safeRtt < 120 ? 1536 * 1024 : 1024 * 1024);
      return clamp(Math.round(targetInflightBytes / resolvedChunkSize), MIN_SEND_WINDOW, 32);
    }
  };
}

function createCongestionController(initialWindow) {
  if (transferAdaptive && typeof transferAdaptive.createCongestionController === 'function') {
    return transferAdaptive.createCongestionController({
      initialWindow,
      minWindow: MIN_SEND_WINDOW,
      maxWindow: MAX_SEND_WINDOW
    });
  }

  return {
    getWindow() {
      return initialWindow;
    },
    onAck() {
      return initialWindow;
    },
    onLoss() {
      return initialWindow;
    }
  };
}

function buildChunkPacket(input) {
  if (transferProtocol) {
    return transferProtocol.buildChunkPacket(input);
  }

  const payload = input.payload instanceof Uint8Array ? input.payload : new Uint8Array(input.payload);
  const packet = new Uint8Array(20 + payload.byteLength);
  const view = new DataView(packet.buffer);
  view.setUint8(0, 0x58);
  view.setUint8(1, 0x46);
  view.setUint8(2, 2);
  view.setUint8(3, 1);
  view.setUint32(4, input.index);
  view.setUint32(8, input.total);
  view.setUint16(12, input.packetIndex || 0);
  view.setUint16(14, input.packetTotal || 1);
  view.setUint32(16, payload.byteLength);
  packet.set(payload, 20);
  return packet.buffer;
}

function parseChunkPacket(packet) {
  if (transferProtocol) {
    return transferProtocol.parseChunkPacket(packet);
  }

  const packetView = packet instanceof Uint8Array ? packet : new Uint8Array(packet);
  if (packetView.byteLength < 12) {
    throw new Error('Invalid chunk packet');
  }

  const view = new DataView(packetView.buffer, packetView.byteOffset, packetView.byteLength);
  const isV2Packet = packetView.byteLength >= 20
    && view.getUint8(0) === 0x58
    && view.getUint8(1) === 0x46
    && view.getUint8(2) === 2
    && view.getUint8(3) === 1;
  const payloadOffset = isV2Packet ? 20 : 12;
  const index = isV2Packet ? view.getUint32(4) : view.getUint32(0);
  const total = isV2Packet ? view.getUint32(8) : view.getUint32(4);
  const packetIndex = isV2Packet ? view.getUint16(12) : 0;
  const packetTotal = isV2Packet ? view.getUint16(14) : 1;
  const size = isV2Packet ? view.getUint32(16) : view.getUint32(8);

  if (packetView.byteLength !== payloadOffset + size) {
    throw new Error('Invalid chunk packet size');
  }

  return {
    version: isV2Packet ? 2 : 1,
    index,
    total,
    packetIndex,
    packetTotal,
    size,
    payload: packetView.buffer.slice(packetView.byteOffset + payloadOffset, packetView.byteOffset + payloadOffset + size)
  };
}

function collectMissingChunkIndexes(chunks) {
  if (transferProtocol) {
    return transferProtocol.collectMissingChunkIndexes(chunks);
  }

  const missing = [];
  if (!Array.isArray(chunks)) {
    return missing;
  }

  for (let i = 0; i < chunks.length; i += 1) {
    if (chunks[i] == null) {
      missing.push(i);
    }
  }

  return missing;
}

function collectChunkRanges(indexes) {
  if (transferProtocol && typeof transferProtocol.collectChunkRanges === 'function') {
    return transferProtocol.collectChunkRanges(indexes);
  }

  if (!Array.isArray(indexes) || indexes.length === 0) {
    return [];
  }

  const sorted = Array.from(new Set(indexes
    .map(index => Math.floor(Number(index)))
    .filter(index => Number.isFinite(index) && index >= 0)))
    .sort((a, b) => a - b);
  const ranges = [];
  let start = sorted[0];
  let end = sorted[0];

  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i];
    if (current === end + 1) {
      end = current;
      continue;
    }
    ranges.push({ start, end });
    start = current;
    end = current;
  }

  ranges.push({ start, end });
  return ranges;
}

function expandChunkRanges(ranges) {
  if (transferProtocol && typeof transferProtocol.expandChunkRanges === 'function') {
    return transferProtocol.expandChunkRanges(ranges);
  }

  const indexes = [];
  if (!Array.isArray(ranges)) {
    return indexes;
  }

  for (const range of ranges) {
    if (!range || !Number.isFinite(range.start)) {
      continue;
    }
    const start = Math.max(0, Math.floor(range.start));
    const end = Math.max(start, Math.floor(Number.isFinite(range.end) ? range.end : start));
    for (let index = start; index <= end; index += 1) {
      indexes.push(index);
    }
  }

  return indexes;
}

function collectMissingChunkRanges(chunks) {
  if (transferProtocol && typeof transferProtocol.collectMissingChunkRanges === 'function') {
    return transferProtocol.collectMissingChunkRanges(chunks);
  }
  return collectChunkRanges(collectMissingChunkIndexes(chunks));
}

function splitChunkIntoPackets(payload, packetSize) {
  if (transferProtocol && typeof transferProtocol.splitChunkIntoPackets === 'function') {
    return transferProtocol.splitChunkIntoPackets(payload, packetSize);
  }

  const view = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const safePacketSize = Math.max(1024, Math.floor(Number(packetSize) || DEFAULT_PACKET_SIZE));
  const packets = [];
  const packetTotal = Math.max(1, Math.ceil(view.byteLength / safePacketSize));

  for (let packetIndex = 0; packetIndex < packetTotal; packetIndex += 1) {
    const start = packetIndex * safePacketSize;
    const end = Math.min(start + safePacketSize, view.byteLength);
    packets.push({
      packetIndex,
      packetTotal,
      payload: view.slice(start, end)
    });
  }

  return packets;
}

function pickFileChannelIndex(chunkIndex, channelCount) {
  if (transferProtocol && typeof transferProtocol.pickFileChannelIndex === 'function') {
    return transferProtocol.pickFileChannelIndex(chunkIndex, channelCount);
  }

  const safeCount = Math.max(1, Math.floor(Number(channelCount) || 1));
  const safeChunkIndex = Math.max(0, Math.floor(Number(chunkIndex) || 0));
  return safeChunkIndex % safeCount;
}

function assembleChunkPackets(packetList) {
  const validPackets = Array.isArray(packetList) ? packetList.filter(Boolean) : [];
  const totalBytes = validPackets.reduce((sum, item) => sum + item.byteLength, 0);
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const packet of validPackets) {
    merged.set(packet instanceof Uint8Array ? packet : new Uint8Array(packet), offset);
    offset += packet.byteLength;
  }
  return merged.buffer;
}

class XChatUser {
  id = null;
  roomId = null;
  isMe = false;
  nickname = null;

  rtcConn = null;
  connAddressTarget = null;
  connAddressMe = null;
  chatChannel = null;
  controlChannel = null;
  fileChannel = null;
  fileChannels = [];
  candidateArr = [];
  pendingRemoteCandidates = [];

  onicecandidate = () => { };
  onmessage = () => { };
  onReviceFile = () => { };
  onConnectionStateChange = () => { };

  receivedSize = 0;
  receivedChunks = [];
  fileInfo = null;

  connectionPromise = null;

  #isTransferCancelled = false;
  #transferTimeout = null;
  #expectedFileSize = 0;
  #chunkSize = DEFAULT_CHUNK_SIZE;
  #packetSize = DEFAULT_PACKET_SIZE;
  #sendWindow = DEFAULT_SEND_WINDOW;
  #maxRetries = 3;
  #totalChunks = 0;
  #pendingFile = null;
  #maxBufferedAmount = DEFAULT_MAX_BUFFERED_AMOUNT;
  #bufferedLowThreshold = DEFAULT_BUFFERED_LOW_THRESHOLD;
  #activeSendState = null;
  #lastFileReceivedAckAt = 0;
  #chunkPolicy = createChunkPolicy();
  #congestionController = createCongestionController(DEFAULT_SEND_WINDOW);
  #chunkSendTimestamps = new Map();
  #lastRttMs = 80;
  #missingAuditTimer = null;
  #fileEndSeen = false;
  #lastMissingRequestAt = 0;
  #missingRequestRounds = 0;
  #finalizeInProgress = false;
  #receivedChunkPackets = new Map();
  #pendingAckChunks = new Set();
  #ackFlushTimer = null;

  async createConnection() {
    const peerConnectionConstraints = {
      optional: [
        { googIPv6: false }
      ]
    };

    this.rtcConn = new RTCPeerConnection(window.fgdx_configuration, peerConnectionConstraints);
    this.#createManagedDataChannels();
    this.dataChannel_initEvent();

    const offer = await this.rtcConn.createOffer();
    await this.rtcConn.setLocalDescription(offer);
    this.connAddressMe = this.rtcConn.localDescription;

    this.rtcConn.onicecandidateerror = (event) => {
      console.error('ICE Candidate Error:', event, {
        errorCode: event.errorCode,
        errorText: event.errorText,
        hostCandidate: event.hostCandidate,
        url: event.url
      });
    };

    this.rtcConn.onicegatheringstatechange = () => {
      const state = this.rtcConn.iceGatheringState;
      console.log(`ICE gathering state changed: ${state}`);

      switch (state) {
        case 'new':
          console.log('Starting to gather candidates...');
          break;
        case 'gathering':
          console.log('Gathering ICE candidates...');
          break;
        case 'complete':
          console.log('ICE gathering completed');
          console.log('Final candidates:', this.candidateArr);
          break;
      }
    };

    this.rtcConn.oniceconnectionstatechange = () => {
      console.log(`ICE connection state: ${this.rtcConn.iceConnectionState}`);
    };

    if (this.rtcConn.connectionState) {
      this.rtcConn.onconnectionstatechange = () => {
        this.onConnectionStateChange(this.rtcConn.connectionState);
      };
    } else {
      this.rtcConn.oniceconnectionstatechange = this.rtcConn.onsignalingstatechange = () => {
        this.onConnectionStateChange(this.getConnectionState());
      };
    }

    this.rtcConn.onicecandidate = (event) => {
      if (event.candidate) {
        console.log('ICE Candidate Details:', {
          candidate: event.candidate.candidate,
          type: event.candidate.type,
          protocol: event.candidate.protocol,
          address: event.candidate.address,
          port: event.candidate.port,
          priority: event.candidate.priority,
          foundation: event.candidate.foundation,
          relatedAddress: event.candidate.relatedAddress,
          relatedPort: event.candidate.relatedPort
        });
        this.candidateArr.push(event.candidate);
        this.onicecandidate(event.candidate, this.candidateArr);
      } else {
        console.log('ICE gathering completed');
      }
    };

    return this;
  }

  closeConnection() {
    const channels = [this.controlChannel, ...this.fileChannels.filter(Boolean)].filter(Boolean);
    for (const channel of channels) {
      channel.onmessage = null;
      channel.onopen = null;
      channel.onclose = null;
      channel.onerror = null;
      if (typeof channel.onbufferedamountlow !== 'undefined') {
        channel.onbufferedamountlow = null;
      }
    }

    if (this.rtcConn) {
      this.rtcConn.onconnectionstatechange = null;
      this.rtcConn.close();
    }

    this.rtcConn = null;
    this.chatChannel = null;
    this.controlChannel = null;
    this.fileChannel = null;
    this.fileChannels = [];
    this.connAddressTarget = null;
    this.connAddressMe = null;
    this.connectionPromise = null;
    this.pendingRemoteCandidates = [];
    this.onicecandidate = () => { };
    this.#clearAckFlushTimer();
    this.#resetActiveSendState();
    this.#cleanupTransfer();
    this.onConnectionStateChange(CONNECTION_STATES.CLOSED);
  }

  async connectTarget(target) {
    if (!target) {
      throw new Error('connAddressTarget is null');
    }
    if (this.isMe || !this.id) {
      return this;
    }

    const currentState = this.getConnectionState();
    if (
      this.rtcConn
      && (currentState === 'connecting' || currentState === 'connected' || currentState === 'completed')
      && this.connAddressTarget
      && this.connAddressTarget.sdp === target
    ) {
      return this;
    }

    if (this.rtcConn) {
      this.closeConnection();
    }

    this.rtcConn = new RTCPeerConnection(window.fgdx_configuration);

    this.rtcConn.onicecandidate = (event) => {
      if (event.candidate) {
        this.candidateArr.push(event.candidate);
        this.onicecandidate(event.candidate, this.candidateArr);
      }
    };

    this.rtcConn.ondatachannel = (event) => {
      if (!event.channel) {
        return;
      }

      this.#assignIncomingChannel(event.channel);
      this.dataChannel_initEvent();
    };

    this.connAddressTarget = new RTCSessionDescription({ type: 'offer', sdp: target });
    await this.rtcConn.setRemoteDescription(this.connAddressTarget);

    this.connAddressMe = await this.rtcConn.createAnswer();
    await this.rtcConn.setLocalDescription(this.connAddressMe);
    await this.flushPendingRemoteCandidates();

    if (this.rtcConn.connectionState) {
      this.rtcConn.onconnectionstatechange = () => {
        console.log(`Connection state changed: ${this.rtcConn.connectionState}`);
        this.onConnectionStateChange(this.rtcConn.connectionState);
        if (this.rtcConn.connectionState === 'failed') {
          console.log('Connection failed, attempting to reconnect...');
          this.reconnect();
        }
      };
    } else {
      this.rtcConn.oniceconnectionstatechange = this.rtcConn.onsignalingstatechange = () => {
        this.onConnectionStateChange(this.getConnectionState());
      };
    }

    return this;
  }

  getConnectionState() {
    if (!this.rtcConn) {
      return null;
    }

    if (this.rtcConn.connectionState) {
      return this.rtcConn.connectionState;
    }

    let firefoxConnectionState = 'new';
    if (this.rtcConn.iceConnectionState === 'connected' || this.rtcConn.iceConnectionState === 'completed') {
      if (this.rtcConn.signalingState === 'stable') {
        firefoxConnectionState = 'connected';
      } else {
        firefoxConnectionState = 'connecting';
      }
    } else if (this.rtcConn.iceConnectionState === 'disconnected') {
      firefoxConnectionState = 'disconnected';
    } else if (this.rtcConn.iceConnectionState === 'failed') {
      firefoxConnectionState = 'failed';
    } else if (this.rtcConn.iceConnectionState === 'closed') {
      firefoxConnectionState = 'closed';
    } else if (this.rtcConn.iceConnectionState === 'new') {
      firefoxConnectionState = 'new';
    }

    return firefoxConnectionState;
  }

  addIceCandidate(candidate) {
    if (!candidate) {
      return;
    }

    if (!this.rtcConn) {
      this.pendingRemoteCandidates.push(candidate);
      return;
    }

    this.rtcConn.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {
      this.pendingRemoteCandidates.push(candidate);
    });
  }

  async setRemoteSdp(target) {
    if (this.rtcConn.signalingState === 'have-local-offer' && !this.rtcConn.remoteDescription) {
      try {
        await this.rtcConn.setRemoteDescription({ type: 'answer', sdp: target });
        await this.flushPendingRemoteCandidates();
        console.log('Remote SDP set as answer.');
      } catch (err) {
        console.error('Error handling answer SDP:', err);
      }
    }
  }

  dataChannel_initEvent() {
    if (this.controlChannel) {
      this.#setupControlChannel(this.controlChannel);
      this.chatChannel = this.controlChannel;
    } else if (this.chatChannel) {
      this.#setupControlChannel(this.chatChannel);
    }

    for (const channel of this.fileChannels) {
      if (channel) {
        this.#setupFileChannel(channel);
      }
    }

    if (!this.fileChannel) {
      this.fileChannel = this.fileChannels[0] || null;
    }
  }

  async checkBufferedAmount(channel, nextBytes = 0) {
    const targetChannel = channel || this.#getFileSendChannel();
    if (!targetChannel) {
      return;
    }

    if (typeof targetChannel.bufferedAmountLowThreshold === 'number') {
      targetChannel.bufferedAmountLowThreshold = this.#bufferedLowThreshold;
    }

    const safeNextBytes = Math.max(0, Number(nextBytes) || 0);
    while (targetChannel.readyState === 'open' && (targetChannel.bufferedAmount + safeNextBytes) > this.#maxBufferedAmount) {
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          clearTimeout(fallbackTimer);
          targetChannel.removeEventListener('bufferedamountlow', handleBufferedAmountLow);
          resolve();
        };

        const handleBufferedAmountLow = () => {
          finish();
        };
        const fallbackTimer = setTimeout(() => {
          finish();
        }, 300);

        targetChannel.addEventListener('bufferedamountlow', handleBufferedAmountLow);
      });
    }

    if (targetChannel.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }
  }

  async sendFileBytes(file, onProgress) {
    if (!file) {
      throw new Error('No file to send');
    }

    this.#totalChunks = Math.ceil(file.size / this.#chunkSize);

    if (this.#totalChunks === 0) {
      if (onProgress) {
        onProgress(0, file.size);
      }
      return;
    }

    return new Promise((resolve, reject) => {
      this.#activeSendState = {
        file,
        totalBytes: file.size,
        totalChunks: this.#totalChunks,
        nextChunkIndex: 0,
        inflight: new Set(),
        acked: new Set(),
        ackedBytes: 0,
        onProgress,
        lastProgressUpdate: 0,
        resolve,
        reject,
        retryCount: 0,
        failed: false,
        completed: false,
        pumpScheduled: false,
        chunkAttempts: new Map(),
        resending: new Set(),
        watchdogTimer: null,
        trafficWatchdogTimer: null,
        lastAckAt: Date.now(),
        lastTrafficBytes: null,
        lastTrafficAt: 0,
        stallRounds: 0
      };

      const state = this.#activeSendState;
      state.watchdogTimer = setInterval(() => {
        this.#checkInflightTimeouts(state).catch((error) => {
          this.#resetActiveSendState(error);
        });
      }, INFLIGHT_WATCHDOG_INTERVAL_MS);
      state.trafficWatchdogTimer = setInterval(() => {
        this.#checkTrafficStall(state).catch((error) => {
          this.#resetActiveSendState(error);
        });
      }, 2000);

      this.#scheduleWindowPump();
    });
  }

  async sendFile(fileInfo, file, onProgress) {
    try {
      this.#isTransferCancelled = false;
      this.#pendingFile = file;

      const controlChannel = await this.#ensureControlChannelReady();
      if (!controlChannel || controlChannel.readyState !== 'open') {
        throw new Error('Connection not open');
      }

      await this.#ensureFileChannelReady();

      let measuredRttMs = this.#lastRttMs;
      try {
        measuredRttMs = await this.#probeRtt(controlChannel);
      } catch (probeError) {
        console.warn('RTT probe failed, fallback to last RTT:', probeError);
      }

      this.#lastRttMs = measuredRttMs;
      this.#chunkSize = this.#resolveAdaptiveChunkSize(measuredRttMs, file.size);
      this.#packetSize = this.#resolveAdaptivePacketSize(measuredRttMs, this.#chunkSize);
      const initialWindow = this.#resolveInitialWindowByRtt(measuredRttMs, this.#chunkSize, file.size);
      this.#congestionController = createCongestionController(initialWindow);
      this.#sendWindow = this.#congestionController.getWindow();

      const transferMeta = Object.assign({}, fileInfo, {
        chunkSize: this.#chunkSize,
        packetSize: this.#packetSize,
        sendWindow: this.#sendWindow,
        fileChannels: FILE_CHANNEL_COUNT,
        ackMode: 'range',
        rttMs: Math.round(measuredRttMs),
        engineVersion: 'v2_5_multi'
      });

      await this.sendMessage('##FILE_S##' + JSON.stringify(transferMeta));
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('File start confirmation timeout')), 5000);
        const handler = (e) => {
          if (typeof e.data === 'string' && e.data === '##FILE_S_ACK##') {
            clearTimeout(timeout);
            controlChannel.removeEventListener('message', handler);
            resolve();
          }
        };
        controlChannel.addEventListener('message', handler);
      });

      await this.sendFileBytes(file, onProgress);

      if (!this.#isTransferCancelled) {
        await this.#waitFileReceivedConfirm(controlChannel);
        this.#pendingFile = null;
        return;
      }
    } catch (e) {
      console.error('Send file failed:', e);
      this.#pendingFile = null;
      this.#resetActiveSendState();
      throw e;
    }
  }

  async sendMessage(message) {
    const channel = this.#getControlChannel();
    if (!channel) {
      console.log(this.id, '------chatChannel is null');
      return;
    }

    if (channel.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }

    channel.send(message);
  }

  #waitFileReceivedConfirm(controlChannel) {
    return new Promise((resolve, reject) => {
      let finished = false;
      let resendCount = 0;

      const cleanup = () => {
        clearTimeout(timeoutTimer);
        clearInterval(resendTimer);
        controlChannel.removeEventListener('message', confirmHandler);
      };

      const safeSendFileEnd = async () => {
        if (finished || this.#isTransferCancelled) {
          return;
        }
        try {
          await this.sendMessage('##FILE_E##');
        } catch (error) {
          console.warn('Failed to send FILE_E:', error);
        }
      };

      const confirmHandler = (e) => {
        if (typeof e.data !== 'string' || e.data !== '##FILE_RECEIVED##') {
          return;
        }
        finished = true;
        cleanup();
        resolve();
      };

      const timeoutTimer = setTimeout(() => {
        if (finished) {
          return;
        }
        finished = true;
        cleanup();
        reject(new Error('File transfer confirmation timeout'));
      }, FILE_END_CONFIRM_TIMEOUT_MS);

      const resendTimer = setInterval(() => {
        if (finished) {
          return;
        }
        if (this.#isTransferCancelled) {
          finished = true;
          cleanup();
          reject(new Error('Transfer cancelled by user'));
          return;
        }
        resendCount += 1;
        if (resendCount > FILE_END_MAX_RESEND) {
          return;
        }
        safeSendFileEnd();
      }, FILE_END_RESEND_INTERVAL_MS);

      controlChannel.addEventListener('message', confirmHandler);
      safeSendFileEnd();
    });
  }

  #nowMs() {
    if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
      return performance.now();
    }
    return Date.now();
  }

  #normalizeChunkSize(size) {
    const value = Number(size);
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    return clamp(Math.round(value), MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
  }

  #resolveAdaptiveChunkSize(rttMs, fileSizeBytes = 0) {
    const safeRtt = Number.isFinite(rttMs) ? rttMs : this.#lastRttMs;
    const resolved = this.#chunkPolicy.resolveChunkSizeByRtt(safeRtt, fileSizeBytes);
    return this.#normalizeChunkSize(resolved) || DEFAULT_CHUNK_SIZE;
  }

  #resolveAdaptivePacketSize(rttMs, chunkSize = this.#chunkSize) {
    const safeRtt = Number.isFinite(rttMs) ? rttMs : this.#lastRttMs;
    const resolved = this.#chunkPolicy.resolvePacketSizeByRtt(safeRtt, chunkSize);
    return this.#normalizeChunkSize(Math.min(chunkSize, resolved)) || Math.min(DEFAULT_PACKET_SIZE, chunkSize);
  }

  #resolveInitialWindowByRtt(rttMs, chunkSize = this.#chunkSize, fileSizeBytes = 0) {
    const safeRtt = Number.isFinite(rttMs) ? rttMs : this.#lastRttMs;
    const resolvedChunkSize = this.#normalizeChunkSize(chunkSize) || this.#resolveAdaptiveChunkSize(safeRtt, fileSizeBytes);
    if (this.#chunkPolicy && typeof this.#chunkPolicy.resolveInitialWindowByRtt === 'function') {
      const resolved = this.#chunkPolicy.resolveInitialWindowByRtt(safeRtt, resolvedChunkSize, fileSizeBytes);
      return clamp(Math.round(resolved), MIN_SEND_WINDOW, 32);
    }

    const targetInflightBytes = safeRtt < 50 ? 2 * 1024 * 1024 : (safeRtt < 120 ? 1536 * 1024 : 1024 * 1024);
    return clamp(Math.round(targetInflightBytes / resolvedChunkSize), MIN_SEND_WINDOW, 32);
  }

  #probeRtt(controlChannel, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const nonce = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const startedAt = this.#nowMs();
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        controlChannel.removeEventListener('message', onMessage);
      };

      const onMessage = (event) => {
        if (typeof event.data !== 'string') {
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }

        if (!parsed || parsed.type !== '##PONG##' || parsed.nonce !== nonce) {
          return;
        }
        done = true;
        cleanup();
        resolve(Math.max(1, this.#nowMs() - startedAt));
      };

      const timer = setTimeout(() => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        reject(new Error('RTT probe timeout'));
      }, timeoutMs);

      controlChannel.addEventListener('message', onMessage);
      this.sendMessage(JSON.stringify({
        type: '##PING##',
        nonce
      })).catch((error) => {
        cleanup();
        reject(error);
      });
    });
  }

  #resolveAckTimeoutMs() {
    const base = Math.round((Number(this.#lastRttMs) || 80) * ACK_TIMEOUT_MULTIPLIER);
    return clamp(base, ACK_TIMEOUT_MIN_MS, ACK_TIMEOUT_MAX_MS);
  }

  async #getCurrentTrafficBytes() {
    if (!this.rtcConn || typeof this.rtcConn.getStats !== 'function') {
      return null;
    }
    try {
      const stats = await this.rtcConn.getStats();
      let selectedPair = null;
      const selectedPairIds = [];

      stats.forEach((report) => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPairIds.push(report.selectedCandidatePairId);
        }
      });
      for (const pairId of selectedPairIds) {
        const pair = stats.get(pairId);
        if (pair && pair.type === 'candidate-pair') {
          selectedPair = pair;
          break;
        }
      }
      if (!selectedPair) {
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && (report.selected || report.nominated)) {
            selectedPair = report;
          }
        });
      }
      if (!selectedPair) {
        return null;
      }

      const sent = selectedPair.bytesSent || 0;
      const recv = selectedPair.bytesReceived || 0;
      return sent + recv;
    } catch {
      return null;
    }
  }

  async #checkTrafficStall(state) {
    if (!state || this.#activeSendState !== state || state.failed || state.completed || this.#isTransferCancelled) {
      return;
    }

    const now = Date.now();
    const noAckMs = now - (state.lastAckAt || now);
    const currentTrafficBytes = await this.#getCurrentTrafficBytes();
    let noTraffic = false;

    if (Number.isFinite(currentTrafficBytes)) {
      if (Number.isFinite(state.lastTrafficBytes)) {
        noTraffic = (currentTrafficBytes - state.lastTrafficBytes) <= 1024;
      }
      state.lastTrafficBytes = currentTrafficBytes;
      state.lastTrafficAt = now;
    } else {
      noTraffic = noAckMs > 4000;
    }

    if (noAckMs < 4000 || !noTraffic) {
      state.stallRounds = 0;
      return;
    }

    state.stallRounds = (state.stallRounds || 0) + 1;
    console.warn(`Transfer stall detected: noAckMs=${noAckMs}, inflight=${state.inflight.size}, round=${state.stallRounds}`);

    if (state.inflight.size === 0 && state.nextChunkIndex < state.totalChunks) {
      this.#scheduleWindowPump();
      return;
    }

    if (state.stallRounds < 2) {
      return;
    }

    state.stallRounds = 0;
    for (const chunkIndex of state.inflight) {
      if (state.acked.has(chunkIndex) || state.resending.has(chunkIndex)) {
        continue;
      }

      const attempts = state.chunkAttempts.get(chunkIndex) || 1;
      if (attempts >= CHUNK_RESEND_MAX_ATTEMPTS) {
        continue;
      }

      state.resending.add(chunkIndex);
      state.chunkAttempts.set(chunkIndex, attempts + 1);
      this.#chunkSendTimestamps.set(chunkIndex, this.#nowMs());
      this.sendChunk(state.file, chunkIndex, state.totalChunks).then(() => {
        state.resending.delete(chunkIndex);
      }).catch((error) => {
        state.resending.delete(chunkIndex);
        this.#resetActiveSendState(error);
      });
    }
  }

  async #checkInflightTimeouts(state) {
    if (!state || this.#activeSendState !== state || state.failed || state.completed || this.#isTransferCancelled) {
      return;
    }

    const now = this.#nowMs();
    const ackTimeoutMs = this.#resolveAckTimeoutMs();
    for (const chunkIndex of state.inflight) {
      if (state.acked.has(chunkIndex) || state.resending.has(chunkIndex)) {
        continue;
      }

      const sentAt = this.#chunkSendTimestamps.get(chunkIndex);
      if (!Number.isFinite(sentAt) || (now - sentAt) < ackTimeoutMs) {
        continue;
      }

      const attempts = state.chunkAttempts.get(chunkIndex) || 1;
      if (attempts >= CHUNK_RESEND_MAX_ATTEMPTS) {
        throw new Error(`Chunk ${chunkIndex} ack timeout after ${attempts} attempts`);
      }

      state.resending.add(chunkIndex);
      state.chunkAttempts.set(chunkIndex, attempts + 1);
      this.#chunkSendTimestamps.set(chunkIndex, now);
      this.sendChunk(state.file, chunkIndex, state.totalChunks).then(() => {
        state.resending.delete(chunkIndex);
      }).catch((error) => {
        state.resending.delete(chunkIndex);
        this.#resetActiveSendState(error);
      });
    }
  }

  #startMissingAudit() {
    this.#stopMissingAudit();
    this.#missingAuditTimer = setInterval(() => {
      if (!this.#fileEndSeen || !this.fileInfo || !this.receivedChunks) {
        return;
      }

      const missing = collectMissingChunkIndexes(this.receivedChunks);
      if (missing.length === 0) {
        if (this.receivedSize === this.#expectedFileSize) {
          this.#finalizeIncomingFile().catch((error) => {
            console.error('Finalize after audit failed:', error);
          });
        }
        return;
      }

      this.#requestMissingChunks(missing, 'audit').catch((error) => {
        console.error('Missing audit request failed:', error);
      });
    }, MISSING_AUDIT_INTERVAL_MS);
  }

  #stopMissingAudit() {
    if (this.#missingAuditTimer) {
      clearInterval(this.#missingAuditTimer);
      this.#missingAuditTimer = null;
    }
  }

  async #requestMissingChunks(chunks, reason = 'unknown') {
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return;
    }
    if (!this.fileInfo || !this.receivedChunks) {
      return;
    }

    const now = Date.now();
    if (now - this.#lastMissingRequestAt < MISSING_REQUEST_MIN_INTERVAL_MS) {
      return;
    }
    if (this.#missingRequestRounds >= MISSING_REQUEST_MAX_ROUNDS) {
      console.warn('Missing request rounds exceeded max limit');
      return;
    }

    const ranges = collectChunkRanges(chunks);
    if (ranges.length === 0) {
      return;
    }

    this.#lastMissingRequestAt = now;
    this.#missingRequestRounds += 1;
    console.log('Request missing chunk ranges (' + reason + '), count=' + chunks.length + ', round=' + this.#missingRequestRounds);
    await this.sendMessage(JSON.stringify({
      type: '##RETRY_REQUEST##',
      ranges
    }));
  }

  cancelTransfer() {
    this.#isTransferCancelled = true;
    this.#pendingFile = null;
    this.#resetActiveSendState(new Error('Transfer cancelled by user'));
  }

  createDataChannel() {
    if (this.rtcConn) {
      this.#createManagedDataChannels();
      this.dataChannel_initEvent();
    }
  }

  async reconnect() {
    console.log('Attempting to reconnect...');
    if (this.connAddressTarget) {
      try {
        await this.connectTarget(this.connAddressTarget.sdp);
      } catch (error) {
        console.error('Reconnection failed:', error);
      }
    }
  }

  isDataChannelOpen() {
    const channel = this.#getControlChannel();
    return !!(channel && channel.readyState === 'open');
  }

  isConnected() {
    const state = this.getConnectionState();
    const transportConnected = state === 'connected' || state === 'completed';
    return transportConnected && this.isDataChannelOpen();
  }

  async flushPendingRemoteCandidates() {
    if (!this.rtcConn || this.pendingRemoteCandidates.length === 0) {
      return;
    }
    const pending = [...this.pendingRemoteCandidates];
    this.pendingRemoteCandidates = [];
    for (const candidate of pending) {
      try {
        await this.rtcConn.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (error) {
        console.error('Failed to apply pending ICE candidate:', error);
      }
    }
  }

  #createManagedDataChannels() {
    this.controlChannel = this.rtcConn.createDataChannel(CONTROL_CHANNEL_LABEL, controlConnOption);
    this.chatChannel = this.controlChannel;
    this.fileChannels = [];

    for (let i = 0; i < FILE_CHANNEL_COUNT; i += 1) {
      const label = i === 0 ? FILE_CHANNEL_LABEL : FILE_CHANNEL_LABEL + '-' + i;
      const channel = this.rtcConn.createDataChannel(label, fileConnOption);
      this.fileChannels.push(channel);
    }

    this.fileChannel = this.fileChannels[0] || null;
  }

  #assignIncomingChannel(channel) {
    if (channel.label === CONTROL_CHANNEL_LABEL || channel.label === LEGACY_CHANNEL_LABEL) {
      this.controlChannel = channel;
      this.chatChannel = channel;
      return;
    }

    if (channel.label === FILE_CHANNEL_LABEL || /^file-\d+$/.test(channel.label)) {
      this.#registerFileChannel(channel);
      return;
    }

    if (!this.controlChannel) {
      this.controlChannel = channel;
      this.chatChannel = channel;
      return;
    }

    this.#registerFileChannel(channel);
  }

  #setupControlChannel(channel) {
    channel.onmessage = async (e) => {
      await this.#handleIncomingMessage(e.data);
    };

    channel.onopen = () => {
      console.log(`${channel.label || 'control'} channel is open`);
      this.onConnectionStateChange(this.getConnectionState());
    };

    channel.onclose = () => {
      console.log(`${channel.label || 'control'} channel is closed`);
      this.onConnectionStateChange(this.getConnectionState());
    };
  }

  #setupFileChannel(channel) {
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = this.#bufferedLowThreshold;
    channel.onbufferedamountlow = () => {
      if (this.#activeSendState) {
        this.#scheduleWindowPump();
      }
    };
    channel.onmessage = async (e) => {
      await this.#handleIncomingMessage(e.data);
    };
    channel.onopen = () => {
      console.log((channel.label || 'file') + ' channel is open');
      this.#registerFileChannel(channel);
      if (this.#activeSendState) {
        this.#scheduleWindowPump();
      }
    };
    channel.onclose = () => {
      console.log((channel.label || 'file') + ' channel is closed');
      if (this.fileChannel === channel) {
        this.fileChannel = this.fileChannels.find(item => item && item.readyState === 'open') || this.fileChannels[0] || null;
      }
      const control = this.#getControlChannel();
      if (this.#activeSendState && control && control.readyState === 'open') {
        console.warn('File channel closed during transfer, fallback to remaining channels/control channel');
        this.#scheduleWindowPump();
      }
    };
  }

  async #handleIncomingMessage(message) {
    try {
      if (typeof message === 'string') {
        await this.#handleControlMessage(message);
      } else {
        await this.#handleChunkPacket(message);
      }
    } catch (error) {
      console.error('Error processing message:', error);
    }
  }

  async #handleControlMessage(message) {
    if (message.startsWith('##FILE_S##')) {
      this.#stopMissingAudit();
      this.#clearAckFlushTimer();
      this.#pendingAckChunks.clear();
      this.#receivedChunkPackets.clear();
      this.#fileEndSeen = false;
      this.#lastMissingRequestAt = 0;
      this.#missingRequestRounds = 0;
      this.#finalizeInProgress = false;
      this.fileInfo = JSON.parse(message.substring(10));
      const announcedChunkSize = this.#normalizeChunkSize(this.fileInfo.chunkSize);
      if (announcedChunkSize) {
        this.#chunkSize = announcedChunkSize;
      } else {
        this.#chunkSize = DEFAULT_CHUNK_SIZE;
      }
      const announcedPacketSize = this.#normalizeChunkSize(this.fileInfo.packetSize);
      this.#packetSize = Math.min(this.#chunkSize, announcedPacketSize || DEFAULT_PACKET_SIZE);
      this.#expectedFileSize = this.fileInfo.size;
      this.#totalChunks = Math.ceil(this.#expectedFileSize / this.#chunkSize);
      this.receivedChunks = new Array(this.#totalChunks).fill(null);
      this.receivedSize = 0;
      this.#setTransferTimeout();
      await this.sendMessage('##FILE_S_ACK##');
      return;
    }

    if (message === '##FILE_E##') {
      if (!this.fileInfo || !this.receivedChunks) {
        if (Date.now() - this.#lastFileReceivedAckAt < DUPLICATE_FILE_END_ACK_WINDOW_MS) {
          await this.sendMessage('##FILE_RECEIVED##');
        }
        return;
      }
      this.#fileEndSeen = true;
      this.#startMissingAudit();
      await this.#finalizeIncomingFile();
      return;
    }

    let parsed = null;
    try {
      parsed = JSON.parse(message);
    } catch {
      this.onmessage(message);
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      this.onmessage(message);
      return;
    }

    if (parsed.type === '##PING##') {
      await this.sendMessage(JSON.stringify({
        type: '##PONG##',
        nonce: parsed.nonce
      }));
      return;
    }

    if (parsed.type === '##PONG##') {
      return;
    }

    if (parsed.type === '##RETRY_REQUEST##') {
      await this.#handleRetryRequest(parsed.ranges || parsed.chunks || []);
      return;
    }

    if (parsed.type === '##CHUNK_ACK##') {
      if (Array.isArray(parsed.ranges)) {
        for (const ackIndex of expandChunkRanges(parsed.ranges)) {
          this.#handleChunkAck(ackIndex);
        }
      } else {
        this.#handleChunkAck(parsed.index);
      }
      return;
    }

    this.onmessage(message);
  }

  async #handleChunkPacket(packet) {
    if (!this.receivedChunks || !this.fileInfo) {
      return;
    }

    this.#setTransferTimeout();

    const parsedChunk = parseChunkPacket(packet);
    const index = parsedChunk.index;
    const total = parsedChunk.total;
    const size = parsedChunk.size;
    const payload = parsedChunk.payload;
    const packetIndex = parsedChunk.packetIndex;
    const packetTotal = parsedChunk.packetTotal;

    if (total !== this.#totalChunks) {
      console.warn('Chunk total mismatch. expected=' + this.#totalChunks + ', got=' + total);
      return;
    }

    if (index < 0 || index >= this.#totalChunks) {
      console.warn('Chunk index out of range: ' + index);
      return;
    }

    if (size !== payload.byteLength) {
      console.error('Chunk size mismatch at index ' + index);
      return;
    }

    if (this.receivedChunks[index]) {
      this.#queueChunkAck(index);
      return;
    }

    if (packetTotal <= 1) {
      this.receivedChunks[index] = payload;
      this.receivedSize += payload.byteLength;
      this.#queueChunkAck(index);
    } else {
      let chunkState = this.#receivedChunkPackets.get(index);
      if (!chunkState) {
        chunkState = {
          packetTotal,
          packets: new Array(packetTotal).fill(null),
          receivedCount: 0,
          receivedBytes: 0
        };
        this.#receivedChunkPackets.set(index, chunkState);
      }

      if (chunkState.packetTotal !== packetTotal) {
        console.warn('Packet total mismatch for chunk ' + index + '. expected=' + chunkState.packetTotal + ', got=' + packetTotal);
        return;
      }

      if (packetIndex < 0 || packetIndex >= packetTotal) {
        console.warn('Packet index out of range: chunk=' + index + ', packet=' + packetIndex);
        return;
      }

      if (!chunkState.packets[packetIndex]) {
        chunkState.packets[packetIndex] = payload;
        chunkState.receivedCount += 1;
        chunkState.receivedBytes += payload.byteLength;
      }

      if (chunkState.receivedCount === packetTotal) {
        const completedChunk = assembleChunkPackets(chunkState.packets);
        this.#receivedChunkPackets.delete(index);
        this.receivedChunks[index] = completedChunk;
        this.receivedSize += completedChunk.byteLength;
        this.#queueChunkAck(index);
      }
    }

    if (this.#fileEndSeen && this.receivedSize === this.#expectedFileSize) {
      await this.#finalizeIncomingFile();
    }
  }

  async #finalizeIncomingFile() {
    if (this.#finalizeInProgress) {
      return;
    }
    this.#finalizeInProgress = true;

    try {
      const missingChunks = collectMissingChunkIndexes(this.receivedChunks);
      if (missingChunks.length > 0) {
        await this.#requestMissingChunks(missingChunks, 'finalize');
        return;
      }

      if (this.receivedSize !== this.#expectedFileSize) {
        console.error('File size mismatch: expected ' + this.#expectedFileSize + ', got ' + this.receivedSize);
        const holes = collectMissingChunkIndexes(this.receivedChunks);
        if (holes.length > 0) {
          await this.#requestMissingChunks(holes, 'size-mismatch');
        }
        return;
      }

      await this.#flushChunkAckQueue(true);
      await this.sendMessage('##FILE_RECEIVED##');
      this.#lastFileReceivedAckAt = Date.now();
      this.#stopMissingAudit();

      const completedFileInfo = this.fileInfo ? { ...this.fileInfo } : null;
      const completedChunks = this.receivedChunks ? [...this.receivedChunks] : null;
      this.#cleanupTransfer();

      try {
        const blob = new Blob(completedChunks || []);
        const url = URL.createObjectURL(blob);
        this.onReviceFile({ url, name: completedFileInfo ? completedFileInfo.name : 'file' });
      } catch (error) {
        console.error('Error creating blob:', error);
      }
    } finally {
      this.#finalizeInProgress = false;
    }
  }

  async #handleRetryRequest(requestedChunks) {
    const chunks = Array.isArray(requestedChunks) && requestedChunks.length > 0 && typeof requestedChunks[0] === 'object'
      ? expandChunkRanges(requestedChunks)
      : requestedChunks;
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return;
    }
    if (!this.#pendingFile) {
      console.warn('Retry request ignored: pending file not found');
      return;
    }

    console.log('Received retry request for ' + chunks.length + ' chunks');
    const adaptiveWindow = this.#congestionController.onLoss(chunks.length, Math.max(chunks.length, this.#sendWindow * 2));
    if (Number.isFinite(adaptiveWindow)) {
      this.#sendWindow = clamp(Math.round(adaptiveWindow), MIN_SEND_WINDOW, MAX_SEND_WINDOW);
    }
    for (const chunkIndex of chunks) {
      await this.sendChunk(this.#pendingFile, chunkIndex, this.#totalChunks);
    }

    await this.sendMessage('##FILE_E##');
  }

  #scheduleWindowPump() {
    const state = this.#activeSendState;
    if (!state || state.pumpScheduled) {
      return;
    }

    state.pumpScheduled = true;
    setTimeout(() => {
      state.pumpScheduled = false;
      if (this.#activeSendState !== state) {
        return;
      }
      this.#pumpSendWindow().catch((error) => {
        this.#resetActiveSendState(error);
      });
    }, 0);
  }

  async #pumpSendWindow() {
    const state = this.#activeSendState;
    if (!state || state.failed || state.completed || this.#isTransferCancelled) {
      return;
    }

    const writableChannels = this.#getAvailableFileChannels();
    const burstLimit = Math.max(1, writableChannels.length * 2);
    let dispatched = 0;

    while (dispatched < burstLimit && state.inflight.size < this.#sendWindow && state.nextChunkIndex < state.totalChunks) {
      while (state.nextChunkIndex < state.totalChunks && state.acked.has(state.nextChunkIndex)) {
        state.nextChunkIndex += 1;
      }
      if (state.nextChunkIndex >= state.totalChunks) {
        break;
      }

      const chunkIndex = state.nextChunkIndex;
      state.nextChunkIndex += 1;

      if (state.acked.has(chunkIndex) || state.inflight.has(chunkIndex)) {
        continue;
      }

      state.inflight.add(chunkIndex);
      state.chunkAttempts.set(chunkIndex, (state.chunkAttempts.get(chunkIndex) || 0) + 1);
      this.#chunkSendTimestamps.set(chunkIndex, this.#nowMs());
      dispatched += 1;

      this.sendChunk(state.file, chunkIndex, state.totalChunks).catch((error) => {
        if (state.retryCount < this.#maxRetries) {
          state.retryCount += 1;
          console.log('Retrying chunk ' + chunkIndex + ', attempt ' + state.retryCount);
          state.inflight.delete(chunkIndex);
          state.resending.delete(chunkIndex);
          this.#chunkSendTimestamps.delete(chunkIndex);
          state.nextChunkIndex = Math.min(state.nextChunkIndex, chunkIndex);
          this.#scheduleWindowPump();
          return;
        }

        state.resending.delete(chunkIndex);
        this.#chunkSendTimestamps.delete(chunkIndex);
        this.#resetActiveSendState(error);
      });
    }

    if (state.inflight.size < this.#sendWindow && state.nextChunkIndex < state.totalChunks) {
      this.#scheduleWindowPump();
    }
  }

  #handleChunkAck(index) {
    const state = this.#activeSendState;
    if (!state || state.failed || state.completed) {
      return;
    }

    if (typeof index !== 'number' || index < 0 || index >= state.totalChunks) {
      return;
    }

    if (state.acked.has(index)) {
      return;
    }

    state.acked.add(index);
    state.inflight.delete(index);
    state.resending.delete(index);
    state.chunkAttempts.delete(index);
    state.ackedBytes += this.#getChunkSizeByIndex(state.totalBytes, index);
    state.lastAckAt = Date.now();
    state.stallRounds = 0;

    const sentAt = this.#chunkSendTimestamps.get(index);
    this.#chunkSendTimestamps.delete(index);
    if (Number.isFinite(sentAt)) {
      const rttMs = Math.max(1, this.#nowMs() - sentAt);
      this.#lastRttMs = rttMs;
      const adaptiveWindow = this.#congestionController.onAck({ rttMs });
      if (Number.isFinite(adaptiveWindow)) {
        this.#sendWindow = clamp(Math.round(adaptiveWindow), MIN_SEND_WINDOW, MAX_SEND_WINDOW);
      }
    }

    const now = Date.now();
    if (state.onProgress && (now - state.lastProgressUpdate > 100 || state.acked.size === state.totalChunks)) {
      state.onProgress(state.ackedBytes, state.totalBytes);
      state.lastProgressUpdate = now;
    }

    if (state.acked.size === state.totalChunks) {
      state.completed = true;
      if (state.watchdogTimer) {
        clearInterval(state.watchdogTimer);
        state.watchdogTimer = null;
      }
      if (state.trafficWatchdogTimer) {
        clearInterval(state.trafficWatchdogTimer);
        state.trafficWatchdogTimer = null;
      }
      const resolve = state.resolve;
      this.#activeSendState = null;
      this.#chunkSendTimestamps.clear();
      resolve();
      return;
    }

    this.#scheduleWindowPump();
  }

  #getChunkSizeByIndex(totalBytes, chunkIndex) {
    const start = chunkIndex * this.#chunkSize;
    const end = Math.min(start + this.#chunkSize, totalBytes);
    return Math.max(0, end - start);
  }

  #resetActiveSendState(error) {
    if (!this.#activeSendState) {
      return;
    }

    const state = this.#activeSendState;
    this.#activeSendState = null;
    state.failed = true;
    if (state.watchdogTimer) {
      clearInterval(state.watchdogTimer);
      state.watchdogTimer = null;
    }
    if (state.trafficWatchdogTimer) {
      clearInterval(state.trafficWatchdogTimer);
      state.trafficWatchdogTimer = null;
    }
    this.#chunkSendTimestamps.clear();

    if (error && state.reject) {
      state.reject(error);
    }
  }

  async #ensureControlChannelReady() {
    const channel = this.#getControlChannel();
    if (!channel) {
      throw new Error('Control channel not found');
    }

    if (channel.readyState === 'open') {
      return channel;
    }

    await this.#waitChannelOpen(channel, 5000);
    return channel;
  }

  async #ensureFileChannelReady() {
    const openFileChannels = this.#getAvailableFileChannels();
    if (openFileChannels.length > 0) {
      return openFileChannels[0];
    }

    for (const channel of this.fileChannels) {
      if (!channel) {
        continue;
      }
      try {
        await this.#waitChannelOpen(channel, 1200);
      } catch {
        // Try the next channel before falling back to control.
      }
    }

    const refreshedOpenChannels = this.#getAvailableFileChannels();
    if (refreshedOpenChannels.length > 0) {
      return refreshedOpenChannels[0];
    }

    const controlChannel = this.#getControlChannel();
    if (controlChannel && controlChannel.readyState === 'open') {
      return controlChannel;
    }

    throw new Error('Transfer channel is not open');
  }

  #registerFileChannel(channel) {
    if (!channel) {
      return;
    }

    const existingIndex = this.fileChannels.findIndex(item => item && item.label === channel.label);
    if (existingIndex >= 0) {
      this.fileChannels[existingIndex] = channel;
    } else {
      this.fileChannels.push(channel);
    }

    this.fileChannels = this.fileChannels.filter(Boolean)
      .sort((left, right) => {
        const leftLabel = left && left.label ? left.label : '';
        const rightLabel = right && right.label ? right.label : '';
        return leftLabel.localeCompare(rightLabel, undefined, { numeric: true });
      });
    this.fileChannel = this.fileChannels[0] || null;
  }

  #getAvailableFileChannels() {
    return this.fileChannels.filter(channel => channel && channel.readyState === 'open');
  }

  #getFileSendChannel(chunkIndex = 0) {
    const availableChannels = this.#getAvailableFileChannels();
    if (availableChannels.length > 0) {
      const preferredIndex = pickFileChannelIndex(chunkIndex, availableChannels.length);
      const ordered = availableChannels.slice(preferredIndex).concat(availableChannels.slice(0, preferredIndex));
      ordered.sort((left, right) => left.bufferedAmount - right.bufferedAmount);
      return ordered[0];
    }

    const control = this.#getControlChannel();
    if (control && control.readyState === 'open') {
      return control;
    }
    return this.fileChannel || control;
  }

  #clearAckFlushTimer() {
    if (this.#ackFlushTimer) {
      clearTimeout(this.#ackFlushTimer);
      this.#ackFlushTimer = null;
    }
  }

  #queueChunkAck(index) {
    if (!Number.isFinite(index) || index < 0) {
      return;
    }

    this.#pendingAckChunks.add(index);
    if (this.#pendingAckChunks.size >= ACK_BATCH_SIZE) {
      this.#flushChunkAckQueue().catch((error) => {
        console.error('Flush chunk ack failed:', error);
      });
      return;
    }

    if (this.#ackFlushTimer) {
      return;
    }

    this.#ackFlushTimer = setTimeout(() => {
      this.#flushChunkAckQueue().catch((error) => {
        console.error('Delayed chunk ack flush failed:', error);
      });
    }, ACK_FLUSH_INTERVAL_MS);
  }

  async #flushChunkAckQueue(force = false) {
    if (!force && this.#pendingAckChunks.size === 0) {
      return;
    }

    const pending = Array.from(this.#pendingAckChunks.values()).sort((a, b) => a - b);
    if (pending.length === 0) {
      this.#clearAckFlushTimer();
      return;
    }

    this.#pendingAckChunks.clear();
    this.#clearAckFlushTimer();
    await this.sendMessage(JSON.stringify({
      type: '##CHUNK_ACK##',
      ranges: collectChunkRanges(pending)
    }));
  }

  #waitChannelOpen(channel, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!channel) {
        reject(new Error('DataChannel not found'));
        return;
      }

      if (channel.readyState === 'open') {
        resolve();
        return;
      }

      const timeout = setTimeout(() => {
        channel.removeEventListener('open', handleOpen);
        reject(new Error('DataChannel "' + channel.label + '" open timeout'));
      }, timeoutMs);

      const handleOpen = () => {
        clearTimeout(timeout);
        channel.removeEventListener('open', handleOpen);
        resolve();
      };

      channel.addEventListener('open', handleOpen);
    });
  }

  #getControlChannel() {
    return this.controlChannel || this.chatChannel;
  }

  #setTransferTimeout() {
    this.#clearTransferTimeout();
    this.#transferTimeout = setTimeout(() => {
      console.error('File transfer timeout');
      this.#cleanupTransfer();
    }, 30000);
  }

  #clearTransferTimeout() {
    if (this.#transferTimeout) {
      clearTimeout(this.#transferTimeout);
      this.#transferTimeout = null;
    }
  }

  #cleanupTransfer() {
    this.#clearTransferTimeout();
    this.#stopMissingAudit();
    this.#clearAckFlushTimer();
    this.#pendingAckChunks.clear();
    this.#receivedChunkPackets.clear();
    this.receivedChunks = null;
    this.receivedSize = 0;
    this.fileInfo = null;
    this.#expectedFileSize = 0;
    this.#fileEndSeen = false;
    this.#lastMissingRequestAt = 0;
    this.#missingRequestRounds = 0;
    this.#finalizeInProgress = false;
  }

  async sendChunk(file, chunkIndex, totalChunks = this.#totalChunks) {
    if (!file) {
      throw new Error('No file to send chunk from');
    }

    const start = chunkIndex * this.#chunkSize;
    const end = Math.min(start + this.#chunkSize, file.size);
    const chunk = file.slice(start, end);

    const buffer = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsArrayBuffer(chunk);
    });

    const packets = splitChunkIntoPackets(buffer, this.#packetSize);

    for (const packetPart of packets) {
      let channel = this.#getFileSendChannel(chunkIndex + packetPart.packetIndex);
      if (!channel || channel.readyState !== 'open') {
        await this.#ensureFileChannelReady();
        channel = this.#getFileSendChannel(chunkIndex + packetPart.packetIndex);
      }
      if (!channel || channel.readyState !== 'open') {
        throw new Error('Transfer channel is not open');
      }

      const packet = buildChunkPacket({
        index: chunkIndex,
        total: totalChunks,
        packetIndex: packetPart.packetIndex,
        packetTotal: packetPart.packetTotal,
        payload: packetPart.payload
      });

      await this.checkBufferedAmount(channel, packet.byteLength || 0);
      await this.chatChannelSendBuffer(packet, channel);
    }

    return buffer.byteLength;
  }

  async chatChannelSendBuffer(buffer, channel) {
    const target = channel || this.#getFileSendChannel();
    if (!target || target.readyState !== 'open') {
      throw new Error('DataChannel is not open');
    }

    const maxAttempts = 6;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        target.send(buffer);
        return;
      } catch (error) {
        const message = error && error.message ? String(error.message) : '';
        const queueFull = (error && error.name === 'OperationError') || /send queue is full/i.test(message);
        if (!queueFull || attempt >= maxAttempts) {
          throw error;
        }
        await this.checkBufferedAmount(target, buffer.byteLength || 0);
        await new Promise(resolve => setTimeout(resolve, Math.min(200, 30 * attempt)));
      }
    }
  }
}


