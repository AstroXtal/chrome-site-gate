// 配置：默认值 + 读写 + 归一化。默认值体现"只放行这一次导航"的严格档位。
import { normalizeSite, isValidSite } from './util.js';
import { LENGTH_MIN, LENGTH_MAX, CODE_MAX } from './codegen.js';
import { DEFAULT_RATE } from './ratelimit.js';

export const CONFIG_KEY = 'config';

export const DEFAULT_CONFIG = {
  /** 受管主域，按"主域 + 全部子域"拦截。 */
  sites: ['bilibili.com'],
  /** 验证码长度。需求为 30 位。 */
  codeLength: 30,
  /** 四类字符各至少出现一次。 */
  requireAllClasses: true,
  /** 剔除 0OoIl1 等易混字符（默认关闭 = 保留全集）。 */
  excludeAmbiguous: false,
  /** 输入难度：以多大概率强制下一位与上一位"需要 Shift / 不需要 Shift"相反。0 = 关闭。 */
  shiftChaos: 0.65,
  /** 输入难度：易混字符（0Oo / 1Il / 5S / '" …）的抽样权重。1 = 关闭。 */
  confusableBoost: 2,

  /** ---- 输入方式随机（百分比，剩余份额给"正常输入"；默认三种等概率）---- */
  /** 抽中"纯日语假名混排"的概率。 */
  modeKanaShare: 33,
  /** 抽中"逆序输入"的概率。 */
  modeReverseShare: 33,
  /** 日语模式的条目数（假名 + 汉字，每项一个字形）。 */
  kanaLength: 45,
  /** 日语模式里每个位置抽中"带罗马音标注的汉字"的百分比。0 = 纯假名。 */
  kanjiShare: 30,
  /** 允许粘贴（默认关闭 = 禁粘贴，否则这道验证形同虚设）。 */
  allowPaste: false,
  /** SPA 路由兜底：站内 pushState 跳转也重新验证（关闭后 B 站首页点视频将不再拦）。 */
  spaGuard: true,
  /** 防抖动窗口：放行后允许该标签页在这么多毫秒内吸收连锁重定向，随后立刻上锁。 */
  jitterMs: 3000,
  /** 定时巡视（分钟）。>0 时每隔这么久强制重载受管标签页一次，把它重新打回验证页。0 = 关闭。 */
  patrolMinutes: 0,

  /** ---- 访问频率封锁（预设：30 分钟内超过 10 次访问同一站点 → 封锁 15 分钟）---- */
  rateEnabled: DEFAULT_RATE.enabled,
  rateWindowMinutes: DEFAULT_RATE.windowMinutes,
  rateMaxVisits: DEFAULT_RATE.maxVisits,
  rateLockMinutes: DEFAULT_RATE.lockMinutes,
  /** 解封用的长验证码长度。 */
  lockCodeLength: 180,
};

/** 把配置里的频率封锁项整理成 ratelimit.js 需要的形状。 */
export function rateOptions(config) {
  return {
    enabled: !!config.rateEnabled,
    windowMinutes: config.rateWindowMinutes,
    maxVisits: config.rateMaxVisits,
    lockMinutes: config.rateLockMinutes,
  };
}

/** 生成验证码需要的选项（普通码与解封长码共用）。 */
export function codeOptions(config) {
  return {
    requireAllClasses: config.requireAllClasses,
    excludeAmbiguous: config.excludeAmbiguous,
    confusableBoost: config.confusableBoost,
    shiftChaos: config.shiftChaos,
  };
}

/** 输入方式的权重（百分比）。剩余份额由 rollInputMode 留给"正常输入"。 */
export function modeWeights(config) {
  return { kana: config.modeKanaShare, reverse: config.modeReverseShare };
}

/** 三种输入方式的实际占比，用于配置页显示。 */
export function modeShares(config) {
  const kana = config.modeKanaShare;
  const reverse = config.modeReverseShare;
  return { kana, reverse, normal: Math.max(0, 100 - kana - reverse) };
}

/** 把任意输入收敛成一份合法配置。 */
export function normalizeConfig(raw) {
  const merged = { ...DEFAULT_CONFIG, ...(raw || {}) };
  let sites = Array.isArray(merged.sites) ? merged.sites : String(merged.sites || '').split(/[\s,;]+/);
  sites = [...new Set(sites.map(normalizeSite).filter(isValidSite))];

  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };

  const clampInt = (value, fallback, min, max) =>
    Math.max(min, Math.min(max, Math.trunc(num(value, fallback))));
  const clampNum = (value, fallback, min, max) => Math.max(min, Math.min(max, num(value, fallback)));

  return {
    sites: sites.length ? sites : [...DEFAULT_CONFIG.sites],
    codeLength: clampInt(merged.codeLength, DEFAULT_CONFIG.codeLength, LENGTH_MIN, CODE_MAX),
    requireAllClasses: !!merged.requireAllClasses,
    excludeAmbiguous: !!merged.excludeAmbiguous,
    shiftChaos: Math.round(clampNum(merged.shiftChaos, DEFAULT_CONFIG.shiftChaos, 0, 1) * 100) / 100,
    confusableBoost: clampInt(merged.confusableBoost, DEFAULT_CONFIG.confusableBoost, 1, 5),
    modeKanaShare: clampInt(merged.modeKanaShare, DEFAULT_CONFIG.modeKanaShare, 0, 100),
    modeReverseShare: clampInt(merged.modeReverseShare, DEFAULT_CONFIG.modeReverseShare, 0, 100),
    kanaLength: clampInt(merged.kanaLength, DEFAULT_CONFIG.kanaLength, LENGTH_MIN, 128),
    kanjiShare: clampInt(merged.kanjiShare, DEFAULT_CONFIG.kanjiShare, 0, 100),
    allowPaste: !!merged.allowPaste,
    spaGuard: !!merged.spaGuard,
    jitterMs: clampInt(merged.jitterMs, DEFAULT_CONFIG.jitterMs, 0, 15000),
    patrolMinutes: clampInt(merged.patrolMinutes, DEFAULT_CONFIG.patrolMinutes, 0, 240),

    rateEnabled: !!merged.rateEnabled,
    rateWindowMinutes: clampInt(merged.rateWindowMinutes, DEFAULT_CONFIG.rateWindowMinutes, 1, 1440),
    rateMaxVisits: clampInt(merged.rateMaxVisits, DEFAULT_CONFIG.rateMaxVisits, 1, 500),
    rateLockMinutes: clampInt(merged.rateLockMinutes, DEFAULT_CONFIG.rateLockMinutes, 1, 1440),
    lockCodeLength: clampInt(merged.lockCodeLength, DEFAULT_CONFIG.lockCodeLength, LENGTH_MIN, LENGTH_MAX),
  };
}

/** 读取配置（仅用于扩展页面 / service worker）。 */
export async function loadConfig() {
  const stored = await chrome.storage.local.get(CONFIG_KEY);
  return normalizeConfig(stored[CONFIG_KEY]);
}

/** 写入配置。 */
export async function saveConfig(raw) {
  const config = normalizeConfig(raw);
  await chrome.storage.local.set({ [CONFIG_KEY]: config });
  return config;
}
