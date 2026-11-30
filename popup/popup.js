// 状态面板：显示闸门当前状态、临时通行证与封锁倒计时。
import { formatRemain, hostOf } from '../shared/util.js';
import { formatCountdown } from '../shared/ratelimit.js';

const $ = (id) => document.getElementById(id);

let snapshot = null;
let snapshotAt = 0;
let flashMsg = '';
let flashUntil = 0;

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

function render() {
  if (!snapshot || !snapshot.ok) {
    $('state').textContent = '后台未就绪';
    $('state').className = 'pill';
    $('msg').textContent = snapshot?.error ? '错误：' + snapshot.error : '';
    return;
  }

  const now = Date.now();
  const elapsed = now - snapshotAt;
  const grants = snapshot.grants
    .map((g) => ({ ...g, remainMs: Math.max(0, g.remainMs - elapsed) }))
    .filter((g) => g.remainMs > 0);

  $('sites').textContent = snapshot.sites.length ? snapshot.sites.join('、') : '（未配置）';

  const pill = $('state');
  if (grants.length) {
    pill.textContent = '放行中';
    pill.className = 'pill open';
  } else {
    pill.textContent = '已上锁';
    pill.className = 'pill locked';
  }

  const list = $('grants');
  list.textContent = '';
  if (!grants.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '暂无（全部处于上锁状态）';
    list.appendChild(li);
  } else {
    for (const grant of grants) {
      const li = document.createElement('li');
      const host = document.createElement('div');
      host.className = 'host';
      host.textContent = hostOf(grant.url) || '未知地址';
      const remain = document.createElement('div');
      remain.className = 'remain';
      remain.textContent = (grant.pending ? '等待页面加载… ' : '剩余 ') + formatRemain(grant.remainMs);
      li.append(host, remain);
      list.appendChild(li);
    }
  }

  if (flashMsg && now < flashUntil) {
    $('msg').textContent = flashMsg;
  } else {
    flashMsg = '';
    const hints = [];
    if (!snapshot.spaGuard) hints.push('站内切页重验已关闭');
    if (snapshot.patrolMinutes > 0) hints.push(`定时重锁：每 ${snapshot.patrolMinutes} 分钟`);
    $('msg').textContent = hints.join('；');
  }

  renderLocks(elapsed);
}

function renderLocks(elapsed) {
  const locks = (snapshot.locks || []).map((lock) => ({
    ...lock,
    remainMs: lock.reason === 'locked' ? Math.max(0, lock.remainMs - elapsed) : lock.remainMs,
  }));

  const section = $('locksSection');
  section.hidden = locks.length === 0;
  const list = $('locks');
  list.textContent = '';

  for (const lock of locks) {
    const li = document.createElement('li');
    const site = document.createElement('div');
    site.className = 'host';
    site.textContent = lock.site;
    const info = document.createElement('div');
    info.className = 'remain';
    info.textContent = lock.reason === 'locked'
      ? `已封锁 · 剩余 ${formatCountdown(lock.remainMs)}`
      : `已达 ${lock.visits}/${snapshot.rate.maxVisits} 次上限，下次访问将进入封锁`;
    li.append(site, info);
    list.appendChild(li);
  }
}

async function load() {
  snapshot = await send({ type: 'GET_STATE' });
  snapshotAt = Date.now();
  render();
}

$('lock').addEventListener('click', async () => {
  const res = await send({ type: 'LOCK_NOW' });
  if (res && res.ok) {
    snapshot = res;
    snapshotAt = Date.now();
    flashMsg = '已立即上锁。';
    flashUntil = Date.now() + 3000;
    render();
  } else {
    flashMsg = '上锁失败：' + (res?.error || '未知错误');
    flashUntil = Date.now() + 4000;
    render();
  }
});

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

load();
setInterval(render, 500);
setInterval(load, 2000);
