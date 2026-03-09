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

const DEFAULT_CHUNK_SIZE = transferProtocol ? transferProtocol.DEFAULT_CHUNK_SIZE : 64 * 1024;
const DEFAULT_SEND_WINDOW = transferProtocol ? transferProtocol.DEFAULT_SEND_WINDOW : 32;
const DEFAULT_MAX_BUFFERED_AMOUNT = transferProtocol ? transferProtocol.DEFAULT_MAX_BUFFERED_AMOUNT : 1024 * 1024;
const DEFAULT_BUFFERED_LOW_THRESHOLD = transferProtocol ? transferProtocol.DEFAULT_BUFFERED_LOW_THRESHOLD : 512 * 1024;
const MIN_CHUNK_SIZE = 8 * 1024;
const MAX_CHUNK_SIZE = 64 * 1024;
const MIN_SEND_WINDOW = 8;
const MAX_SEND_WINDOW = 128;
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
    resolveChunkSizeByRtt(rttMs) {
      if (rttMs < 10) {
        return 64 * 1024;
      }
      if (rttMs < 50) {
        return 64 * 1024;
      }
      if (rttMs < 120) {
        return 32 * 1024;
      }
      return 16 * 1024;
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
  const packet = new Uint8Array(12 + payload.byteLength);
  const view = new DataView(packet.buffer);
  view.setUint32(0, input.index);
  view.setUint32(4, input.total);
  view.setUint32(8, payload.byteLength);
  packet.set(payload, 12);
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
  const index = view.getUint32(0);
  const total = view.getUint32(4);
  const size = view.getUint32(8);

  if (packetView.byteLength !== 12 + size) {
    throw new Error('Invalid chunk packet size');
  }

  return {
    index,
    total,
    size,
    payload: packetView.buffer.slice(packetView.byteOffset + 12, packetView.byteOffset + 12 + size)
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
    if (this.controlChannel) {
      this.controlChannel.onmessage = null;
      this.controlChannel.onopen = null;
      this.controlChannel.onclose = null;
      this.controlChannel.onerror = null;
    }

    if (this.fileChannel) {
      this.fileChannel.onmessage = null;
      this.fileChannel.onopen = null;
      this.fileChannel.onclose = null;
      this.fileChannel.onerror = null;
    }

    if (this.rtcConn) {
      this.rtcConn.onconnectionstatechange = null;
      this.rtcConn.close();
    }

    this.rtcConn = null;
    this.chatChannel = null;
    this.controlChannel = null;
    this.fileChannel = null;
    this.connAddressTarget = null;
    this.connAddressMe = null;
    this.connectionPromise = null;
    this.pendingRemoteCandidates = [];
    this.onicecandidate = () => { };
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

    if (this.fileChannel) {
      this.#setupFileChannel(this.fileChannel);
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
      this.#chunkSize = this.#resolveAdaptiveChunkSize(measuredRttMs);
      const initialWindow = this.#resolveInitialWindowByRtt(measuredRttMs);
      this.#congestionController = createCongestionController(initialWindow);
      this.#sendWindow = this.#congestionController.getWindow();

      const transferMeta = Object.assign({}, fileInfo, {
        chunkSize: this.#chunkSize,
        sendWindow: this.#sendWindow,
        rttMs: Math.round(measuredRttMs),
        engineVersion: 'v2_adaptive'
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

  #resolveAdaptiveChunkSize(rttMs) {
    const resolved = this.#chunkPolicy.resolveChunkSizeByRtt(Number.isFinite(rttMs) ? rttMs : this.#lastRttMs);
    return this.#normalizeChunkSize(resolved) || DEFAULT_CHUNK_SIZE;
  }

  #resolveInitialWindowByRtt(rttMs) {
    if (rttMs < 10) {
      return 32;
    }
    if (rttMs < 50) {
      return 24;
    }
    if (rttMs < 120) {
      return 16;
    }
    return 12;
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

    this.#lastMissingRequestAt = now;
    this.#missingRequestRounds += 1;
    console.log(`Request missing chunks (${reason}), count=${chunks.length}, round=${this.#missingRequestRounds}`);
    await this.sendMessage(JSON.stringify({
      type: '##RETRY_REQUEST##',
      chunks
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
    this.fileChannel = this.rtcConn.createDataChannel(FILE_CHANNEL_LABEL, fileConnOption);
    this.chatChannel = this.controlChannel;
  }

  #assignIncomingChannel(channel) {
    if (channel.label === CONTROL_CHANNEL_LABEL || channel.label === LEGACY_CHANNEL_LABEL) {
      this.controlChannel = channel;
      this.chatChannel = channel;
      return;
    }

    if (channel.label === FILE_CHANNEL_LABEL) {
      this.fileChannel = channel;
      return;
    }

    if (!this.controlChannel) {
      this.controlChannel = channel;
      this.chatChannel = channel;
      return;
    }

    if (!this.fileChannel) {
      this.fileChannel = channel;
    }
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
    channel.onmessage = async (e) => {
      await this.#handleIncomingMessage(e.data);
    };
    channel.onopen = () => {
      console.log(`${channel.label || 'file'} channel is open`);
    };
    channel.onclose = () => {
      console.log(`${channel.label || 'file'} channel is closed`);
      const control = this.#getControlChannel();
      if (this.#activeSendState && control && control.readyState === 'open') {
        console.warn('File channel closed during transfer, fallback to control channel');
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
      await this.#handleRetryRequest(parsed.chunks || []);
      return;
    }

    if (parsed.type === '##CHUNK_ACK##') {
      this.#handleChunkAck(parsed.index);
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
    const { index, total, size, payload } = parsedChunk;

    if (total !== this.#totalChunks) {
      console.warn(`Chunk total mismatch. expected=${this.#totalChunks}, got=${total}`);
      return;
    }

    if (index < 0 || index >= this.#totalChunks) {
      console.warn(`Chunk index out of range: ${index}`);
      return;
    }

    if (size !== payload.byteLength) {
      console.error(`Chunk size mismatch at index ${index}`);
      return;
    }

    if (!this.receivedChunks[index]) {
      this.receivedChunks[index] = payload;
      this.receivedSize += payload.byteLength;
    }

    await this.sendMessage(JSON.stringify({
      type: '##CHUNK_ACK##',
      index
    }));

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
      console.error(`File size mismatch: expected ${this.#expectedFileSize}, got ${this.receivedSize}`);
      const holes = collectMissingChunkIndexes(this.receivedChunks);
      if (holes.length > 0) {
        await this.#requestMissingChunks(holes, 'size-mismatch');
      }
      return;
    }

    // 先确认网络层传输完成，避免大文件 Blob 合并耗时导致发送端卡在 100%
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

  async #handleRetryRequest(chunks) {
    if (!Array.isArray(chunks) || chunks.length === 0) {
      return;
    }
    if (!this.#pendingFile) {
      console.warn('Retry request ignored: pending file not found');
      return;
    }

    console.log(`Received retry request for ${chunks.length} chunks`);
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

    while (state.inflight.size < this.#sendWindow && state.nextChunkIndex < state.totalChunks) {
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

      this.sendChunk(state.file, chunkIndex, state.totalChunks).catch((error) => {
        if (state.retryCount < this.#maxRetries) {
          state.retryCount += 1;
          console.log(`Retrying chunk ${chunkIndex}, attempt ${state.retryCount}`);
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
    const fileChannel = this.fileChannel;
    const controlChannel = this.#getControlChannel();

    // Stability first: if control is available, do not block on file channel open.
    if (controlChannel && controlChannel.readyState === 'open') {
      return controlChannel;
    }

    if (fileChannel && fileChannel.readyState === 'open') {
      return fileChannel;
    }

    if (fileChannel) {
      try {
        await this.#waitChannelOpen(fileChannel, 3000);
      } catch (error) {
        if (!controlChannel || controlChannel.readyState !== 'open') {
          throw error;
        }
      }
    }

    if (fileChannel && fileChannel.readyState === 'open') {
      return fileChannel;
    }
    if (controlChannel && controlChannel.readyState === 'open') {
      return controlChannel;
    }

    throw new Error('Transfer channel is not open');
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
        reject(new Error(`DataChannel "${channel.label}" open timeout`));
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

  #getFileSendChannel() {
    const control = this.#getControlChannel();
    if (control && control.readyState === 'open') {
      return control;
    }
    if (this.fileChannel && this.fileChannel.readyState === 'open') {
      return this.fileChannel;
    }
    return control || this.fileChannel;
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

    const packet = buildChunkPacket({
      index: chunkIndex,
      total: totalChunks,
      payload: buffer
    });

    let channel = this.#getFileSendChannel();
    if (!channel || channel.readyState !== 'open') {
      await this.#ensureFileChannelReady();
      channel = this.#getFileSendChannel();
    }
    if (!channel || channel.readyState !== 'open') {
      throw new Error('Transfer channel is not open');
    }

    await this.checkBufferedAmount(channel, packet.byteLength || 0);
    await this.chatChannelSendBuffer(packet, channel);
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
