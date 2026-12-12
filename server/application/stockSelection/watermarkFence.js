// 选股并发一致性水位围栏与阶段耗时观测（Item 16）
// 职责：
//   1) 在并行读取前后分别采样完整输入水位；若计算期间水位发生变化，丢弃混合结果并按预算有界重试；
//   2) 持续变化超过上限时返回明确等待原因（409 / SELECTION_WATERMARK_MOVING），绝不返回混合快照；
//   3) 统一记录 connectWaitMs / queryMs / computeMs / serializeMs 阶段耗时。
'use strict';

function watermarkSignature(watermark) {
  if (watermark == null) return '';
  if (typeof watermark === 'string') return watermark;
  try {
    return JSON.stringify(watermark);
  } catch (_) {
    return String(watermark);
  }
}

async function runWithWatermarkFence({
  readWatermark,
  execute,
  maxRetries = 2,
  retryDelayMs = 40,
} = {}) {
  const attempts = Math.max(1, Number(maxRetries) + 1);
  const startedAt = Date.now();
  let lastBefore = null;
  let lastAfter = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const before = await readWatermark();
    const beforeSig = watermarkSignature(before);
    const execStart = Date.now();
    const value = await execute({ attempt, watermark: before });
    const queryMs = Date.now() - execStart;
    const after = await readWatermark();
    const afterSig = watermarkSignature(after);

    lastBefore = before;
    lastAfter = after;

    if (beforeSig === afterSig) {
      return {
        ok: true,
        consistent: true,
        attempts: attempt,
        watermark: after,
        value,
        timing: {
          totalMs: Date.now() - startedAt,
          queryMs,
        },
      };
    }

    if (attempt < attempts && retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }
  }

  const err = new Error('底层选股数据正在更新，请稍后重试以获取一致快照');
  err.status = 409;
  err.code = 'SELECTION_WATERMARK_MOVING';
  err.details = {
    attempts,
    beforeWatermark: lastBefore,
    afterWatermark: lastAfter,
  };
  throw err;
}

module.exports = {
  watermarkSignature,
  runWithWatermarkFence,
};
