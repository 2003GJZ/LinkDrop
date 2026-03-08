const assert = require('assert');
const adaptive = require('../www/app/transfer-adaptive');

module.exports = function runTransferAdaptiveTests() {
  const chunkPolicy = adaptive.createChunkPolicy();
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(5), 256 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(25), 128 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(80), 64 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(180), 32 * 1024);

  const controller = adaptive.createCongestionController({
    initialWindow: 16,
    minWindow: 8,
    maxWindow: 64
  });
  assert.strictEqual(controller.getWindow(), 16);

  for (let i = 0; i < 25; i += 1) {
    controller.onAck({ rttMs: 20 });
  }
  assert.ok(controller.getWindow() > 16, 'window should grow under healthy network');

  const grown = controller.getWindow();
  for (let i = 0; i < 40; i += 1) {
    controller.onLoss(1, 1);
  }
  assert.ok(controller.getWindow() < grown, 'window should shrink under heavy loss');
  assert.ok(controller.getWindow() >= 8, 'window should not go below minWindow');
};
