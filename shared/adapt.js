// 自适应难度：记录每种输入方式的实测耗时，把"更费时间"的模式长度压缩，
// 目标是让三种模式的总耗时都逼近普通模式（正序大小写字母+符号）。
//
// 关键设计（第一版写错过一次，记在这里）：
//   一开始我直接对"总耗时"取平均，结果控制器剧烈振荡 —— 因为样本窗口里混着
//   "旧长度下的长耗时"和"新长度下的短耗时"，均值永远滞后于当前长度。
//   现在改成**归一化到每单位耗时**（ms / 字符数，或 ms / 条目数）：
//   这个量跟当前长度无关，历史样本永远有效，估计不滞后，也不需要清空样本。
//
//   目标总时长 = 普通模式的平均总耗时（普通模式长度固定，所以它就是基准）；
//   某模式的理想长度 = 目标总时长 / 该模式的每单位耗时。

export const ADAPT_LIMITS = {
  maxSamples: 12,
  minSamples: 3,
  /** 最短长度，避免缩到没法用 */
  minLength: 8,
  /** 相对误差在这个范围内就不动，避免来回抖 */
  deadband: 0.1,
  /** 每轮朝目标走多少（0~1） */
  damping: 0.7,
  minSampleMs: 500,
  maxSampleMs: 10 * 60 * 1000,
};

/** 可调节的模式（普通模式是基准，不在其中）。 */
export const ADAPT_MODES = ['reverse', 'kana'];

export function emptyAdaptState() {
  return { samples: { normal: [], reverse: [], kana: [] }, lengths: {} };
}

/** 去掉最高最低后的均值；样本不足 4 个时直接平均。 */
export function averageDuration(list) {
  if (!Array.isArray(list) || !list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  const trimmed = sorted.length >= 4 ? sorted.slice(1, -1) : sorted;
  return trimmed.reduce((sum, value) => sum + value, 0) / trimmed.length;
}

/**
 * 记一个样本。
 * @param {object} state
 * @param {'normal'|'reverse'|'kana'} mode
 * @param {number} ms        本次从"出码"到"通过"的耗时
 * @param {number} lengthUsed 本次的长度（字符数 / 条目数），用于归一化
 */
export function recordSample(state, mode, ms, lengthUsed, limits = ADAPT_LIMITS) {
  const cfg = { ...ADAPT_LIMITS, ...limits };
  const value = Number(ms);
  const units = Math.max(1, Math.trunc(Number(lengthUsed)) || 1);
  if (!Number.isFinite(value) || value < cfg.minSampleMs || value > cfg.maxSampleMs) return state;

  // 普通模式存"总耗时"当基准；其他模式存"每单位耗时"，与长度解耦
  const normalized = mode === 'normal' ? Math.round(value) : Math.round(value / units);
  const base = state && state.samples ? state : emptyAdaptState();
  const samples = { ...base.samples, [mode]: [...(base.samples[mode] || []), normalized].slice(-cfg.maxSamples) };
  return { samples, lengths: { ...(base.lengths || {}) } };
}

/**
 * 按样本重算各模式长度。
 * @param {object} state
 * @param {{reverse: number, kana: number}} ceilings 各模式配置的"上限长度"
 */
export function calibrate(state, ceilings = {}, limits = ADAPT_LIMITS) {
  const cfg = { ...ADAPT_LIMITS, ...limits };
  const base = state && state.samples ? state : emptyAdaptState();
  const samples = base.samples;
  const current = base.lengths || {};
  const lengths = {};

  const target = averageDuration(samples.normal);
  const baseReady = target > 0 && (samples.normal || []).length >= cfg.minSamples;

  for (const mode of ADAPT_MODES) {
    const ceiling = Math.max(cfg.minLength, Math.trunc(Number(ceilings[mode])) || cfg.minLength);
    const now = Math.max(cfg.minLength, Math.min(ceiling, Math.trunc(Number(current[mode])) || ceiling));
    const list = samples[mode] || [];

    if (!baseReady || list.length < cfg.minSamples) {
      lengths[mode] = now;
      continue;
    }

    const cost = averageDuration(list); // 每字符 / 每条目耗时
    if (!(cost > 0)) {
      lengths[mode] = now;
      continue;
    }

    const desired = Math.max(cfg.minLength, Math.min(ceiling, Math.round(target / cost)));
    const diff = desired - now;
    if (Math.abs(diff) <= Math.max(1, Math.round(now * cfg.deadband))) {
      lengths[mode] = now; // 已经够接近，不动
      continue;
    }
    lengths[mode] = Math.max(cfg.minLength, Math.min(ceiling, Math.round(now + diff * cfg.damping)));
  }

  return { samples: { ...samples }, lengths };
}

/** 只需要长度时用（读状态时调用，不写库）。 */
export function adaptiveLengths(state, ceilings, limits = ADAPT_LIMITS) {
  return calibrate(state, ceilings, limits).lengths;
}

/** 各模式的平均耗时，给设置页/弹窗显示用。 */
export function adaptSummary(state, ceilings, limits = ADAPT_LIMITS) {
  const cfg = { ...ADAPT_LIMITS, ...limits };
  const base = state && state.samples ? state : emptyAdaptState();
  const lengths = calibrate(base, ceilings, cfg).lengths;
  const target = averageDuration(base.samples.normal);
  return {
    targetMs: Math.round(target),
    lengths,
    modes: {
      normal: { samples: (base.samples.normal || []).length, averageMs: Math.round(target) },
      reverse: {
        samples: (base.samples.reverse || []).length,
        averageMs: Math.round(averageDuration(base.samples.reverse) * lengths.reverse),
      },
      kana: {
        samples: (base.samples.kana || []).length,
        averageMs: Math.round(averageDuration(base.samples.kana) * lengths.kana),
      },
    },
  };
}
