const assert = require('assert');
const transferProtocol = require('../www/app/transfer-protocol');

module.exports = function runTransferProtocolTests() {
  const payload = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  const packet = transferProtocol.buildChunkPacket({
    index: 7,
    total: 128,
    packetIndex: 2,
    packetTotal: 4,
    payload
  });
  const parsed = transferProtocol.parseChunkPacket(packet);

  assert.strictEqual(parsed.version, transferProtocol.PACKET_VERSION);
  assert.strictEqual(parsed.index, 7);
  assert.strictEqual(parsed.total, 128);
  assert.strictEqual(parsed.packetIndex, 2);
  assert.strictEqual(parsed.packetTotal, 4);
  assert.strictEqual(parsed.size, 5);
  assert.deepStrictEqual(Array.from(new Uint8Array(parsed.payload)), [1, 2, 3, 4, 5]);

  const legacyPacket = new Uint8Array(12 + 3);
  const legacyView = new DataView(legacyPacket.buffer);
  legacyView.setUint32(0, 9);
  legacyView.setUint32(4, 10);
  legacyView.setUint32(8, 3);
  legacyPacket.set([6, 7, 8], 12);
  const parsedLegacy = transferProtocol.parseChunkPacket(legacyPacket.buffer);
  assert.strictEqual(parsedLegacy.version, 1);
  assert.strictEqual(parsedLegacy.index, 9);
  assert.strictEqual(parsedLegacy.total, 10);
  assert.strictEqual(parsedLegacy.packetIndex, 0);
  assert.strictEqual(parsedLegacy.packetTotal, 1);
  assert.deepStrictEqual(Array.from(new Uint8Array(parsedLegacy.payload)), [6, 7, 8]);

  const holes = transferProtocol.collectMissingChunkIndexes([null, new ArrayBuffer(1), null, null, new ArrayBuffer(1)]);
  assert.deepStrictEqual(holes, [0, 2, 3]);

  const ranges = transferProtocol.collectChunkRanges([5, 2, 3, 4, 9, 11, 10, 3]);
  assert.deepStrictEqual(ranges, [
    { start: 2, end: 5 },
    { start: 9, end: 11 }
  ]);
  assert.deepStrictEqual(transferProtocol.expandChunkRanges(ranges), [2, 3, 4, 5, 9, 10, 11]);
  assert.deepStrictEqual(
    transferProtocol.collectMissingChunkRanges([new ArrayBuffer(1), null, null, new ArrayBuffer(1), null]),
    [
      { start: 1, end: 2 },
      { start: 4, end: 4 }
    ]
  );

  const splitPayload = new Uint8Array(40 * 1024);
  for (let i = 0; i < splitPayload.length; i += 1) {
    splitPayload[i] = i % 251;
  }
  const packets = transferProtocol.splitChunkIntoPackets(splitPayload, 16 * 1024);
  assert.strictEqual(packets.length, 3);
  assert.strictEqual(packets[0].packetIndex, 0);
  assert.strictEqual(packets[0].packetTotal, 3);
  assert.strictEqual(packets[2].payload.byteLength, 8 * 1024);
  assert.strictEqual(transferProtocol.pickFileChannelIndex(11, 4), 3);

  assert.throws(() => {
    transferProtocol.parseChunkPacket(new Uint8Array([1, 2]).buffer);
  }, /Invalid chunk packet/);
};
