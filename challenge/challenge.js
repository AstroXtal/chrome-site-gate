// 验证页逻辑：普通验证（单次放行）与频率超限封锁态共用同一套控件。
import { loadConfig, codeOptions, modeWeights } from '../shared/config.js';
import {
  generateCode, generateJapaneseCode, itemSounds, codesMatch, diffCode, normalizeInput,
  rollInputMode, expectedInputFor, INPUT_MODES,
} from '../shared/codegen.js';
import {
  joinSounds, romajiDiffSounds, romajiMatchesSounds, typedSoundCount,
} from '../shared/romaji.js';
import { renderDiffView, renderCodeItems } from '../shared/diffview.js';
import { formatCountdown } from '../shared/ratelimit.js';
import { hostOf, targetFromHash } from '../shared/util.js';

const $ = (id) => document.getElementById(id);

const els = {
  card: $('card'),
  badge: $('badge'),
  title: $('title'),
  target: $('target'),
  lockBanner: $('lockBanner'),
  lockCountdown: $('lockCountdown'),
  lockSub: $('lockSub'),
  code: $('code'),
  codeHint: $('codeHint'),
  codeState: $('codeState'),
  modeHint: $('modeHint'),
  lenLabel: $('lenLabel'),
  form: $('form'),
  input: $('input'),
  counter: $('counter'),
  submit: $('submit'),
  msg: $('msg'),
  build: $('build'),
  diffPanel: $('diffPanel'),
  diffSummary: $('diffSummary'),
  diffTyped: $('diffTyped'),
  diffExpected: $('diffExpected'),
  diffClose: $('diffClose'),
};

let config = null;
let target = '';
let mode = 'normal'; // 'normal' | 'locked'
let status = null;

let code = '';
let codeItems = null;
let expected = '';
let expectedSounds = [];
let inputMode = INPUT_MODES.normal;
let adaptiveLengths = {};
let shownAt = 0;
let composing = false;
let locked = false;
let failCount = 0;
let cooldownTimer = null;
let cooldownTick = null;
let lockTimer = null;
let lockTick = null;
let lockUntil = 0;

const codeLength = () => (mode === 'locked' ? config.lockCodeLength : config.codeLength);

/* --------------------------------------------------------------- 界面小工具 */

function showMsg(text, kind = '') {
  els.msg.textContent = text;
  els.msg.className = 'msg' + (kind ? ' ' + kind : '');
}

function updateCounter() {
  if (inputMode === INPUT_MODES.kana) {
    const n = typedSoundCount(els.input.value);
    const total = expectedSounds.length;
    els.counter.textContent = `已输入 ${n} / ${total} 个音`;
    els.counter.style.color = n === total && total > 0 ? 'var(--ok)' : '';
    return;
  }
  const n = normalizeInput(els.input.value).length;
  els.counter.textContent = `已输入 ${n} / ${expected.length}`;
  els.counter.style.color = n === expected.length && n > 0 ? 'var(--ok)' : '';
}

function isCorrect(typed) {
  if (!expected && !expectedSounds.length) return false;
  return inputMode === INPUT_MODES.kana
    ? romajiMatchesSounds(typed, expectedSounds)
    : codesMatch(typed, expected);
}

function computeDiff(typed, deadCode, deadExpected, deadMode, deadSounds) {
  return deadMode === INPUT_MODES.kana
    ? romajiDiffSounds(typed, deadSounds || [])
    : diffCode(typed, deadExpected);
}

function activeLengths() {
  return {
    reverse: Math.max(8, Math.min(config.codeLength, adaptiveLengths.reverse || config.codeLength)),
    kana: Math.max(8, Math.min(config.kanaLength, adaptiveLengths.kana || config.kanaLength)),
  };
}

function rollChallenge() {
  codeItems = null;
  expectedSounds = [];

  if (mode === 'locked') {
    inputMode = INPUT_MODES.normal;
    code = generateCode(codeLength(), codeOptions(config));
  } else {
    const lens = activeLengths();
    inputMode = rollInputMode(modeWeights(config));
    if (inputMode === INPUT_MODES.kana) {
      codeItems = generateJapaneseCode(lens.kana, {
        confusableBoost: config.confusableBoost,
        kanjiShare: config.kanjiShare,
      });
      code = codeItems.map((item) => item.glyph).join('');
      expectedSounds = itemSounds(codeItems);
      expected = joinSounds(expectedSounds);
      return code;
    }
    const length = inputMode === INPUT_MODES.reverse ? lens.reverse : codeLength();
    code = generateCode(length, codeOptions(config));
  }
  expected = expectedInputFor(code, inputMode);
  return code;
}

function showCode(value, { dead = false, kana = inputMode === INPUT_MODES.kana } = {}) {
  if (Array.isArray(value)) {
    renderCodeItems(els.code, value);
    const kanji = value.filter((item) => item.kanji).length;
    els.lenLabel.textContent = kanji > 0
      ? `${value.length} 个（含 ${kanji} 个汉字）`
      : `${value.length} 个假名`;
  } else {
    if (kana) console.error('[闸门] 日语模式收到了字符串，汉字与注音会丢失：', value);
    els.code.textContent = value;
    els.lenLabel.textContent = kana ? value.length + ' 个假名' : value.length + ' 位';
  }
  els.codeHint.textContent = kana
    ? '平/片假名混排 · 输入罗马音即可'
    : config.requireAllClasses
      ? '区分大小写 · 含字母、数字与符号'
      : '区分大小写 · 字母、数字与符号';
  els.code.classList.toggle('dead', dead);
  const glyphCount = Array.isArray(value) ? value.length : String(value).length;
  els.code.classList.toggle('long', !kana && glyphCount > config.codeLength);
  els.code.classList.toggle('kana', kana);
}

function renderModeHint({ hidden = false } = {}) {
  const hintFor = (m) => {
    if (m === INPUT_MODES.reverse) return '逆序模式：请从右往左逐字输入上方验证码。';
    if (m !== INPUT_MODES.kana) return '';
    const hasKanji = codeItems ? codeItems.some((item) => item.kanji) : false;
    return `假名模式（无需日文输入法）：按读音输入小写罗马音（约 ${expected.length} 个字母）` +
      `${hasKanji ? '，汉字上方小字即假名读音' : ''}。` +
      'し→shi/si、ち→chi/ti、つ→tsu/tu、ふ→fu/hu；ん 写 n 或 nn（接元音/y 时写 nn 或加空格，如 んい→nni），也可直接打假名。';
  };
  const text = hidden || mode === 'locked' ? '' : hintFor(inputMode);
  els.modeHint.hidden = !text;
  els.modeHint.textContent = text;
  els.modeHint.className = 'mode-hint ' + inputMode;
  els.input.lang = inputMode === INPUT_MODES.kana ? 'ja' : 'zh-CN';
}

function focusInput() {
  try {
    els.input.focus({ preventScroll: true });
  } catch {
    els.input.focus();
  }
}

function placeholderFor() {
  if (inputMode === INPUT_MODES.kana) {
    return `按上方 ${codeItems ? codeItems.length : 0} 个字形的读音输入小写罗马音`;
  }
  if (inputMode === INPUT_MODES.reverse) {
    return `从右往左逐字输入 ${String(expected).length} 位验证码`;
  }
  return `请对照上方逐字输入 ${String(expected).length} 位验证码`;
}

function startFresh() {
  rollChallenge();
  showCode(codeItems || code);
  renderModeHint();
  els.codeState.textContent = '';
  els.input.value = '';
  els.input.disabled = false;
  els.submit.disabled = false;
  els.input.placeholder = placeholderFor();
  locked = false;
  shownAt = Date.now();
  updateCounter();
  focusInput();
}

async function sendStatus() {
  try {
    return await chrome.runtime.sendMessage({ type: 'GATE_STATUS', hash: location.hash, target });
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
}

/* --------------------------------------------------------- 失败后的逐位比对 */

function renderDiff(typed, deadCode, deadExpected, deadMode = inputMode, deadSounds = []) {
  const diff = computeDiff(typed, deadCode, deadExpected, deadMode, deadSounds);
  const isKana = deadMode === INPUT_MODES.kana;
  const isLong = !isKana && String(deadExpected).length > config.codeLength;
  els.diffTyped.classList.toggle('long', isLong);
  els.diffExpected.classList.toggle('long', isLong);
  els.diffTyped.classList.toggle('kana', isKana);
  els.diffExpected.classList.toggle('kana', isKana);

  renderDiffView(
    {
      typed: els.diffTyped,
      expected: els.diffExpected,
      summary: els.diffSummary,
      panel: els.diffPanel,
    },
    diff,
    { unit: isKana ? '个音' : '位' },
  );
  return diff;
}

function applyCooldown() {
  failCount += 1;
  const wait = Math.min(5000, 600 + failCount * 800);
  const typed = els.input.value;
  const deadCode = code;
  const deadItems = codeItems;
  const deadExpected = expected;
  const deadSounds = expectedSounds;
  const deadMode = inputMode;

  // 安全前提：渲染比对前先作废当前有效码，确保暴露的永远是已失效的旧码。
  code = '';
  codeItems = null;
  expected = '';
  expectedSounds = [];
  locked = true;

  showCode(deadItems || deadCode, { dead: true, kana: deadMode === INPUT_MODES.kana });
  renderModeHint({ hidden: true });
  const diff = renderDiff(typed, deadCode, deadExpected, deadMode, deadSounds);

  els.input.value = '';
  els.input.disabled = true;
  els.submit.disabled = true;
  els.counter.textContent = '冷却中，即将更换新验证码…';
  els.counter.style.color = '';

  els.card.classList.add('shake');
  setTimeout(() => els.card.classList.remove('shake'), 400);

  const unit = deadMode === INPUT_MODES.kana ? '个音' : '位';
  const bits = [`共 ${diff.wrongCount} 处不同`];
  if (!diff.lengthMatches) bits.unshift(`数量不对（${diff.inputLength} / ${diff.codeLength} ${unit}）`);
  if (diff.wrongCount > 0 && diff.wrongCount <= 12) bits.push('第 ' + diff.wrongPositions.join('、') + ' ' + unit);
  if (deadMode === INPUT_MODES.kana && diff.pending) {
    bits.push(`「${diff.pending.slice(0, 12)}」无法识别，后续未计入`);
  }
  showMsg(`输入有误（第 ${failCount} 次）· ${bits.join(' · ')}`, 'err');

  if (deadMode === INPUT_MODES.reverse && normalizeInput(typed) === deadCode) {
    showMsg('你按正序输入了，本次为逆序模式，请从右往左输入。', 'err');
  }

  startCooldown(wait);
}

function startCooldown(wait) {
  const until = Date.now() + wait;
  if (cooldownTimer) clearInterval(cooldownTimer);

  const tick = () => {
    const left = until - Date.now();
    if (left > 0) {
      els.codeState.textContent = `已作废 · ${(left / 1000).toFixed(1)} 秒后换新`;
      return;
    }
    clearInterval(cooldownTimer);
    cooldownTimer = null;
    cooldownTick = null;
    startFresh();
    showMsg('已更换新验证码，请重新输入。', 'warn');
  };

  tick();
  cooldownTick = tick;
  cooldownTimer = setInterval(tick, 100);
}

/* ------------------------------------------------------- 封锁倒计时（锁定态） */

function stopLockCountdown() {
  if (lockTimer) clearInterval(lockTimer);
  lockTimer = null;
  lockTick = null;
}

function startLockCountdown() {
  stopLockCountdown();

  const tick = async () => {
    const left = lockUntil - Date.now();
    if (left > 0) {
      els.lockCountdown.textContent = formatCountdown(left);
      return;
    }
    stopLockCountdown();
    const st = await sendStatus();
    if (st && st.ok && !st.locked) {
      showMsg('封锁已结束，已恢复普通验证码。', 'ok');
      await enterMode('normal');
    } else if (st && st.ok && st.locked) {
      lockUntil = Date.now() + st.remainMs;
      startLockCountdown();
    } else {
      els.lockCountdown.textContent = '00:00';
      showMsg('无法确认封锁状态，请刷新页面重试。', 'err');
    }
  };

  lockTick = tick;
  lockTimer = setInterval(tick, 500);
  tick();
}

/* ------------------------------------------------------------- 模式切换 */

async function enterMode(name) {
  mode = name;
  const isLocked = name === 'locked';

  els.lockBanner.hidden = !isLocked;
  els.badge.textContent = isLocked ? '访问超限已封锁' : '闸门已上锁';
  els.title.textContent = isLocked ? '本站已封锁，先解封再进入' : '进入前请手敲验证码';
  els.submit.textContent = isLocked
    ? `输入 ${config.lockCodeLength} 位长验证码，立即解封并进入`
    : '验证并进入';
  els.input.rows = isLocked ? 4 : 2;
  els.card.classList.toggle('locked-mode', isLocked);
  els.diffPanel.hidden = true;
  failCount = 0;

  if (isLocked) {
    els.lockCountdown.textContent = formatCountdown(lockUntil - Date.now());
    if (status && status.ok) {
      els.lockSub.textContent =
        `${status.rate.windowMinutes} 分钟内已访问 ${status.visits} / ${status.rate.maxVisits} 次 · ` +
        `等待倒计时结束自动解封，或输对 ${config.lockCodeLength} 位长验证码立即解封`;
    }
    startLockCountdown();
  } else {
    stopLockCountdown();
  }

  startFresh();
}

/* --------------------------------------------------- 反粘贴 / 反复制 / 反右键 */

function installInputGuards() {
  const soft = config.allowPaste;
  const block = (kind) => (event) => {
    if (soft) return;
    event.preventDefault();
    showMsg(kind + '已禁用，请对照屏幕手动输入。', 'warn');
  };

  els.input.addEventListener('paste', block('粘贴'));
  els.input.addEventListener('drop', block('拖放'));
  els.input.addEventListener('dragstart', block('拖拽'));

  els.input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (event.isComposing || event.keyCode === 229 || composing) return;
    event.preventDefault();
    submit();
  });

  els.input.addEventListener('compositionstart', () => {
    composing = true;
  });
  els.input.addEventListener('compositionend', () => {
    composing = false;
    updateCounter();
  });

  if (!soft) {
    els.input.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('contextmenu', (e) => e.preventDefault());

    for (const type of ['selectstart', 'dragstart', 'contextmenu']) {
      els.code.addEventListener(type, (e) => e.preventDefault());
    }
    for (const type of ['copy', 'cut']) {
      els.code.addEventListener(type, block('复制'));
      document.addEventListener(type, (e) => e.preventDefault());
    }

    document.addEventListener('keydown', (e) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && ['v', 'c', 'x', 'insert'].includes(k)) {
        e.preventDefault();
        showMsg('已禁用复制与粘贴，请手动输入。', 'warn');
      }
      if (e.shiftKey && k === 'insert') {
        e.preventDefault();
        showMsg('已禁用粘贴，请手动输入。', 'warn');
      }
    });
  }
}

/* ------------------------------------------------------------------- 提交 */

async function reportTiming() {
  const ms = shownAt ? Date.now() - shownAt : 0;
  const length = inputMode === INPUT_MODES.kana ? (codeItems ? codeItems.length : 0) : code.length;
  if (!ms || ms < 500 || !length) return;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'REPORT_TIME',
      mode: inputMode,
      ms,
      length,
    });
    if (res && res.ok && res.lengths) adaptiveLengths = res.lengths;
  } catch {
    /* 计时上报失败不影响放行 */
  }
}

async function submit() {
  if (locked) return;
  if (!target) {
    showMsg('未识别到目标地址，请在地址栏重新输入网址访问。', 'err');
    return;
  }
  if (!isCorrect(els.input.value)) {
    applyCooldown();
    return;
  }

  const wasLocked = mode === 'locked';
  locked = true;
  els.input.disabled = true;
  els.submit.disabled = true;
  showMsg(wasLocked ? '验证通过，正在解封并进入…' : '验证通过，正在跳转…', 'ok');

  if (!wasLocked) await reportTiming();

  try {
    const res = await chrome.runtime.sendMessage({
      type: wasLocked ? 'UNLOCK' : 'PASS',
      hash: location.hash,
      target,
    });
    if (!res || !res.ok) throw new Error((res && res.error) || '扩展后台暂未响应');
  } catch (err) {
    els.diffPanel.hidden = true;
    startFresh();
    showMsg('放行失败：' + (err && err.message ? err.message : err), 'err');
  }
}

/* ------------------------------------------------------------------- 初始化 */

async function init() {
  config = await loadConfig();
  target = targetFromHash(location.hash);
  els.target.textContent = target ? hostOf(target) : '未识别到目标地址';

  installInputGuards();
  els.input.addEventListener('input', () => {
    if (!composing) updateCounter();
  });
  els.form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  els.diffClose.addEventListener('click', () => {
    els.diffPanel.hidden = true;
    focusInput();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (cooldownTick) cooldownTick();
    if (lockTick) lockTick();
  });

  const pageVersion = chrome.runtime.getManifest().version;
  els.build.textContent = 'Site Gate v' + pageVersion;

  if (!target) {
    await enterMode('normal');
    showMsg('请从地址栏直接访问受管网站以触发验证。', 'err');
    return;
  }

  status = await sendStatus();
  if (status && status.ok && status.lengths) adaptiveLengths = status.lengths;

  if (status && status.ok && status.version && status.version !== pageVersion) {
    await enterMode('normal');
    showMsg('扩展刚刚更新，请在 chrome://extensions 中刷新本扩展后再试。', 'err');
    return;
  }
  if (!status || !status.ok) {
    await enterMode('normal');
    showMsg(`无法读取闸门状态：${(status && status.error) || '后台未响应'}，请刷新本页重试。`, 'err');
    return;
  }

  if (status.locked) {
    lockUntil = Date.now() + status.remainMs;
    await enterMode('locked');
    showMsg(
      status.reason === 'quota'
        ? `${status.rate.windowMinutes} 分钟内访问已满 ${status.rate.maxVisits} 次，已自动封锁。`
        : '该站点正处于封锁中。',
      'err',
    );
  } else {
    await enterMode('normal');
    if (config.allowPaste) {
      showMsg('提示：当前允许粘贴，建议在设置中关闭以保持专注效果。', 'warn');
    } else if (status.rate.enabled) {
      showMsg(
        `${status.rate.windowMinutes} 分钟内已访问 ${status.visits} / ${status.rate.maxVisits} 次`,
        '',
      );
    }
  }
}

init().catch((err) => {
  console.error(err);
  showMsg('页面初始化失败：' + (err && err.message ? err.message : err), 'err');
});
