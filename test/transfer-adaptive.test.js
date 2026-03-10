const assert = require('assert');
const adaptive = require('../www/app/transfer-adaptive');

module.exports = function runTransferAdaptiveTests() {
  const chunkPolicy = adaptive.createChunkPolicy();
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(5), 256 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(25), 256 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(80), 128 * 1024);
  assert.strictEqual(chunkPolicy.resolveChunkSizeByRtt(180), 64 * 1024);

  const controller = adaptive.createCongestionController({
    initialWindow: 4,
    minWindow: 4,
    maxWindow: 64,
    slowStartThreshold: 12
  });
  assert.strictEqual(controller.getWindow(), 4);
  assert.strictEqual(controller.getStats().phase, 'slow-start');

  for (let i = 0; i < 6; i += 1) {
    controller.onAck({ rttMs: 20, ackedCount: 1 });
  }
  assert.ok(controller.getWindow() > 4, 'window should grow under healthy network');

  for (let i = 0; i < 32; i += 1) {
    controller.onAck({ rttMs: 18, ackedCount: 1 });
  }
  const grown = controller.getWindow();
  assert.ok(grown >= 12, 'window should enter congestion avoidance after slow start');
  assert.strictEqual(controller.getStats().phase, 'congestion-avoidance');

  controller.onLoss(4, 16);
  assert.ok(controller.getWindow() < grown, 'window should shrink under loss');
  assert.ok(controller.getWindow() >= 4, 'window should not go below minWindow');
};
