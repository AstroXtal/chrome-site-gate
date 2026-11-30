// 配置页逻辑：读写共享配置，并在保存时按需申请新域名的访问权限。
import { loadConfig, saveConfig, normalizeConfig, DEFAULT_CONFIG } from '../shared/config.js';
import {
  CHARSETS, charsetPools, CLASS_ORDER, CLASS_OF, AMBIGUOUS_CHARS,
  generateCode, generateJapaneseCode, itemSounds, isShifted, CONFUSABLE_CHARS,
  rollInputMode, INPUT_MODES, MODE_LABEL, KANA_CONFUSABLE,
} from '../shared/codegen.js';
import { joinSounds } from '../shared/romaji.js';
import { renderCodeItems } from '../shared/diffview.js';
import { escapeHtml, normalizeSite, isValidSite } from '../shared/util.js';

const $ = (id) => document.getElementById(id);
const els = {
  form: $('form'),
  sites: $('sites'),
  codeLength: $('codeLength'),
  requireAllClasses: $('requireAllClasses'),
  excludeAmbiguous: $('excludeAmbiguous'),
  allowPaste: $('allowPaste'),
  shiftChaos: $('shiftChaos'),
  confusableBoost: $('confusableBoost'),
  modeKanaShare: $('modeKanaShare'),
  modeReverseShare: $('modeReverseShare'),
  modeNormalShare: $('modeNormalShare'),
  kanaLength: $('kanaLength'),
  kanjiShare: $('kanjiShare'),
  sampleTitle: $('sampleTitle'),
  sampleMode: $('sampleMode'),
  spaGuard: $('spaGuard'),
  jitterMs: $('jitterMs'),
  patrolMinutes: $('patrolMinutes'),
  rateEnabled: $('rateEnabled'),
  rateWindowMinutes: $('rateWindowMinutes'),
  rateMaxVisits: $('rateMaxVisits'),
  rateLockMinutes: $('rateLockMinutes'),
  lockCodeLength: $('lockCodeLength'),
  charset: $('charset'),
  sample: $('sample'),
  sampleStat: $('sampleStat'),
  resample: $('resample'),
  status: $('status'),
  reset: $('reset'),
};

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = 'status' + (kind ? ' ' + kind : '');
}

function parseSitesInput(text) {
  const rawTokens = String(text || '').split(/[\s,;]+/).map(normalizeSite).filter(Boolean);
  const valid = [...new Set(rawTokens.filter(isValidSite))];
  const invalid = [...new Set(rawTokens.filter((s) => !isValidSite(s)))];
  return { valid, invalid };
}

function readForm() {
  const { valid, invalid } = parseSitesInput(els.sites.value);
  return {
    sites: valid,
    invalidSites: invalid,
    codeLength: Number(els.codeLength.value),
    requireAllClasses: els.requireAllClasses.checked,
    excludeAmbiguous: els.excludeAmbiguous.checked,
    allowPaste: els.allowPaste.checked,
    shiftChaos: Number(els.shiftChaos.value),
    confusableBoost: Number(els.confusableBoost.value),
    modeKanaShare: Number(els.modeKanaShare.value),
    modeReverseShare: Number(els.modeReverseShare.value),
    kanaLength: Number(els.kanaLength.value),
    kanjiShare: Number(els.kanjiShare.value),
    spaGuard: els.spaGuard.checked,
    jitterMs: Number(els.jitterMs.value),
    patrolMinutes: Number(els.patrolMinutes.value),
    rateEnabled: els.rateEnabled.checked,
    rateWindowMinutes: Number(els.rateWindowMinutes.value),
    rateMaxVisits: Number(els.rateMaxVisits.value),
    rateLockMinutes: Number(els.rateLockMinutes.value),
    lockCodeLength: Number(els.lockCodeLength.value),
  };
}

function fillForm(config) {
  els.sites.value = config.sites.join('\n');
  els.codeLength.value = config.codeLength;
  els.requireAllClasses.checked = config.requireAllClasses;
  els.excludeAmbiguous.checked = config.excludeAmbiguous;
  els.allowPaste.checked = config.allowPaste;
  els.shiftChaos.value = config.shiftChaos;
  els.confusableBoost.value = config.confusableBoost;
  els.modeKanaShare.value = config.modeKanaShare;
  els.modeReverseShare.value = config.modeReverseShare;
  els.kanaLength.value = config.kanaLength;
  els.kanjiShare.value = config.kanjiShare;
  updateShares();
  els.spaGuard.checked = config.spaGuard;
  els.jitterMs.value = config.jitterMs;
  els.patrolMinutes.value = config.patrolMinutes;
  els.rateEnabled.checked = config.rateEnabled;
  els.rateWindowMinutes.value = config.rateWindowMinutes;
  els.rateMaxVisits.value = config.rateMaxVisits;
  els.rateLockMinutes.value = config.rateLockMinutes;
  els.lockCodeLength.value = config.lockCodeLength;
  renderPreview();
  renderSample();
}

/** 渲染字符集预览：仅在勾选「排除易混字符」时用删除线标出被剔除的字符。 */
function renderPreview() {
  const excludeAmbiguous = els.excludeAmbiguous.checked;
  const pools = charsetPools({ excludeAmbiguous });
  const rows = CLASS_ORDER.map((key) => {
    const chars = [...CHARSETS[key]]
      .map((c) => {
        const escaped = escapeHtml(c);
        return excludeAmbiguous && AMBIGUOUS_CHARS.includes(c) ? `<s>${escaped}</s>` : escaped;
      })
      .join(' ');
    return `<div>${escapeHtml(CLASS_OF[key])}（${pools[key].length}）：${chars}</div>`;
  });
  els.charset.innerHTML = rows.join('');
}

function renderSample() {
  const values = normalizeConfig(readForm());
  const rolled = rollInputMode({ kana: values.modeKanaShare, reverse: values.modeReverseShare });
  const isKana = rolled === INPUT_MODES.kana;

  if (isKana) {
    const items = generateJapaneseCode(values.kanaLength, {
      confusableBoost: values.confusableBoost,
      kanjiShare: values.kanjiShare,
    });
    renderCodeItems(els.sample, items);
    els.sample.classList.add('kana');
    els.sampleTitle.textContent = `当前设置示例（${items.length} 个条目）`;
    els.sampleMode.textContent = `本次示例：${MODE_LABEL[rolled]}（输入罗马音即可，无需日文输入法）`;

    const kanji = items.filter((item) => item.kanji).length;
    const kanaItems = items.filter((item) => !item.kanji).map((item) => item.glyph);
    const hira = kanaItems.filter((ch) => !/[\u30A1-\u30F6]/.test(ch)).length;
    const kata = kanaItems.length - hira;
    const confusable = kanaItems.filter((ch) => KANA_CONFUSABLE.includes(ch)).length;
    const sounds = itemSounds(items);
    els.sampleStat.textContent =
      `${items.length} 个字形 · 汉字 ${kanji} 个 · 假名 平${hira}/片${kata} · 易混假名 ${confusable} 个 · ` +
      `共 ${sounds.length} 个音（约 ${joinSounds(sounds).length} 个罗马音字母）`;
    return;
  }

  const code = generateCode(values.codeLength, {
    requireAllClasses: values.requireAllClasses,
    excludeAmbiguous: values.excludeAmbiguous,
    confusableBoost: values.confusableBoost,
    shiftChaos: values.shiftChaos,
  });
  els.sample.textContent = code;
  els.sample.classList.remove('kana');
  els.sampleTitle.textContent = `当前设置示例（${code.length} 位）`;
  els.sampleMode.textContent = rolled === INPUT_MODES.normal
    ? `本次示例：${MODE_LABEL[rolled]}`
    : `本次示例：${MODE_LABEL[rolled]}（正序显示，从右往左输入）`;

  const chars = [...code];
  let shifted = 0;
  let toggles = 0;
  let confusable = 0;
  chars.forEach((ch, i) => {
    if (isShifted(ch)) shifted += 1;
    if (CONFUSABLE_CHARS.includes(ch)) confusable += 1;
    if (i > 0 && isShifted(ch) !== isShifted(chars[i - 1])) toggles += 1;
  });
  els.sampleStat.textContent =
    `${chars.length} 位 · 需按 Shift ${shifted} 个 · 相邻 Shift 切换 ${toggles} 次 · 易混字符 ${confusable} 个`;
}

function updateShares() {
  const kana = Math.max(0, Number(els.modeKanaShare.value) || 0);
  const reverse = Math.max(0, Number(els.modeReverseShare.value) || 0);
  els.modeNormalShare.textContent = String(Math.max(0, 100 - kana - reverse));
}

async function missingPermissions(sites) {
  const missing = [];
  for (const site of sites) {
    const origin = `*://*.${site}/*`;
    try {
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (!has) missing.push(site);
    } catch {
      missing.push(site);
    }
  }
  return missing;
}

async function onSubmit(event) {
  event.preventDefault();
  // 先同步读取表单再申请权限，确保 permissions.request 在用户手势上下文中调用。
  const values = readForm();
  const targetSites = values.sites.length ? values.sites : DEFAULT_CONFIG.sites;
  const origins = [...new Set(targetSites.map((s) => `*://*.${s}/*`))];

  let requestOk = true;
  if (origins.length) {
    try {
      requestOk = await chrome.permissions.request({ origins });
    } catch (err) {
      requestOk = false;
      console.warn('[闸门] 权限申请失败', err);
    }
  }

  const denied = requestOk ? [] : await missingPermissions(targetSites);

  const saved = await saveConfig(values);
  fillForm(saved);
  await chrome.runtime.sendMessage({ type: 'CONFIG_CHANGED' }).catch(() => {});

  const notices = [];
  if (values.invalidSites.length) {
    notices.push(`已忽略无效域名：${values.invalidSites.join('、')}`);
  }
  if (denied.length) {
    notices.push(`以下域名未获得站点权限，暂时无法拦截：${denied.join('、')}`);
  }

  if (notices.length) {
    setStatus('配置已保存，但请注意：' + notices.join('；'), 'err');
  } else {
    setStatus('已保存并立即生效。', 'ok');
  }
}

async function init() {
  const config = await loadConfig();
  fillForm(config);

  els.form.addEventListener('submit', onSubmit);
  els.excludeAmbiguous.addEventListener('change', renderPreview);
  els.resample.addEventListener('click', renderSample);
  for (const el of [
    els.excludeAmbiguous,
    els.requireAllClasses,
    els.codeLength,
    els.shiftChaos,
    els.confusableBoost,
    els.kanaLength,
    els.kanjiShare,
  ]) {
    el.addEventListener('change', renderSample);
  }
  for (const el of [els.modeKanaShare, els.modeReverseShare]) {
    el.addEventListener('change', () => {
      updateShares();
      renderSample();
    });
    el.addEventListener('input', updateShares);
  }
  els.reset.addEventListener('click', () => {
    fillForm({ ...DEFAULT_CONFIG });
    setStatus('已恢复为默认值，点击「保存」后生效。', '');
  });
}

init().catch((err) => setStatus('初始化失败：' + err.message, 'err'));
