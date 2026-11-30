// 自律闸门 service worker（MV3 module）。
//
// 拦截链路：
//   1) DNR 重定向规则（dynamic，持久）把受管网站的 main_frame 请求改写为
//      challenge/challenge.html#原URL —— 发生在网络层，原页面 HTML 根本不会下载。
//   2) 验证页通过后发 PASS 消息，这里给该标签页加一条"一次性 allow 规则"，再跳回原地址。
//      目标页提交（onCommitted）后经过一个很短的防抖动窗口立刻撤销 allow，重新上锁。
//   3) 站内 SPA 跳转不产生网络导航，DNR 拦不到，所以用 webNavigation.onHistoryStateUpdated
//      兜底，把标签页重新打回验证页。
//
// ⚠ 作用域坑（踩过一次，记在这里）：
//   DNR 的 condition.tabIds / excludedTabIds **只支持 session 级规则**，写进 dynamic 或
//   static 规则会被整个拒绝，报 "These are only supported for session-scoped rules"。
//   所以两类规则分开下发：
//     - 重定向规则 → updateDynamicRules（持久，浏览器重启也还在，保证闸门不会意外消失）
//     - 放行规则   → updateSessionRules（临时，浏览器一关就没了，天然实现"重启必定上锁"）
//
//   allow 规则的 action 优先级高于 block/redirect，所以同一请求上两者同时命中时以放行为准，
//   不会出现"放行了又被重定向"的死循环。

import { loadConfig, CONFIG_KEY, rateOptions } from '../shared/config.js';
import {
  siteRegexSource,
  isGatedUrl,
  buildChallengeUrl,
  targetFromHash,
  sameOriginPath,
  matchSite,
} from '../shared/util.js';
import { gateStatus, recordVisit, unlockState } from '../shared/ratelimit.js';
import { calibrate, recordSample, adaptiveLengths } from '../shared/adapt.js';

const REDIRECT_RULE_ID = 1;
const ALLOW_RULE_BASE = 10000; // allow 规则 id = 10000 + tabId（session 作用域内独立编号）
const GRANT_KEY = 'grants';
const LASTPAGE_KEY = 'lastPage';
/** 频率封锁状态：刻意放在 local（持久），重启浏览器绕不过封锁。 */
const RATE_KEY = 'rate';
/** 自适应难度状态（各模式耗时样本 + 当前长度），同样持久。 */
const ADAPT_KEY = 'adapt';
const SWEEP_ALARM = 'gate:sweep';
const PATROL_ALARM = 'gate:patrol';
const REVOKE_PREFIX = 'gate:revoke:';

/** 放行后如果目标页迟迟没有提交，这张"通行证"最多存活这么久，防止规则残留。 */
const PENDING_GRANT_MS = 15000;

let cachedConfig = null;
const revokeTimers = new Map();
let rulesQueue = Promise.resolve();

const cfg = async () => cachedConfig || (cachedConfig = await loadConfig());
const challengeBase = () => chrome.runtime.getURL('challenge/challenge.html');
const isAllowRuleId = (id) => id >= ALLOW_RULE_BASE;

/** 串行化规则下发，避免 storage.onChanged 与 CONFIG_CHANGED 并发竞态。 */
function enqueueRules(fn) {
  const run = rulesQueue.then(fn, fn);
  rulesQueue = run.catch(() => {});
  return run;
}

/* ------------------------------------------------------------------ 状态存取 */

async function getGrants() {
  const stored = await chrome.storage.session.get(GRANT_KEY);
  return stored[GRANT_KEY] || {};
}

async function setGrants(grants) {
  await chrome.storage.session.set({ [GRANT_KEY]: grants });
}

/** 每个标签页最后停留的受管页面，只给 SPA 兜底当参照用，不参与放行判定。 */
async function getLastPages() {
  const stored = await chrome.storage.session.get(LASTPAGE_KEY);
  return stored[LASTPAGE_KEY] || {};
}

async function setLastPages(pages) {
  await chrome.storage.session.set({ [LASTPAGE_KEY]: pages });
}

/* --------------------------------------------- 访问频率封锁状态（storage.local） */

async function getRateState() {
  const stored = await chrome.storage.local.get(RATE_KEY);
  return stored[RATE_KEY] || {};
}

async function setRateState(state) {
  await chrome.storage.local.set({ [RATE_KEY]: state });
}

/* ------------------------------------------------- 自适应难度（storage.local） */

async function getAdaptState() {
  const stored = await chrome.storage.local.get(ADAPT_KEY);
  return stored[ADAPT_KEY] || null;
}

async function setAdaptState(state) {
  await chrome.storage.local.set({ [ADAPT_KEY]: state });
}

/** 各模式长度的配置上限（自适应只能在上限之内收缩 / 回涨）。 */
function adaptCeilings(config) {
  return { reverse: config.codeLength, kana: config.kanaLength };
}

/**
 * 站点当前闸门状态。命中配额（窗口内访问已达上限）时顺手把封锁落盘 ——
 * 这就是"第 11 次访问"的判定点。返回给验证页决定显示 30 位码还是封锁页。
 */
async function statusFor(url) {
  const config = await cfg();
  const site = matchSite(url, config.sites);
  if (!site) return { ok: false, error: '目标地址不在闸门名单内' };

  const rate = rateOptions(config);
  const all = await getRateState();
  const now = Date.now();
  let state = all[site] || {};

  // 第 0 步（必须在判定之前）：上一轮封锁刚刚到期 → 把锁与计数一起清空。
  // 只解除倒计时是不够的：30 分钟窗口里那批旧访问还在，下一次判定会立刻再命中 quota，
  // 用户看到的就是"倒计时归零后又跳回 15:00"，永远出不来（活锁）。
  let justExpired = false;
  if (Number(state.lockUntil) > 0 && Number(state.lockUntil) <= now) {
    state = unlockState();
    all[site] = state;
    justExpired = true;
  }

  const status = gateStatus(state, rate, now);
  const storedCount = Array.isArray(state.visits) ? state.visits.length : 0;

  if (status.reason === 'quota') {
    // 第 N+1 次访问：正式上锁
    all[site] = { lockUntil: status.lockUntil, visits: status.visits };
    await setRateState(all);
  } else if (justExpired || storedCount !== status.visits.length) {
    // 到期重置，或顺手清掉窗口外的旧记录
    all[site] = { lockUntil: status.lockUntil, visits: status.visits };
    await setRateState(all);
  }

  return {
    ok: true,
    site,
    locked: status.locked,
    reason: status.reason,
    remainMs: status.remainMs,
    visits: status.visits.length,
    rate,
    codeLength: config.codeLength,
    lockCodeLength: config.lockCodeLength,
    // 自适应长度：验证页据此决定本次逆序 / 日语各出多长
    lengths: adaptiveLengths(await getAdaptState(), adaptCeilings(config)),
    version: chrome.runtime.getManifest().version,
  };
}

/** 放行成功 = 访问了一次，记进滑动窗口。 */
async function recordSiteVisit(site) {
  const config = await cfg();
  const all = await getRateState();
  all[site] = recordVisit(all[site], Date.now(), rateOptions(config));
  await setRateState(all);
}

/** 解封：锁与计数一起清空，重新给满额度。 */
async function clearSiteLock(site) {
  const all = await getRateState();
  all[site] = unlockState();
  await setRateState(all);
}

/* ------------------------------------------------------------------ 规则构造 */

function redirectRule(regexFilter) {
  return {
    id: REDIRECT_RULE_ID,
    priority: 1,
    action: {
      type: 'redirect',
      // 目标 URL 放进 fragment：? & = # 都能原样保留，且不会随请求发出去。
      redirect: { regexSubstitution: challengeBase() + '#\\0' },
    },
    condition: { regexFilter, resourceTypes: ['main_frame'] },
  };
}

function allowRule(tabId, regexFilter) {
  return {
    id: ALLOW_RULE_BASE + tabId,
    // allow 规则本身优先于 block/redirect，这里再给高优先级做双保险。
    priority: 1000,
    action: { type: 'allow' },
    // tabIds 只允许出现在 session 级规则里。
    condition: { regexFilter, tabIds: [tabId], resourceTypes: ['main_frame'] },
  };
}

/* ------------------------------------------------------------------ 规则下发 */

/** 重定向规则：dynamic（持久）。 */
async function syncRedirectRule() {
  const config = await cfg();
  const regexFilter = siteRegexSource(config.sites);
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing.map((rule) => rule.id);
  const addRules = regexFilter ? [redirectRule(regexFilter)] : [];

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (err) {
    console.error('[闸门] 重定向规则下发失败，闸门将处于失效状态：', err);
    throw err;
  }
}

/** 放行规则：session（临时）。按当前 grants 全量对齐，service worker 被回收重启后自愈。 */
async function syncAllowRules() {
  const config = await cfg();
  const regexFilter = siteRegexSource(config.sites);
  const now = Date.now();

  const grants = await getGrants();
  const alive = {};
  const addRules = [];
  for (const [tabId, grant] of Object.entries(grants)) {
    if (!grant || grant.expireAt <= now) continue;
    alive[tabId] = grant;
    if (regexFilter) addRules.push(allowRule(Number(tabId), regexFilter));
  }
  if (Object.keys(alive).length !== Object.keys(grants).length) await setGrants(alive);

  const existing = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = existing.filter((rule) => isAllowRuleId(rule.id)).map((rule) => rule.id);

  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
  } catch (err) {
    // 这里失败只影响"放行"，不会让闸门失效，所以不抛出。
    console.error('[闸门] 放行规则下发失败：', err);
  }
}

function rebuildRules() {
  return enqueueRules(async () => {
    await syncRedirectRule();
    await syncAllowRules();
  });
}

/* ------------------------------------------------------------------ 放行 / 上锁 */

async function isGranted(tabId) {
  const grants = await getGrants();
  const grant = grants[tabId];
  if (!grant) return false;
  if (grant.expireAt <= Date.now()) {
    await revokeTab(tabId);
    return false;
  }
  return true;
}

async function grantOnce(tabId, targetUrl) {
  const config = await cfg();
  const regexFilter = siteRegexSource(config.sites);
  if (!regexFilter || !isGatedUrl(targetUrl, config.sites)) return false;

  const grants = await getGrants();
  grants[tabId] = { url: targetUrl, pending: true, expireAt: Date.now() + PENDING_GRANT_MS };
  await setGrants(grants);

  try {
    // 先删同 id 再加，避免标签页上已有未过期放行规则时触发 Chrome DNR 重复 ID 报错
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ALLOW_RULE_BASE + tabId],
      addRules: [allowRule(tabId, regexFilter)],
    });
  } catch (err) {
    console.error('[闸门] 签发通行证失败：', err);
    delete grants[tabId];
    await setGrants(grants);
    return false;
  }

  scheduleRevoke(tabId, grants[tabId].expireAt);
  return true;
}

async function revokeTab(tabId) {
  const timer = revokeTimers.get(tabId);
  if (timer) {
    clearTimeout(timer);
    revokeTimers.delete(tabId);
  }

  const grants = await getGrants();
  if (grants[tabId]) {
    delete grants[tabId];
    await setGrants(grants);
  }

  await chrome.declarativeNetRequest
    .updateSessionRules({ removeRuleIds: [ALLOW_RULE_BASE + tabId] })
    .catch(() => {});

  try {
    await chrome.alarms.clear(REVOKE_PREFIX + tabId);
  } catch { /* 老内核下 alarms API 可能不返回 Promise */ }
}

/** 双重保险：setTimeout 负责精确撤销，alarm 负责 service worker 被回收后的兜底。 */
async function scheduleRevoke(tabId, expireAt) {
  const old = revokeTimers.get(tabId);
  if (old) clearTimeout(old);
  const delay = Math.max(0, expireAt - Date.now());
  revokeTimers.set(tabId, setTimeout(() => {
    revokeTimers.delete(tabId);
    revokeTab(tabId);
  }, delay));
  try {
    await chrome.alarms.create(REVOKE_PREFIX + tabId, { when: expireAt + 1500 });
  } catch { /* 同上 */ }
}

/** 清扫：过期通行证、孤儿放行规则、丢失的重定向规则（自我修复）。 */
async function sweep() {
  const now = Date.now();
  const grants = await getGrants();
  const expired = Object.entries(grants)
    .filter(([, grant]) => !grant || grant.expireAt <= now)
    .map(([tabId]) => tabId);

  const sessionRules = await chrome.declarativeNetRequest.getSessionRules();
  const dynamicRules = await chrome.declarativeNetRequest.getDynamicRules();

  // 写回前重新读一次并二次核验，避免把清扫期间新签发的通行证误删。
  const fresh = expired.length ? await getGrants() : grants;
  const actuallyExpired = [];
  for (const tabId of expired) {
    if (!fresh[tabId] || fresh[tabId].expireAt <= now) {
      delete fresh[tabId];
      actuallyExpired.push(tabId);
    }
  }

  const removeRuleIds = new Set(actuallyExpired.map((tabId) => ALLOW_RULE_BASE + Number(tabId)));
  for (const rule of sessionRules) {
    if (isAllowRuleId(rule.id) && !fresh[rule.id - ALLOW_RULE_BASE]) removeRuleIds.add(rule.id);
  }

  if (actuallyExpired.length) await setGrants(fresh);
  if (removeRuleIds.size) {
    await chrome.declarativeNetRequest
      .updateSessionRules({ removeRuleIds: [...removeRuleIds] })
      .catch(() => {});
  }

  // 自我修复：重定向规则丢了就等于闸门失灵，发现就补回来。
  const config = await cfg();
  const needRedirect = !!siteRegexSource(config.sites);
  const hasRedirect = dynamicRules.some((rule) => rule.id === REDIRECT_RULE_ID);
  if (needRedirect !== hasRedirect) {
    await syncRedirectRule().catch(() => {});
  }

  return fresh;
}

async function redirectToChallenge(tabId, targetUrl) {
  try {
    await chrome.tabs.update(tabId, {
      url: buildChallengeUrl(challengeBase(), targetUrl),
    });
  } catch (err) {
    console.warn('[闸门] 无法跳转到验证页', err);
  }
}

async function lockAll() {
  const grants = await getGrants();
  for (const tabId of Object.keys(grants)) await revokeTab(Number(tabId));
  // 兜底：清掉可能残留的放行规则（session 作用域里只可能是我们自己写的 allow 规则）。
  const sessionRules = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = sessionRules.map((rule) => rule.id);
  if (removeRuleIds.length) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ 定时任务 */

async function ensureAlarms() {
  const config = await cfg();
  try {
    await chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: 1 });
    await chrome.alarms.clear(PATROL_ALARM);
    if (config.patrolMinutes > 0) {
      await chrome.alarms.create(PATROL_ALARM, {
        periodInMinutes: Math.max(0.5, config.patrolMinutes),
      });
    }
  } catch (err) {
    console.warn('[闸门] 定时任务注册失败', err);
  }
}

/** 巡视：把当前窗口里还开着的受管页面强制重载，于是又被 DNR 打回验证页。 */
async function patrol() {
  const config = await cfg();
  if (!config.patrolMinutes) return;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  for (const tab of tabs) {
    if (tab.id == null || !tab.url || !isGatedUrl(tab.url, config.sites)) continue;
    await revokeTab(tab.id);
    try {
      await chrome.tabs.reload(tab.id);
    } catch { /* 标签页可能刚好被关掉 */ }
  }
}

/* ------------------------------------------------------------------ 事件接线 */

chrome.runtime.onInstalled.addListener(async () => {
  // 全新安装/更新后清空一切，避免历史通行证或旧规则残留。
  await chrome.storage.session.remove([GRANT_KEY, LASTPAGE_KEY]);
  cachedConfig = null;
  await rebuildRules().catch((err) => console.error('[闸门] 安装初始化失败', err));
  await ensureAlarms();
});

chrome.runtime.onStartup.addListener(async () => {
  // 重定向规则是 dynamic 的（会被浏览器持久化），放行规则和 session 存储会随浏览器关闭清空。
  // 开机重新对齐一次，保证"重启浏览器 = 必定上锁"。
  cachedConfig = null;
  await chrome.storage.session.remove([GRANT_KEY, LASTPAGE_KEY]).catch(() => {});
  await rebuildRules().catch((err) => console.error('[闸门] 启动初始化失败', err));
  await ensureAlarms();
});

chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes[CONFIG_KEY]) return;
  cachedConfig = null;
  await rebuildRules();
  await ensureAlarms();
});

chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0 || details.tabId < 0) return;
  const config = await cfg();
  const gated = isGatedUrl(details.url, config.sites);

  // 维护"该标签页最后停留的受管页面"：SPA 兜底靠它区分"页面自己整理 URL"和"真的换了页面"。
  const pages = await getLastPages();
  if (gated) {
    pages[details.tabId] = { url: details.url, at: Date.now() };
    await setLastPages(pages);
  } else if (pages[details.tabId]) {
    delete pages[details.tabId];
    await setLastPages(pages);
  }

  const grants = await getGrants();
  const grant = grants[details.tabId];
  if (!grant) return;
  if (!gated) {
    // 放行后跳去了非受管站点（且不是验证页本身），立即撤销待定通行证，防止残留。
    if (!details.url.startsWith(challengeBase())) await revokeTab(details.tabId);
    return;
  }

  // 目标页已提交：把"待定通行证"折算成很短的防抖动窗口（吸收站点自身的连锁重定向），随后上锁。
  grant.pending = false;
  grant.expireAt = Date.now() + Math.max(0, config.jitterMs);
  grants[details.tabId] = grant;
  await setGrants(grants);
  scheduleRevoke(details.tabId, grant.expireAt);
});

// SPA 兜底：站内 pushState/replaceState 不产生 main_frame 请求，DNR 拦不到。
chrome.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId !== 0 || details.tabId < 0) return;
  const config = await cfg();
  if (!config.spaGuard) return;
  if (!isGatedUrl(details.url, config.sites)) return;
  if (await isGranted(details.tabId)) return;

  // 关键去重：B 站这类站点加载完常自己 replaceState 补 spm_id_from / vd_source 之类的参数。
  // 同源同路径的变化只是"同一页面的内部整理"，不是新导航，否则会陷入
  // 验证 → 跳转 → 页面补参数 → 再验证 的死循环。
  const pages = await getLastPages();
  const last = pages[details.tabId];
  if (last && sameOriginPath(last.url, details.url)) return;

  await redirectToChallenge(details.tabId, details.url);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await revokeTab(tabId);
  const pages = await getLastPages();
  if (pages[tabId]) {
    delete pages[tabId];
    await setLastPages(pages);
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SWEEP_ALARM) sweep();
  else if (alarm.name === PATROL_ALARM) patrol();
  else if (alarm.name.startsWith(REVOKE_PREFIX)) revokeTab(Number(alarm.name.slice(REVOKE_PREFIX.length)));
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case 'PASS': {
          const tabId = sender.tab?.id;
          if (typeof tabId !== 'number') {
            sendResponse({ ok: false, error: '无法确定来源标签页' });
            return;
          }
          const config = await cfg();
          const target = targetFromHash(message.hash) || message.target || '';
          if (!isGatedUrl(target, config.sites)) {
            sendResponse({ ok: false, error: '目标地址不在闸门名单内' });
            return;
          }
          const site = matchSite(target, config.sites);
          // 防止旧标签页在站点已被封锁后通过普通验证码绕过封锁
          if (site && config.rateEnabled) {
            const all = await getRateState();
            const currentLockUntil = Number(all[site]?.lockUntil) || 0;
            if (currentLockUntil > Date.now()) {
              sendResponse({ ok: false, error: '该站点当前正处于封锁中，请刷新页面查看倒计时或输入长验证码解封' });
              return;
            }
          }
          if (!(await grantOnce(tabId, target))) {
            sendResponse({ ok: false, error: '签发临时通行证失败，请重试或刷新页面' });
            return;
          }
          // 放行成功才算"访问了网站一次"，记进频率窗口。
          if (site) await recordSiteVisit(site);
          await chrome.tabs.update(tabId, { url: target });
          sendResponse({ ok: true });
          return;
        }
        case 'GATE_STATUS': {
          // 验证页加载时问：这次该给 30 位码，还是该显示封锁页？
          const status = await statusFor(targetFromHash(message.hash) || message.target || '');
          sendResponse(status);
          return;
        }
        case 'REPORT_TIME': {
          // 页面报告"本次出码到通过"的耗时；记样本并重算各模式长度。
          const config = await cfg();
          const ceilings = adaptCeilings(config);
          const previous = await getAdaptState();
          const recorded = recordSample(previous, message.mode, message.ms, message.length);
          const next = calibrate(recorded, ceilings);
          await setAdaptState(next);
          sendResponse({ ok: true, lengths: next.lengths });
          return;
        }
        case 'UNLOCK': {
          const tabId = sender.tab?.id;
          if (typeof tabId !== 'number') {
            sendResponse({ ok: false, error: '无法确定来源标签页' });
            return;
          }
          const unlockTarget = targetFromHash(message.hash) || message.target || '';
          const status = await statusFor(unlockTarget);
          if (!status.ok) {
            sendResponse(status);
            return;
          }
          if (!status.locked) {
            sendResponse({ ok: false, error: '本站当前没有处于封锁状态' });
            return;
          }
          // 长验证码已经由页面校验通过：清空封锁与计数，并直接放行这次导航。
          await clearSiteLock(status.site);
          if (!(await grantOnce(tabId, unlockTarget))) {
            sendResponse({ ok: false, error: '签发临时通行证失败，请重试或刷新页面' });
            return;
          }
          await chrome.tabs.update(tabId, { url: unlockTarget });
          sendResponse({ ok: true, site: status.site });
          return;
        }
        case 'GET_STATE': {
          sendResponse({ ok: true, ...(await buildState()) });
          return;
        }
        case 'LOCK_NOW': {
          await lockAll();
          sendResponse({ ok: true, ...(await buildState()) });
          return;
        }
        case 'CONFIG_CHANGED': {
          cachedConfig = null;
          await rebuildRules();
          await ensureAlarms();
          sendResponse({ ok: true });
          return;
        }
        default:
          sendResponse({ ok: false, error: '未知消息类型' });
      }
    } catch (err) {
      console.error('[闸门] 消息处理失败', err);
      sendResponse({ ok: false, error: String(err && err.message ? err.message : err) });
    }
  })();
  return true; // 保持消息通道以支持异步响应
});

async function buildState() {
  const config = await cfg();
  const grants = await sweep();
  const now = Date.now();
  const rows = [];
  for (const [tabId, grant] of Object.entries(grants)) {
    let tab = null;
    try {
      tab = await chrome.tabs.get(Number(tabId));
    } catch {
      continue; // 标签页已不存在，sweep 下一轮会清掉规则
    }
    rows.push({
      tabId: Number(tabId),
      url: grant.url,
      title: tab.title || '',
      pending: !!grant.pending,
      remainMs: Math.max(0, grant.expireAt - now),
    });
  }

  // 频率封锁状态（只读，不在这里落盘；但已到期的封锁视为已解封，与 statusFor 语义对齐）
  const rate = rateOptions(config);
  const rateState = await getRateState();
  const locks = [];
  const rateNow = Date.now();
  for (const [site, rawState] of Object.entries(rateState)) {
    const state = Number(rawState?.lockUntil) > 0 && Number(rawState.lockUntil) <= rateNow
      ? unlockState()
      : rawState;
    const status = gateStatus(state, rate, rateNow);
    if (!status.locked) continue;
    locks.push({
      site,
      reason: status.reason,
      remainMs: status.remainMs,
      visits: status.visits.length,
    });
  }

  return {
    sites: config.sites,
    spaGuard: config.spaGuard,
    patrolMinutes: config.patrolMinutes,
    jitterMs: config.jitterMs,
    rate,
    locks,
    grants: rows,
  };
}
