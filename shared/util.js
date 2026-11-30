// 纯工具函数层：不 import 任何 Chrome API，因此可以直接在 Node 里单测。
// 被 service worker / 验证页 / 配置页 / 测试共用。

/** 密码学安全的 [0, max) 随机整数。用拒绝采样消除取模偏置。 */
export function randomInt(max) {
  if (!Number.isInteger(max) || max <= 0) throw new RangeError('randomInt: max 必须是正整数');
  if (max === 1) return 0;
  const limit = Math.floor(0x100000000 / max) * max; // 丢弃 >= limit 的样本
  const buf = new Uint32Array(1);
  let v;
  do {
    crypto.getRandomValues(buf);
    v = buf[0];
  } while (v >= limit);
  return v % max;
}

/** HTML 转义。验证码里含 < > & " ' ，任何 innerHTML 拼接都必须先过这里。 */
export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

/** 取出 URL 的 host，失败返回空串。 */
export function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * 站点名归一化：去掉协议、路径、末尾点、开头的 www.。
 * 因为闸门按"主域 + 全部子域"生效，www. 前缀没有区分意义。
 */
export function normalizeSite(site) {
  return String(site || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '')
    .replace(/\.+$/, '');
}

/** 判断归一化后的站点名是否为合法域名（至少含一个点，不含连续点或非法字符）。 */
export function isValidSite(site) {
  const s = normalizeSite(site);
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(s);
}

/** 把站点列表编译成 DNR regexFilter 用的正则源码。无有效站点时返回 null。 */
export function siteRegexSource(sites) {
  const list = [...new Set((sites || []).map(normalizeSite).filter(isValidSite))];
  if (!list.length) return null;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 只允许 http/https；([^/?#]*\.)? 允许任意层子域；结尾必须是 / ? # : 或行尾，
  // 这样 bilibili.com.evil.com 不会被误匹配（RE2 不支持 lookahead，所以用消费式写法）。
  return '^https?://([^/?#]*\\.)?(' + list.map(esc).join('|') + ')([/?#:]|$)';
}

/** 该 URL 是否属于被闸门管辖的网站。 */
export function isGatedUrl(url, sites) {
  const src = siteRegexSource(sites);
  if (!src) return false;
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  return new RegExp(src, 'i').test(url);
}

/**
 * 返回该 URL 命中的第一个受管站点（归一化后的域名），没命中返回 null。
 * 频率封锁按站点分开计数，所以需要知道"这属于哪个站"。
 */
export function matchSite(url, sites) {
  if (!/^https?:\/\//i.test(String(url || ''))) return null;
  for (const site of sites || []) {
    const normalized = normalizeSite(site);
    if (!normalized) continue;
    const src = siteRegexSource([normalized]);
    if (src && new RegExp(src, 'i').test(url)) return normalized;
  }
  return null;
}

/**
 * 构造验证页 URL。目标地址放在 #fragment 里而不是 query：
 * fragment 可以完整包含 ? & = # 而不会被截断，也不会泄漏到任何网络请求。
 */
export function buildChallengeUrl(challengeBaseUrl, targetUrl) {
  return challengeBaseUrl + '#' + targetUrl;
}

/** 从验证页的 location.hash 还原目标地址。 */
export function targetFromHash(hash) {
  const raw = String(hash || '').replace(/^#/, '');
  return /^https?:\/\//i.test(raw) ? raw : '';
}

/** 两个地址是否同源且同路径（只有 query/hash 差异）。用于识别"页面自己整理了下 URL"。 */
export function sameOriginPath(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

/** 毫秒 -> 人类可读的剩余时间。 */
export function formatRemain(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s < 60) return s + ' 秒';
  return Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
}
