// 验证码字符集与生成 / 校验。纯函数，可在 Node 中单测。
import { randomInt } from './util.js';
import { KANJI_WORDS, KANA_TO_SOUND, KANA_POOL, kanaToKatakana } from './romaji.js';

/** 四类字符集。symbol 一字不差地采用需求里给的那串符号。 */
export const CHARSETS = {
  lower: 'abcdefghijklmnopqrstuvwxyz',
  upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  digit: '0123456789',
  symbol: '!@#$%^&*_+-=?<>,.;:\'"[]{}',
};

export const CLASS_OF = {
  lower: '小写字母',
  upper: '大写字母',
  digit: '数字',
  symbol: '符号',
};

export const CLASS_ORDER = ['lower', 'upper', 'digit', 'symbol'];

/** 视觉上极易混淆的字符：可选剔除，默认不剔除（需求要求保留全集）。 */
export const AMBIGUOUS_CHARS = '0OoIl1';

/**
 * 需要按住 Shift 才能打出来的符号（大写字母也算，见 isShifted）。
 * 与 UNSHIFTED_SYMBOLS 合起来正好是符号全集，两者不重不漏。
 */
export const SHIFTED_SYMBOLS = '!@#$%^&*_+?<>:"{}';
export const UNSHIFTED_SYMBOLS = "-=,.;'[]";

/** 这个字符要不要按住 Shift？用于"让 Shift 状态反复横跳"的难度选项。 */
export function isShifted(ch) {
  if (ch >= 'A' && ch <= 'Z') return true;
  return SHIFTED_SYMBOLS.includes(ch);
}

/**
 * 容易看错的字符：只收真正形近的。刻意保持精简（15/87 ≈ 17% 基准占比），
 * 这样 confusableBoost=2 只把占比推到约 29%，符合"小幅度提高频率"。
 * 早先版本把 18 个标点都算进来，基准占比直接到 43%，等于把标点整体拔高，已收窄。
 */
export const CONFUSABLE_CHARS = '0Oo' + '1Il' + '5S' + '2Z' + '\'"' + ';:' + '_';

/* --------------------------------------------------------------- 输入方式 */

/**
 * 五十音（清音）平假名 / 片假名各 46 个。
 * 刻意不含浊音、半浊音、拗音 —— 那些是"组合输入"（が = ga），
 * 会让难度从"看错字形"变成"记不记得罗马字拼法"，性质不同。
 */
export const HIRAGANA = 'あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをん';
export const KATAKANA = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン';

/** 容易看错的假名：シ/ツ、ソ/ン、わ/ね、る/ろ、ク/ワ，以及平假名 へ 与片假名 ヘ 几乎同形。 */
export const KANA_CONFUSABLE = 'シツソンワネルロクヘしつそんわねるろくへ';

export const INPUT_MODES = { normal: 'normal', reverse: 'reverse', kana: 'kana' };

export const MODE_LABEL = {
  normal: '正常输入',
  reverse: '逆序输入',
  kana: '日语假名（罗马音）',
};

/** 输入方式的默认权重（百分比，剩余份额给"正常输入"）。 */
export const DEFAULT_MODE_WEIGHTS = { kana: 33, reverse: 33 };

/**
 * 按权重随机抽一种输入方式。
 * 权重是百分比，不要求正好凑够 100：超过 100 时按比例归一（此时"正常输入"份额被挤成 0）。
 */
export function rollInputMode(weights = DEFAULT_MODE_WEIGHTS) {
  const kana = Math.max(0, Number(weights?.kana) || 0);
  const reverse = Math.max(0, Number(weights?.reverse) || 0);
  const normal = Math.max(0, 100 - kana - reverse);
  const total = kana + reverse + normal;
  if (!(total > 0)) return INPUT_MODES.normal;
  const roll = (randomInt(1_000_000) / 1_000_000) * total;
  if (roll < kana) return INPUT_MODES.kana;
  if (roll < kana + reverse) return INPUT_MODES.reverse;
  return INPUT_MODES.normal;
}

/** 反转字符串（按 code point 而不是 UTF-16 码元，避免拆坏代理对）。 */
export function reverseText(text) {
  return [...String(text)].reverse().join('');
}

/**
 * 本次验证里用户必须逐字敲出来的字符串。
 * 逆序模式下屏幕照常正序显示验证码，但你要从右往左敲 —— 所以"期望输入"是它的倒序。
 */
export function expectedInputFor(code, mode) {
  return mode === INPUT_MODES.reverse ? reverseText(code) : code;
}

export const LENGTH_MIN = 8;
/** 普通验证码的长度上限（配置项 codeLength 用它）。 */
export const CODE_MAX = 64;
/** generateCode 的硬上限：解封用的长验证码默认 180 位，允许到 512。 */
export const LENGTH_MAX = 512;

/** 该字形是不是片假名（用于保证"平假名与片假名混排"）。 */
const isKatakanaGlyph = (glyph) => {
  const code = glyph.codePointAt(0);
  return code >= 0x30a1 && code <= 0x30f6;
};

/**
 * 保证假名项里平假名与片假名都出现。
 * 只换字形不换音（し→シ 的罗马音都是 shi），所以这一条不改变输入难度，只保留"混排"的视觉特征。
 */
function ensureKanaScriptMix(items) {
  const kanaItems = items.filter((item) => !item.kanji);
  if (kanaItems.length < 2) return;
  const hasHira = kanaItems.some((item) => !isKatakanaGlyph(item.glyph));
  const hasKata = kanaItems.some((item) => isKatakanaGlyph(item.glyph));
  if (hasHira && hasKata) return;
  const target = kanaItems[randomInt(kanaItems.length)];
  const code = target.glyph.codePointAt(0);
  target.glyph = String.fromCodePoint(hasHira ? code + 0x60 : code - 0x60);
  // romaji / sounds 不变：平假名与片假名同音
}

/**
 * 生成日语模式的验证码条目：假名（平/片混排）里随机混入带罗马音标注的汉字。
 *
 * 返回**条目数组**而不是字符串，因为汉字要多带一份读音：
 *   { glyph: 'し', kanji: false, romaji: 'shi', sounds: ['shi'] }
 *   { glyph: '山', kanji: true,  romaji: 'yama', sounds: ['ya', 'ma'] }
 * 比对时把 sounds 摊平即可，所以混入汉字不需要改比对逻辑。
 *
 * @param {number} length 条目数（每项一个字形，默认 45）
 * @param {{confusableBoost?: number, kanjiShare?: number}} options
 *        kanjiShare：每个位置抽中汉字的百分比（0 = 纯假名）
 */
export function generateJapaneseCode(length = 45, { confusableBoost = 1, kanjiShare = 0 } = {}) {
  const len = Math.max(LENGTH_MIN, Math.min(LENGTH_MAX, Math.trunc(length) || 45));
  const share = Math.max(0, Math.min(100, Math.trunc(Number(kanjiShare) || 0)));
  const boost = Math.max(1, Math.trunc(Number(confusableBoost) || 1));
  const kanaPool = [...KANA_POOL]; // 清音 + 浊音/半浊音，平假名与片假名都算
  const items = [];

  // 汉字条目的注音：随机用平假名或片假名写在汉字上方（真正的"振り仮名"）。
  // 注意注音只影响显示，sounds 不变 —— 你要敲的仍是这条读音的罗马音。
  const kanjiItem = () => {
    const word = KANJI_WORDS[randomInt(KANJI_WORDS.length)];
    const rt = randomInt(2) === 0 ? word.kana : kanaToKatakana(word.kana);
    return { ...word, rt };
  };

  for (let i = 0; i < len; i += 1) {
    if (share > 0 && randomInt(100) < share) {
      items.push(kanjiItem());
      continue;
    }
    const glyph = weightedPick(kanaPool, boost, KANA_CONFUSABLE);
    const romaji = KANA_TO_SOUND.get(glyph);
    items.push({ glyph, kanji: false, romaji, sounds: [romaji] });
  }

  // 开了汉字就必须至少出现一个，否则"随机出现汉字"偶尔会变成 0 个
  if (share > 0 && !items.some((item) => item.kanji)) {
    items[randomInt(len)] = kanjiItem();
  }

  ensureKanaScriptMix(items);
  return items;
}

/** 把条目数组摊平成音序列（比对用）。 */
export function itemSounds(items) {
  return items.flatMap((item) => item.sounds);
}

/** 按选项过滤后的四类字符池。某一类被清空时回退到原始字符集，保证"四类各至少一个"永远成立。 */
export function charsetPools({ excludeAmbiguous = false } = {}) {
  const pools = {};
  for (const key of CLASS_ORDER) {
    const full = CHARSETS[key];
    const chars = excludeAmbiguous
      ? [...full].filter((c) => !AMBIGUOUS_CHARS.includes(c)).join('')
      : full;
    pools[key] = chars || full;
  }
  return pools;
}

/** 全部可选字符（去重后按类别顺序拼接）。 */
export function fullPool(opts) {
  const pools = charsetPools(opts);
  return [...new Set(CLASS_ORDER.map((k) => pools[k]).join(''))].join('');
}

/** 按权重抽一个字符：落在 confusable 集合里的字符权重为 boost，其余为 1。 */
function weightedPick(chars, boost, confusable = CONFUSABLE_CHARS) {
  const weights = chars.map((ch) => (boost > 1 && confusable.includes(ch) ? boost : 1));
  let total = 0;
  for (const weight of weights) total += weight;
  let r = randomInt(total);
  for (let i = 0; i < chars.length; i++) {
    r -= weights[i];
    if (r < 0) return chars[i];
  }
  return chars[chars.length - 1];
}

const groupIndexOf = (ch, groups) => groups.findIndex((group) => group.includes(ch));

/**
 * 保证每个"组"至少出现一次（ASCII 模式下是四类字符，假名模式下是平假名/片假名）。
 * 只在必要时替换，且只挑"本组还有富余"的位置，免得修好一组又把另一组的最后一个字符换掉。
 */
function ensureEveryGroup(chars, groups, boost, confusable) {
  for (let round = 0; round < 4; round++) {
    const counts = new Array(groups.length).fill(0);
    for (const ch of chars) {
      const index = groupIndexOf(ch, groups);
      if (index >= 0) counts[index] += 1;
    }
    const missing = groups.map((_, index) => index).filter((index) => counts[index] === 0);
    if (!missing.length) return;

    for (const groupIndex of missing) {
      const spare = [];
      for (let i = 0; i < chars.length; i++) {
        const index = groupIndexOf(chars[i], groups);
        if (index >= 0 && counts[index] > 1) spare.push(i);
      }
      const target = spare.length ? spare[randomInt(spare.length)] : randomInt(chars.length);
      const oldIndex = groupIndexOf(chars[target], groups);
      if (oldIndex >= 0) counts[oldIndex] -= 1;
      chars[target] = weightedPick([...groups[groupIndex]], boost, confusable);
      counts[groupIndex] += 1;
    }
  }
}

/**
 * 生成验证码。
 *
 * requireAllClasses=true 时保证四类都出现（缺哪类就替换一个位置补上）。
 *
 * 两个"提高输入难度"的开关，都不改变长度和字符集：
 *   - shiftChaos（0~1）：以这个概率强制下一位与上一位分属"需要 Shift / 不需要 Shift"两个阵营，
 *     逼你的手指反复按松 Shift，而且无法预测下一位要不要按。
 *   - confusableBoost（1~N）：易混字符（0Oo / 1Il / 5S / 2Z / '" / ,.;: …）加权出现。
 *
 * 注意：这两个开关都刻意不做 Fisher-Yates 洗牌 —— 洗牌会把精心安排的顺序打乱。
 */
export function generateCode(length = 30, {
  requireAllClasses = true,
  excludeAmbiguous = false,
  confusableBoost = 1,
  shiftChaos = 0,
} = {}) {
  const len = Math.max(LENGTH_MIN, Math.min(LENGTH_MAX, Math.trunc(length) || 30));
  const pools = charsetPools({ excludeAmbiguous });
  const all = [...fullPool({ excludeAmbiguous })];
  const shifted = all.filter(isShifted);
  const unshifted = all.filter((ch) => !isShifted(ch));
  const chance = Math.max(0, Math.min(1, Number(shiftChaos) || 0));
  const boost = Math.max(1, Math.trunc(Number(confusableBoost) || 1));

  const chars = [];
  for (let i = 0; i < len; i++) {
    let candidates = null;
    const prev = chars[i - 1];
    if (chance > 0 && prev !== undefined && randomInt(1000) < Math.round(chance * 1000)) {
      candidates = isShifted(prev) ? unshifted : shifted;
    }
    chars.push(weightedPick(candidates && candidates.length ? candidates : all, boost));
  }

  if (requireAllClasses) ensureEveryGroup(chars, CLASS_ORDER.map((key) => pools[key]), boost, CONFUSABLE_CHARS);
  return chars.slice(0, len).join('');
}

/**
 * 生成纯日语假名验证码（平假名 / 片假名混排，各 46 个清音）。
 * 保证两类都出现；confusableBoost 作用在容易看错的假名上（シ/ツ、ソ/ン、わ/ね、る/ろ、ク/ワ、へ/ヘ）。
 */
export function generateKanaCode(length = 30, { confusableBoost = 1 } = {}) {
  const len = Math.max(LENGTH_MIN, Math.min(LENGTH_MAX, Math.trunc(length) || 30));
  const boost = Math.max(1, Math.trunc(Number(confusableBoost) || 1));
  const all = [...HIRAGANA + KATAKANA];
  const chars = [];
  for (let i = 0; i < len; i++) chars.push(weightedPick(all, boost, KANA_CONFUSABLE));
  ensureEveryGroup(chars, [HIRAGANA, KATAKANA], boost, KANA_CONFUSABLE);
  return chars.slice(0, len).join('');
}

/** 输入归一化：验证码本身不含空白，所以顺手吃掉所有空白容错，不降低强度。 */
export function normalizeInput(value) {
  return String(value ?? '').replace(/[\s\u00a0\u3000]+/g, '');
}

/**
 * 逐位比对用户输入与验证码，供"失败后标红"使用。
 *
 * ⚠ 安全前提：调用方必须在显示比对结果的**同一时刻**作废并更换验证码。
 * 否则这份逐位比对就是一个提示 oracle —— 随便乱输一次就能拿到全部正确字符。
 * 换码之后，比对结果只对一个已失效的旧码有意义，不构成任何可利用信息。
 *
 * 状态：ok（一致）/ wrong（不同）/ missing（少输了）/ extra（多输了）
 */
export function diffCode(input, code) {
  const typed = [...normalizeInput(input)];
  const expected = [...normalizeInput(code)];
  const total = Math.max(typed.length, expected.length);
  const cells = [];

  for (let i = 0; i < total; i++) {
    const left = i < typed.length ? typed[i] : null;
    const right = i < expected.length ? expected[i] : null;
    let status = 'ok';
    if (left === null) status = 'missing';
    else if (right === null) status = 'extra';
    else if (left !== right) status = 'wrong';
    cells.push({ index: i, position: i + 1, left, right, status });
  }

  const wrongCells = cells.filter((cell) => cell.status !== 'ok');
  return {
    cells,
    ok: cells.length > 0 && wrongCells.length === 0,
    inputLength: typed.length,
    codeLength: expected.length,
    lengthMatches: typed.length === expected.length,
    wrongCount: wrongCells.length,
    wrongPositions: wrongCells.map((cell) => cell.position),
  };
}

/** 定长逐字符比较。直接复用 diffCode，保证"界面标红"与"能否通过"永远一致。 */
export function codesMatch(input, code) {
  if (normalizeInput(code).length === 0) return false;
  return diffCode(input, code).ok;
}

/** 校验一个验证码是否严格符合"四类各至少一个 + 全部字符合法"。测试用。 */
export function inspectCode(code, { excludeAmbiguous = false } = {}) {
  const pools = charsetPools({ excludeAmbiguous });
  const all = new Set(fullPool({ excludeAmbiguous }));
  const illegal = [...code].filter((c) => !all.has(c));
  const missing = CLASS_ORDER.filter((k) => ![...code].some((c) => pools[k].includes(c)));
  return {
    length: code.length,
    illegal,
    missing,
    valid: illegal.length === 0 && missing.length === 0,
  };
}
