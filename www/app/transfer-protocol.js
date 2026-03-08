(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TransferProtocol = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_CHUNK_SIZE = 64 * 1024;
  const DEFAULT_SEND_WINDOW = 32;
  const DEFAULT_MAX_BUFFERED_AMOUNT = 1024 * 1024;
  const DEFAULT_BUFFERED_LOW_THRESHOLD = 512 * 1024;
  const CHUNK_HEADER_BYTES = 12;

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
    const { index, total, payload } = input;
    const payloadView = toUint8Array(payload);
    const packet = new Uint8Array(CHUNK_HEADER_BYTES + payloadView.byteLength);
    const view = new DataView(packet.buffer);

    view.setUint32(0, index);
    view.setUint32(4, total);
    view.setUint32(8, payloadView.byteLength);
    packet.set(payloadView, CHUNK_HEADER_BYTES);
    return packet.buffer;
  }

  function parseChunkPacket(packetLike) {
    const packetView = toUint8Array(packetLike);
    if (packetView.byteLength < CHUNK_HEADER_BYTES) {
      throw new Error('Invalid chunk packet');
    }

    const view = new DataView(packetView.buffer, packetView.byteOffset, packetView.byteLength);
    const index = view.getUint32(0);
    const total = view.getUint32(4);
    const size = view.getUint32(8);
    const payloadOffset = CHUNK_HEADER_BYTES;

    if (packetView.byteLength !== payloadOffset + size) {
      throw new Error('Invalid chunk packet size');
    }

    return {
      index,
      total,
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

  return {
    DEFAULT_CHUNK_SIZE,
    DEFAULT_SEND_WINDOW,
    DEFAULT_MAX_BUFFERED_AMOUNT,
    DEFAULT_BUFFERED_LOW_THRESHOLD,
    CHUNK_HEADER_BYTES,
    buildChunkPacket,
    parseChunkPacket,
    collectMissingChunkIndexes
  };
});
