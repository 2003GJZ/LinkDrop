(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TransferAdaptive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KB = 1024;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function createChunkPolicy() {
    function resolveChunkSizeByRtt(rttMs) {
      const rtt = Number.isFinite(rttMs) ? rttMs : 80;
      if (rtt < 10) {
        return 256 * KB;
      }
      if (rtt < 50) {
        return 128 * KB;
      }
      if (rtt < 120) {
        return 64 * KB;
      }
      return 32 * KB;
    }

    return {
      resolveChunkSizeByRtt
    };
  }

  function createCongestionController(input) {
    const config = Object.assign({
      initialWindow: 32,
      minWindow: 8,
      maxWindow: 128,
      sampleWindow: 20
    }, input || {});

    let windowSize = clamp(config.initialWindow, config.minWindow, config.maxWindow);
    let ackSampleCount = 0;
    let lossUnits = 0;
    let sentUnits = 0;
    let rttEwma = 0;

    function maybeRecalculateWindow() {
      if (sentUnits < config.sampleWindow) {
        return;
      }

      const lossRate = sentUnits > 0 ? (lossUnits / sentUnits) : 0;

      if (lossRate > 0.03) {
        windowSize = Math.floor(windowSize * 0.7);
      } else if (lossRate < 0.01) {
        const growBy = rttEwma > 0 && rttEwma < 40 ? 4 : 2;
        windowSize += growBy;
      } else if (lossRate < 0.02) {
        windowSize += 1;
      }

      windowSize = clamp(windowSize, config.minWindow, config.maxWindow);
      ackSampleCount = 0;
      lossUnits = 0;
      sentUnits = 0;
    }

    function onAck(data) {
      const rtt = data && Number.isFinite(data.rttMs) ? data.rttMs : 0;
      ackSampleCount += 1;
      sentUnits += 1;

      if (rtt > 0) {
        rttEwma = rttEwma <= 0 ? rtt : (rttEwma * 0.8 + rtt * 0.2);
      }

      maybeRecalculateWindow();
      return windowSize;
    }

    function onLoss(lossCount, sentCount) {
      const safeLoss = Math.max(0, Number(lossCount) || 0);
      const safeSent = Math.max(safeLoss, Number(sentCount) || 0);
      if (safeSent <= 0) {
        return windowSize;
      }

      lossUnits += safeLoss;
      sentUnits += safeSent;
      maybeRecalculateWindow();
      return windowSize;
    }

    function getWindow() {
      return windowSize;
    }

    function getStats() {
      return {
        windowSize,
        rttEwma,
        pendingAckSampleCount: ackSampleCount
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
