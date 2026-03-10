(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TransferAdaptive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function createChunkPolicy() {
    function resolveChunkSizeByRtt(rttMs) {
      const rtt = Number.isFinite(rttMs) ? rttMs : 80;
      if (rtt < 10) {
        return 256 * 1024;
      }
      if (rtt < 50) {
        return 256 * 1024;
      }
      if (rtt < 120) {
        return 128 * 1024;
      }
      return 64 * 1024;
    }

    return {
      resolveChunkSizeByRtt
    };
  }

  function createCongestionController(input) {
    const config = Object.assign({
      initialWindow: 8,
      minWindow: 4,
      maxWindow: 64,
      slowStartThreshold: 24
    }, input || {});

    let windowSize = clamp(config.initialWindow, config.minWindow, config.maxWindow);
    let slowStartThreshold = clamp(
      config.slowStartThreshold,
      config.minWindow + 1,
      config.maxWindow
    );
    let ackSampleCount = 0;
    let additiveCredits = 0;
    let rttEwma = 0;
    let phase = windowSize < slowStartThreshold ? 'slow-start' : 'congestion-avoidance';

    function syncPhase() {
      phase = windowSize < slowStartThreshold ? 'slow-start' : 'congestion-avoidance';
    }

    function onAck(data) {
      const ackedCount = Math.max(1, Number(data && data.ackedCount) || 1);
      const rtt = data && Number.isFinite(data.rttMs) ? data.rttMs : 0;
      ackSampleCount += ackedCount;

      if (rtt > 0) {
        rttEwma = rttEwma <= 0 ? rtt : (rttEwma * 0.8 + rtt * 0.2);
      }

      if (windowSize < slowStartThreshold) {
        windowSize = clamp(windowSize + ackedCount, config.minWindow, config.maxWindow);
      } else {
        additiveCredits += ackedCount;
        while (additiveCredits >= windowSize) {
          additiveCredits -= windowSize;
          windowSize = clamp(windowSize + 1, config.minWindow, config.maxWindow);
        }
      }

      syncPhase();
      return windowSize;
    }

    function onLoss(lossCount, sentCount) {
      const safeLoss = Math.max(0, Number(lossCount) || 0);
      const safeSent = Math.max(safeLoss, Number(sentCount) || 0);
      if (safeSent <= 0 || safeLoss <= 0) {
        return windowSize;
      }

      const lossRate = safeLoss / safeSent;
      const factor = lossRate > 0.25 ? 0.5 : 0.7;
      slowStartThreshold = clamp(Math.floor(windowSize * factor), config.minWindow + 1, config.maxWindow);
      windowSize = clamp(Math.floor(windowSize * factor), config.minWindow, config.maxWindow);
      additiveCredits = 0;
      syncPhase();
      return windowSize;
    }

    function getWindow() {
      return windowSize;
    }

    function getStats() {
      return {
        windowSize,
        slowStartThreshold,
        rttEwma,
        pendingAckSampleCount: ackSampleCount,
        phase
      };
    }

    return {
      onAck,
      onLoss,
      getWindow,
      getStats
    };
  }

  return {
    createChunkPolicy,
    createCongestionController
  };
});
