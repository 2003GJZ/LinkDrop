(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
    return;
  }
  root.TransferAdaptive = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const KB = 1024;
  const MB = 1024 * KB;
  const GB = 1024 * MB;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function normalizeTransferInput(rttInput, fileSizeInput) {
    if (rttInput && typeof rttInput === 'object') {
      return {
        rttMs: Number.isFinite(rttInput.rttMs) ? rttInput.rttMs : 80,
        fileSizeBytes: Number.isFinite(rttInput.fileSizeBytes) ? rttInput.fileSizeBytes : 0
      };
    }

    return {
      rttMs: Number.isFinite(rttInput) ? rttInput : 80,
      fileSizeBytes: Number.isFinite(fileSizeInput) ? fileSizeInput : 0
    };
  }

  function resolveChunkSizeProfile(rttInput, fileSizeInput) {
    const input = normalizeTransferInput(rttInput, fileSizeInput);
    let chunkSize = 64 * KB;

    if (input.rttMs < 10) {
      chunkSize = 64 * KB;
    } else if (input.rttMs < 120) {
      chunkSize = 128 * KB;
    }

    if (input.fileSizeBytes >= 2 * GB) {
      chunkSize = Math.max(chunkSize, 256 * KB);
    } else if (input.fileSizeBytes >= 512 * MB) {
      chunkSize = Math.max(chunkSize, 128 * KB);
    }

    return chunkSize;
  }

  function resolvePacketSizeProfile(rttInput, chunkSize) {
    const input = normalizeTransferInput(rttInput, 0);
    const safeChunkSize = Math.max(16 * KB, Math.floor(Number(chunkSize) || 0));

    if (input.rttMs < 50) {
      return Math.min(64 * KB, safeChunkSize);
    }
    if (input.rttMs < 120) {
      return Math.min(32 * KB, safeChunkSize);
    }
    return Math.min(16 * KB, safeChunkSize);
  }

  function resolveTargetInflightBytes(rttMs) {
    if (rttMs < 50) {
      return 2 * MB;
    }
    if (rttMs < 120) {
      return 1536 * KB;
    }
    return 1 * MB;
  }

  function createChunkPolicy() {
    function resolveChunkSizeByRtt(rttInput, fileSizeInput) {
      return resolveChunkSizeProfile(rttInput, fileSizeInput);
    }

    function resolvePacketSizeByRtt(rttInput, chunkSize) {
      return resolvePacketSizeProfile(rttInput, chunkSize);
    }

    function resolveInitialWindowByRtt(rttInput, chunkSize, fileSizeInput) {
      const input = normalizeTransferInput(rttInput, fileSizeInput);
      const resolvedChunkSize = Math.max(16 * KB, Math.floor(Number(chunkSize) || resolveChunkSizeProfile(input)));
      const targetInflightBytes = resolveTargetInflightBytes(input.rttMs);
      return clamp(Math.round(targetInflightBytes / resolvedChunkSize), 4, 32);
    }

    return {
      resolveChunkSizeByRtt,
      resolvePacketSizeByRtt,
      resolveInitialWindowByRtt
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
