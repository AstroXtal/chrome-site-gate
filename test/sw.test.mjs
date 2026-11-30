// service worker 集成测试：用假的 chrome API 跑真实的 background/sw.js。
// 这里覆盖的是"只能在浏览器里点出来"的那部分行为。
import { makeStorage, installFakeTimers, loadServiceWorker } from './chrome-mock.mjs';
import { checkAsync, eq, ok, report } from './harness.mjs';
import { normalizeConfig, CONFIG_KEY } from '../shared/config.js';

const T = 1_700_000_000_000; // 固定时间基准
const MIN = 60_000;
const TARGET = 'https://www.bilibili.com/video/BV1xx';
const MOBILE = 'https://m.bilibili.com/';

function seedStorage(overrides = {}) {
  const storage = makeStorage();
  storage.local[CONFIG_KEY] = normalizeConfig({
    rateMaxVisits: 2,
    rateWindowMinutes: 30,
    rateLockMinutes: 15,
    ...overrides,
  });
  return storage;
}

const gateStatus = (mock, target = TARGET, tabId = 99) =>
  mock.sendMessage({ type: 'GATE_STATUS', hash: '#' + target, target }, { tab: { id: tabId } });

const pass = (mock, tabId, target = TARGET) =>
  mock.sendMessage({ type: 'PASS', hash: '#' + target, target }, { tab: { id: tabId } });

/* ------------------------------------------------------------------ 场景 1 */

await checkAsync('完整链路：放行 2 次后，第 3 次访问直接进封锁页', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    // 装好之后必须有一条重定向规则，否则闸门本身就是失效的
    eq(mock.dynamicRules.size, 1, '应当只有一条 dynamic 重定向规则');
    ok(mock.dynamicRules.get(1)?.action?.type === 'redirect', 'dynamic 规则应当是 redirect');

    for (let i = 1; i <= 2; i++) {
      const before = await gateStatus(mock, TARGET, i);
      eq([before.ok, before.locked, before.visits], [true, false, i - 1], `第 ${i} 次访问前应当未封锁`);
      const result = await pass(mock, i);
      eq(result.ok, true, `第 ${i} 次放行应当成功`);
    }

    // 放行规则必须落在 session 作用域（dynamic 里放 tabIds 会被 Chrome 拒绝）
    const allowRule = mock.sessionRules.get(10000 + 2);
    ok(allowRule, '应当为标签页 2 签发一条 session 放行规则');
    eq(allowRule.action.type, 'allow');
    eq(allowRule.condition.tabIds, [2], '放行规则必须只作用于该标签页');
    eq(mock.dynamicRules.size, 1, 'dynamic 里不该混入放行规则');

    const third = await gateStatus(mock, TARGET, 3);
    eq([third.ok, third.locked, third.reason], [true, true, 'quota'], '第 3 次访问应当被封锁');
    eq(third.remainMs, 15 * MIN, '封锁时长应为 15 分钟');
    eq(third.visits, 2, '触发封锁时应当回报窗口内的访问次数');

    // 封锁期间再问：reason 变成 locked，倒计时继续走而不是重置
    timers.advance(1 * MIN);
    const during = await gateStatus(mock, TARGET, 4);
    eq([during.locked, during.reason], [true, 'locked']);
    eq(during.remainMs, 14 * MIN, '倒计时应当继续，不能被重新计成 15:00');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 2 */

await checkAsync('封锁到期必须真的恢复（不能因为旧计数立刻再锁一次）', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    for (let i = 1; i <= 2; i++) await pass(mock, i);
    const locked = await gateStatus(mock, TARGET, 3);
    eq([locked.locked, locked.reason], [true, 'quota']);

    // 等满 15 分钟。此时 30 分钟窗口里那 2 次访问还没过期，
    // 如果实现只是"到点解除倒计时"而不清计数，就会立刻又判一次 quota，
    // 用户会看到倒计时归零后又跳回 15:00 —— 这就是活锁。
    timers.advance(15 * MIN + 1000);
    const after = await gateStatus(mock, TARGET, 4);
    eq(
      [after.locked, after.reason],
      [false, 'ok'],
      '封锁到期必须恢复成普通验证码；否则倒计时归零会立刻重新开始',
    );
    eq(after.visits, 0, '解封后访问计数应当清零');

    // 恢复后应当重新给满额度
    eq((await gateStatus(mock, TARGET, 5)).locked, false);
    eq((await pass(mock, 5)).ok, true, '恢复后第一次访问应当放行');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 3 */

await checkAsync('UNLOCK：长验证码解封后立刻放行，且计数清零', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    for (let i = 1; i <= 2; i++) await pass(mock, i);
    eq((await gateStatus(mock, TARGET, 3)).locked, true, '应当已封锁');

    const unlocked = await mock.sendMessage({ type: 'UNLOCK', hash: '#' + TARGET, target: TARGET }, { tab: { id: 7 } });
    eq(unlocked.ok, true, '解封应当成功');
    eq(mock.tabs.get(7)?.url, TARGET, '解封后应当直接把标签页导航到目标地址');

    const after = await gateStatus(mock, TARGET, 8);
    eq([after.ok, after.locked, after.visits], [true, false, 0], '解封后应当立刻可用且计数清零');

    // 未封锁时再发 UNLOCK 应当被拒绝（避免被当成一个"清计数"的后门）
    const again = await mock.sendMessage({ type: 'UNLOCK', hash: '#' + TARGET, target: TARGET }, { tab: { id: 9 } });
    eq([again.ok, again.error], [false, '本站当前没有处于封锁状态']);
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 4 */

await checkAsync('封锁状态跨"浏览器重启"存活（因为存在 storage.local）', async () => {
  const timers = installFakeTimers(T);
  try {
    const storage = seedStorage();
    const first = await loadServiceWorker({ storage });
    await first.fireInstalled();
    for (let i = 1; i <= 2; i++) await pass(first, i);
    eq((await gateStatus(first, TARGET, 3)).locked, true, '应当已封锁');

    // 重启：session 存储清空、新的 service worker 实例，只有 local 留下来
    storage.session = {};
    const second = await loadServiceWorker({ storage });
    await second.fireStartup();

    const after = await gateStatus(second, TARGET, 4);
    eq([after.ok, after.locked, after.reason], [true, true, 'locked'], '重启后封锁必须还在');
    eq(after.remainMs > 0, true, '重启后倒计时应当还有剩余');

    // 放行规则是 session 作用域的，重启后必须已经被清掉
    eq(second.sessionRules.size, 0, '重启后不该残留放行规则');
    eq(second.dynamicRules.size, 1, '重启后重定向规则必须还在');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 5 */

await checkAsync('窗口滑动：31 分钟后旧访问自然出窗，额度恢复', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage({ rateLockMinutes: 1 }) });
    await mock.fireInstalled();

    for (let i = 1; i <= 2; i++) await pass(mock, i);
    eq((await gateStatus(mock, TARGET, 3)).locked, true, '应当已封锁');

    // 封锁 1 分钟 + 再等 31 分钟，旧访问记录全部出窗
    timers.advance(32 * MIN);
    const after = await gateStatus(mock, TARGET, 4);
    eq([after.locked, after.visits], [false, 0], '旧记录出窗后应当完全恢复');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 6 */

await checkAsync('计数按主域合并：www 与 m 共用同一份额度', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    await pass(mock, 1, TARGET);
    await pass(mock, 2, MOBILE);
    const third = await gateStatus(mock, TARGET, 3);
    eq([third.locked, third.visits], [true, 2], '两个子域应当算同一个站点的额度');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 7 */

await checkAsync('关闭频率封锁后，访问多少次都不锁', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage({ rateEnabled: false }) });
    await mock.fireInstalled();

    for (let i = 1; i <= 6; i++) await pass(mock, i);
    const status = await gateStatus(mock, TARGET, 9);
    eq([status.locked, status.visits], [false, 6], '关掉之后只统计不封锁');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 8 */

await checkAsync('非受管站点不会被计数，也不会被解封接口放行', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    const status = await gateStatus(mock, 'https://example.com/', 1);
    eq(status.ok, false, '非受管站点应当拿不到闸门状态');

    const unlock = await mock.sendMessage(
      { type: 'UNLOCK', hash: '#https://example.com/', target: 'https://example.com/' },
      { tab: { id: 2 } },
    );
    eq([unlock.ok, unlock.error], [false, '目标地址不在闸门名单内']);
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 9 */

await checkAsync('REPORT_TIME：耗时被记录、长度被收缩、状态落盘且出现在 GATE_STATUS 里', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    const initial = await gateStatus(mock, TARGET, 1);
    eq(initial.lengths, { reverse: 30, kana: 45 }, '一开始按配置上限');

    for (let i = 0; i < 6; i += 1) {
      await mock.sendMessage({ type: 'REPORT_TIME', mode: 'normal', ms: 18000, length: 30 }, { tab: { id: i } });
      await mock.sendMessage({ type: 'REPORT_TIME', mode: 'reverse', ms: 36000, length: 30 }, { tab: { id: i } });
      await mock.sendMessage({ type: 'REPORT_TIME', mode: 'kana', ms: 90000, length: 45 }, { tab: { id: i } });
    }

    const after = await gateStatus(mock, TARGET, 2);
    ok(after.lengths.reverse < 30, `逆序应当被缩短，实际 ${after.lengths.reverse}`);
    ok(after.lengths.kana < 45, `日语应当被缩短，实际 ${after.lengths.kana}`);
    ok(after.lengths.reverse >= 8 && after.lengths.kana >= 8, '不能低于下限');
    eq(typeof mock.storage.local.adapt, 'object', '自适应状态必须落在 storage.local');

    // 异常耗时（小于 0.5s）不该被记录
    const before = JSON.stringify(mock.storage.local.adapt);
    await mock.sendMessage({ type: 'REPORT_TIME', mode: 'normal', ms: 50, length: 30 }, { tab: { id: 3 } });
    eq(JSON.stringify(mock.storage.local.adapt), before, '过短的样本不应改变状态');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 10 */

await checkAsync('同标签页重复放行不会触发 DNR 重复规则 ID 报错', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage({ rateMaxVisits: 5 }) });
    await mock.fireInstalled();

    eq((await pass(mock, 42)).ok, true, '第一次放行应当成功');
    eq((await pass(mock, 42)).ok, true, '规则尚未撤销前同标签页再次放行应当原子替换而不报错');
    ok(mock.sessionRules.has(10042), '放行规则应当保留');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 11 */

await checkAsync('封锁期间旧标签页发 PASS 不可绕过封锁，且到期后 GET_STATE 不误报封锁', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage() });
    await mock.fireInstalled();

    for (let i = 1; i <= 2; i++) await pass(mock, i);
    eq((await gateStatus(mock, TARGET, 3)).locked, true, '第 3 次访问触发封锁');

    // 封锁中，旧标签页试图直接 PASS 必须被拒绝
    const bypass = await pass(mock, 88);
    eq(bypass.ok, false, '封锁期间不应允许普通 PASS 绕过');

    // 到期后，弹窗调用 GET_STATE 不应误报封锁或已达上限
    timers.advance(15 * MIN + 1000);
    const state = await mock.sendMessage({ type: 'GET_STATE' });
    eq(state.ok, true);
    eq(state.locks, [], '封锁到期后 GET_STATE 不应再把旧计数误报为即将封锁');
  } finally {
    timers.restore();
  }
});

/* ------------------------------------------------------------------ 场景 12 */

await checkAsync('放行后跳往非受管站点时立即撤销待定通行证', async () => {
  const timers = installFakeTimers(T);
  try {
    const mock = await loadServiceWorker({ storage: seedStorage({ rateMaxVisits: 5 }) });
    await mock.fireInstalled();

    eq((await pass(mock, 15)).ok, true);
    ok(mock.sessionRules.has(10015), '放行后应存在 session 规则');

    await mock.fireCommitted({ frameId: 0, tabId: 15, url: 'https://example.com/' });
    eq(mock.sessionRules.has(10015), false, '跳往非受管站点后应立即撤销放行规则');
  } finally {
    timers.restore();
  }
});

report('service worker 集成');
