// 最小可用的 chrome API 假实现，用来在 Node 里跑 background/sw.js 的真实逻辑。
//
// 为什么值得写：service worker 是"只能在浏览器里手工点"的那部分代码，
// 而它恰好承载了最容易出错的状态机（放行、清扫、频率封锁）。有了这层壳，
// "访问 11 次会不会被封锁""封锁到期会不会又被旧计数立刻锁上"这类问题
// 就能变成自动化断言，而不是让人去点 11 次网页。
//
// 刻意还原了两条真实 Chrome 行为，用来在测试里挡住同类错误：
//   1) dynamic 规则里出现 tabIds/excludedTabIds 会被整条拒绝；
//   2) storage 存取做结构化克隆（返回值是副本，不是共享引用）。

// 在 installFakeTimers 生效之前抓住真实定时器：sendMessage 的"无响应"兜底必须用真实时间，
// 否则会在 service worker 的 await 链还没跑完时就误判成无响应。
const realSetTimeout = globalThis.setTimeout;

export function makeStorage() {
  return { local: {}, session: {} };
}

/** 假时钟 + 假定时器：让 15 分钟封锁可以在毫秒内跑完，且不留下挂起的定时器。 */
export function installFakeTimers(startMs) {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  const realClearTimeout = globalThis.clearTimeout;
  const realClearInterval = globalThis.clearInterval;
  const timeouts = new Map();
  const intervals = new Map();
  let seq = 0;
  let now = startMs;

  Date.now = () => now;
  globalThis.setTimeout = (fn, delay = 0) => {
    const id = ++seq;
    timeouts.set(id, { fn, at: now + Math.max(0, delay) });
    return id;
  };
  globalThis.setInterval = (fn, delay = 0) => {
    const id = ++seq;
    intervals.set(id, { fn, delay });
    return id;
  };
  globalThis.clearTimeout = (id) => timeouts.delete(id);
  globalThis.clearInterval = (id) => intervals.delete(id);

  return {
    now: () => now,
    advance(ms) {
      now += ms;
      // 只执行到期的 timeout，不跑 interval（测试里不需要页面倒计时）
      for (const [id, timer] of [...timeouts]) {
        if (timer.at <= now) {
          timeouts.delete(id);
          timer.fn();
        }
      }
    },
    pendingTimeouts: () => timeouts.size,
    restore() {
      Date.now = realNow;
      globalThis.setTimeout = realSetTimeout;
      globalThis.setInterval = realSetInterval;
      globalThis.clearTimeout = realClearTimeout;
      globalThis.clearInterval = realClearInterval;
    },
  };
}

export function createChromeMock({ storage, tabs, manifest = { version: '0.0.0-test' } } = {}) {
  const store = storage || makeStorage();
  const tabStore = tabs instanceof Map ? tabs : new Map();
  const dynamicRules = new Map();
  const sessionRules = new Map();
  const alarms = new Map();
  const listeners = {
    installed: [], startup: [], message: [], alarm: [],
    committed: [], history: [], tabRemoved: [], storageChanged: [],
  };

  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

  const makeArea = (name) => ({
    async get(keys) {
      const src = store[name] || (store[name] = {});
      if (keys === null || keys === undefined) return clone(src);
      if (typeof keys === 'string') return keys in src ? { [keys]: clone(src[keys]) } : {};
      if (Array.isArray(keys)) {
        const out = {};
        for (const key of keys) if (key in src) out[key] = clone(src[key]);
        return out;
      }
      const out = {};
      for (const [key, fallback] of Object.entries(keys)) out[key] = key in src ? clone(src[key]) : fallback;
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [key, value] of Object.entries(items)) {
        const oldValue = store[name][key];
        store[name][key] = clone(value);
        changes[key] = { oldValue: clone(oldValue), newValue: clone(value) };
      }
      for (const fn of listeners.storageChanged) fn(changes, name);
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete store[name][key];
    },
  });

  const assertRuleShape = (rule, scope) => {
    if (!Number.isInteger(rule.id) || rule.id <= 0) throw new Error('规则 id 必须是正整数: ' + rule.id);
    if (scope === 'dynamic' && (rule.condition?.tabIds || rule.condition?.excludedTabIds)) {
      // 真实 Chrome 的报错原文
      throw new Error(
        `Rule with id ${rule.id} specifies a value for "tabIds" or "excludedTabIds" key. ` +
          'These are only supported for session-scoped rules.',
      );
    }
  };

  const applyRules = (target, { removeRuleIds = [], addRules = [] } = {}, scope) => {
    for (const id of removeRuleIds) target.delete(id);
    for (const rule of addRules) {
      assertRuleShape(rule, scope);
      if (target.has(rule.id)) {
        throw new Error(`Rule with id ${rule.id} does not have a unique ID.`);
      }
      target.set(rule.id, clone(rule));
    }
  };

  const declarativeNetRequest = {
    async getDynamicRules() {
      return [...dynamicRules.values()].map(clone);
    },
    async updateDynamicRules(diff) {
      applyRules(dynamicRules, diff, 'dynamic');
    },
    async getSessionRules() {
      return [...sessionRules.values()].map(clone);
    },
    async updateSessionRules(diff) {
      applyRules(sessionRules, diff, 'session');
    },
  };

  const tabsApi = {
    async update(tabId, props) {
      const tab = tabStore.get(tabId) || { id: tabId, url: '' };
      Object.assign(tab, clone(props));
      tabStore.set(tabId, tab);
      return clone(tab);
    },
    async get(tabId) {
      if (!tabStore.has(tabId)) throw new Error('No tab with id: ' + tabId);
      return clone(tabStore.get(tabId));
    },
    async query() {
      return [...tabStore.values()].map(clone);
    },
    async reload(tabId) {
      const tab = tabStore.get(tabId);
      if (tab) tab.reloads = (tab.reloads || 0) + 1;
    },
    onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) },
  };

  const alarmsApi = {
    async create(name) {
      alarms.set(name, true);
    },
    async clear(name) {
      return alarms.delete(name);
    },
    onAlarm: { addListener: (fn) => listeners.alarm.push(fn) },
  };

  const runtime = {
    id: 'testextensionid',
    getURL: (path) => 'chrome-extension://testextensionid/' + String(path).replace(/^\//, ''),
    getManifest: () => clone(manifest),
    onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
    onStartup: { addListener: (fn) => listeners.startup.push(fn) },
    onMessage: { addListener: (fn) => listeners.message.push(fn) },
  };

  const webNavigation = {
    onCommitted: { addListener: (fn) => listeners.committed.push(fn) },
    onHistoryStateUpdated: { addListener: (fn) => listeners.history.push(fn) },
  };

  const chrome = {
    storage: { local: makeArea('local'), session: makeArea('session'), onChanged: { addListener: (fn) => listeners.storageChanged.push(fn) } },
    declarativeNetRequest,
    tabs: tabsApi,
    alarms: alarmsApi,
    runtime,
    webNavigation,
  };

  return {
    chrome,
    storage: store,
    tabs: tabStore,
    dynamicRules,
    sessionRules,
    alarms,
    listeners,
    sendMessage(message, sender = { tab: { id: 1 } }) {
      return new Promise((resolve) => {
        let settled = false;
        const sendResponse = (value) => {
          if (settled) return;
          settled = true;
          resolve(clone(value));
        };
        for (const fn of listeners.message) fn(clone(message), clone(sender), sendResponse);
        // service worker 里所有分支都会 respond；真没响应时给个明确的失败值，避免测试静默挂住。
        // 注意用真实定时器 + 足够宽限：service worker 的 await 链要跨好几个微任务。
        realSetTimeout(() => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, error: 'no-response' });
          }
        }, 250);
      });
    },
    async fireInstalled() {
      for (const fn of listeners.installed) await fn({ reason: 'install' });
    },
    async fireStartup() {
      for (const fn of listeners.startup) await fn();
    },
    async fireCommitted(details) {
      for (const fn of listeners.committed) await fn(details);
    },
    async fireHistory(details) {
      for (const fn of listeners.history) await fn(details);
    },
  };
}

let loadSeq = 0;

/**
 * 加载一份 service worker 模块实例（每次都是全新的模块实例，用来模拟
 * "service worker 被回收后重新启动"甚至"浏览器重启"）。
 * 同一份 storage 传进来即可模拟"重启后本地存储还在"。
 */
export async function loadServiceWorker({ storage, tabs, manifest } = {}) {
  const mock = createChromeMock({ storage, tabs, manifest });
  globalThis.chrome = mock.chrome;
  loadSeq += 1;
  await import('../background/sw.js?instance=' + loadSeq + '-' + Math.random().toString(36).slice(2));
  return mock;
}
