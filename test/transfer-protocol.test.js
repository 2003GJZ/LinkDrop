const assert = require('assert');
const transferProtocol = require('../www/app/transfer-protocol');

module.exports = function runTransferProtocolTests() {
  const payload = new Uint8Array([1, 2, 3, 4, 5]).buffer;
  const packet = transferProtocol.buildChunkPacket({
    index: 7,
    total: 128,
    payload
  });
  const parsed = transferProtocol.parseChunkPacket(packet);

  assert.strictEqual(parsed.index, 7);
  assert.strictEqual(parsed.total, 128);
  assert.strictEqual(parsed.size, 5);
  assert.deepStrictEqual(Array.from(new Uint8Array(parsed.payload)), [1, 2, 3, 4, 5]);

  const holes = transferProtocol.collectMissingChunkIndexes([null, new ArrayBuffer(1), null, null, new ArrayBuffer(1)]);
  assert.deepStrictEqual(holes, [0, 2, 3]);

  assert.throws(() => {
    transferProtocol.parseChunkPacket(new Uint8Array([1, 2]).buffer);
  }, /Invalid chunk packet/);
};
