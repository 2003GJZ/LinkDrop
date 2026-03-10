(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TransferProtocol = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_CHUNK_SIZE = 256 * 1024;
  const DEFAULT_PACKET_SIZE = 16 * 1024;
  const DEFAULT_SEND_WINDOW = 8;
  const DEFAULT_MAX_BUFFERED_AMOUNT = 8 * 1024 * 1024;
  const DEFAULT_BUFFERED_LOW_THRESHOLD = 2 * 1024 * 1024;
  const FILE_CHANNEL_COUNT = 4;
  const ACK_BATCH_SIZE = 32;
  const ACK_FLUSH_INTERVAL_MS = 120;
  const LEGACY_CHUNK_HEADER_BYTES = 12;
  const CHUNK_HEADER_BYTES = 20;
  const PACKET_MAGIC_A = 0x58;
  const PACKET_MAGIC_B = 0x46;
  const PACKET_VERSION = 2;
  const PACKET_TYPE_DATA = 1;

  function toUint8Array(payload) {
    if (payload instanceof Uint8Array) {
      return payload;
    }
    if (payload instanceof ArrayBuffer) {
      return new Uint8Array(payload);
    }
    throw new TypeError('Payload must be ArrayBuffer or Uint8Array');
  }

  function buildChunkPacket(input) {
    const {
      index,
      total,
      packetIndex = 0,
      packetTotal = 1,
      payload
    } = input;
    const payloadView = toUint8Array(payload);
    const packet = new Uint8Array(CHUNK_HEADER_BYTES + payloadView.byteLength);
    const view = new DataView(packet.buffer);

    view.setUint8(0, PACKET_MAGIC_A);
    view.setUint8(1, PACKET_MAGIC_B);
    view.setUint8(2, PACKET_VERSION);
    view.setUint8(3, PACKET_TYPE_DATA);
    view.setUint32(4, index);
    view.setUint32(8, total);
    view.setUint16(12, packetIndex);
    view.setUint16(14, packetTotal);
    view.setUint32(16, payloadView.byteLength);
    packet.set(payloadView, CHUNK_HEADER_BYTES);
    return packet.buffer;
  }

  function parseChunkPacket(packetLike) {
    const packetView = toUint8Array(packetLike);
    if (packetView.byteLength < LEGACY_CHUNK_HEADER_BYTES) {
      throw new Error('Invalid chunk packet');
    }

    const view = new DataView(packetView.buffer, packetView.byteOffset, packetView.byteLength);
    const isV2Packet = packetView.byteLength >= CHUNK_HEADER_BYTES
      && view.getUint8(0) === PACKET_MAGIC_A
      && view.getUint8(1) === PACKET_MAGIC_B
      && view.getUint8(2) === PACKET_VERSION
      && view.getUint8(3) === PACKET_TYPE_DATA;
    const payloadOffset = isV2Packet ? CHUNK_HEADER_BYTES : LEGACY_CHUNK_HEADER_BYTES;
    const index = isV2Packet ? view.getUint32(4) : view.getUint32(0);
    const total = isV2Packet ? view.getUint32(8) : view.getUint32(4);
    const packetIndex = isV2Packet ? view.getUint16(12) : 0;
    const packetTotal = isV2Packet ? view.getUint16(14) : 1;
    const size = isV2Packet ? view.getUint32(16) : view.getUint32(8);

    if (packetView.byteLength !== payloadOffset + size) {
      throw new Error('Invalid chunk packet size');
    }

    return {
      version: isV2Packet ? PACKET_VERSION : 1,
      index,
      total,
      packetIndex,
      packetTotal,
      size,
      payload: packetView.buffer.slice(
        packetView.byteOffset + payloadOffset,
        packetView.byteOffset + payloadOffset + size
      )
    };
  }

  function collectMissingChunkIndexes(chunks) {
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

  function normalizeRange(start, end) {
    const safeStart = Math.max(0, Number(start) || 0);
    const safeEnd = Math.max(safeStart, Number(end) || safeStart);
    return {
      start: Math.floor(safeStart),
      end: Math.floor(safeEnd)
    };
  }

  function collectChunkRanges(indexes) {
    if (!Array.isArray(indexes) || indexes.length === 0) {
      return [];
    }

    const normalized = Array.from(new Set(indexes
      .map(index => Math.floor(Number(index)))
      .filter(index => Number.isFinite(index) && index >= 0)))
      .sort((a, b) => a - b);

    if (normalized.length === 0) {
      return [];
    }

    const ranges = [];
    let start = normalized[0];
    let end = normalized[0];

    for (let i = 1; i < normalized.length; i += 1) {
      const current = normalized[i];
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
    if (!Array.isArray(ranges) || ranges.length === 0) {
      return [];
    }

    const indexes = [];
    for (const range of ranges) {
      if (!range || !Number.isFinite(range.start)) {
        continue;
      }
      const normalized = normalizeRange(range.start, range.end);
      for (let index = normalized.start; index <= normalized.end; index += 1) {
        indexes.push(index);
      }
    }
    return indexes;
  }

  function collectMissingChunkRanges(chunks) {
    return collectChunkRanges(collectMissingChunkIndexes(chunks));
  }

  function splitChunkIntoPackets(payload, packetSize) {
    const payloadView = toUint8Array(payload);
    const safePacketSize = Math.max(1024, Math.floor(Number(packetSize) || DEFAULT_PACKET_SIZE));
    const packets = [];
    const packetTotal = Math.max(1, Math.ceil(payloadView.byteLength / safePacketSize));

    for (let packetIndex = 0; packetIndex < packetTotal; packetIndex += 1) {
      const start = packetIndex * safePacketSize;
      const end = Math.min(start + safePacketSize, payloadView.byteLength);
      packets.push({
        packetIndex,
        packetTotal,
        payload: payloadView.slice(start, end)
      });
    }

    return packets;
  }

  function pickFileChannelIndex(chunkIndex, channelCount) {
    const safeCount = Math.max(1, Math.floor(Number(channelCount) || 0));
    const safeChunkIndex = Math.max(0, Math.floor(Number(chunkIndex) || 0));
    return safeChunkIndex % safeCount;
  }

  return {
    DEFAULT_CHUNK_SIZE,
    DEFAULT_PACKET_SIZE,
    DEFAULT_SEND_WINDOW,
    DEFAULT_MAX_BUFFERED_AMOUNT,
    DEFAULT_BUFFERED_LOW_THRESHOLD,
    FILE_CHANNEL_COUNT,
    ACK_BATCH_SIZE,
    ACK_FLUSH_INTERVAL_MS,
    LEGACY_CHUNK_HEADER_BYTES,
    CHUNK_HEADER_BYTES,
    PACKET_VERSION,
    buildChunkPacket,
    parseChunkPacket,
    collectMissingChunkIndexes,
    collectChunkRanges,
    expandChunkRanges,
    collectMissingChunkRanges,
    splitChunkIntoPackets,
    pickFileChannelIndex
  };
});
