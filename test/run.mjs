// 零依赖测试：node test/run.mjs
// 覆盖三个阶段里最容易出错、又最不该靠肉眼验证的部分：
//   1) 验证码生成是否真的满足"30 位 + 四类各至少一个 + 字符合法"
//   2) 域名正则是否会误伤/漏拦（bilibili.com.evil.com 这类）
//   3) 目标 URL 经 DNR regexSubstitution 绕一圈后能否原样还原
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!globalThis.crypto) globalThis.crypto = webcrypto;

import {
  randomInt, escapeHtml, normalizeSite, isValidSite, siteRegexSource, isGatedUrl,
  buildChallengeUrl, targetFromHash, sameOriginPath, matchSite,
} from '../shared/util.js';
import {
  CHARSETS, CLASS_ORDER, LENGTH_MAX, LENGTH_MIN, CODE_MAX,
  generateCode, generateKanaCode, inspectCode, codesMatch, fullPool, charsetPools, diffCode,
  isShifted, SHIFTED_SYMBOLS, UNSHIFTED_SYMBOLS, CONFUSABLE_CHARS,
  HIRAGANA, KATAKANA, KANA_CONFUSABLE, INPUT_MODES, MODE_LABEL,
  rollInputMode, reverseText, expectedInputFor, generateJapaneseCode, itemSounds,
} from '../shared/codegen.js';
import {
  KANA_TO_SOUND, SOUND_TO_KANA, KANJI_WORDS, KANA_OFFSET, parseRomaji, romajiSounds, joinSounds,
  canonicalRomaji, romajiDiff, romajiMatches, romajiLengthOf, romajiMatchesSounds,
  typedSoundCount, completedItems,
} from '../shared/romaji.js';
import { renderCodeItems } from '../shared/diffview.js';
import { emptyAdaptState, recordSample, calibrate, adaptiveLengths, adaptSummary } from '../shared/adapt.js';
import { normalizeConfig, DEFAULT_CONFIG, rateOptions, codeOptions, modeWeights, modeShares } from '../shared/config.js';
import {
  gateStatus, recordVisit, unlockState, pruneVisits, formatCountdown, MAX_HISTORY,
} from '../shared/ratelimit.js';

let passed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, message: err && err.message ? err.message : String(err) });
  }
}

function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} 期望 ${b}，实际 ${a}`);
}

function ok(value, label = '断言失败') {
  if (!value) throw new Error(label);
}

/* ------------------------------------------------------------ 1. 随机数与小工具 */

check('randomInt 落在 [0,max) 且覆盖全区间', () => {
  const seen = new Set();
  for (let i = 0; i < 5000; i++) {
    const v = randomInt(7);
    ok(Number.isInteger(v) && v >= 0 && v < 7, 'randomInt 越界: ' + v);
    seen.add(v);
  }
  eq([...seen].sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
});

check('randomInt 拒绝非法输入', () => {
  for (const bad of [0, -1, 1.5, NaN]) {
    let threw = false;
    try { randomInt(bad); } catch { threw = true; }
    ok(threw, 'randomInt(' + bad + ') 应当抛错');
  }
});

check('escapeHtml 转义验证码里的危险字符', () => {
  eq(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  eq(escapeHtml('abc123'), 'abc123');
});

check('normalizeSite 归一化各种写法', () => {
  eq(normalizeSite('  HTTPS://WWW.Bilibili.com/video/  '), 'bilibili.com');
  eq(normalizeSite('bilibili.com.'), 'bilibili.com');
  eq(normalizeSite('www.bilibili.com'), 'bilibili.com');
  eq(normalizeSite(''), '');
});

/* ------------------------------------------------------------ 2. 站点正则 */

const SITES = ['bilibili.com'];
const re = new RegExp(siteRegexSource(SITES), 'i');

check('正则命中 bilibili 主域与全部子域', () => {
  for (const url of [
    'https://bilibili.com/',
    'https://www.bilibili.com/',
    'https://www.bilibili.com/video/BV1xx?p=2',
    'http://m.bilibili.com/',
    'https://live.bilibili.com/123',
    'https://space.bilibili.com/1/dynamic',
    'https://bilibili.com',
  ]) ok(re.test(url), '应命中: ' + url);
});

check('正则不误伤仿冒域名与无关站点', () => {
  for (const url of [
    'https://bilibili.com.evil.com/',
    'https://evilbilibili.com/',
    'https://bilibili.com.cn/',
    'https://notbilibili.com/',
    'https://example.com/?next=https://www.bilibili.com/',
    'https://example.com/bilibili.com',
    'chrome-extension://abc/challenge/challenge.html#https://www.bilibili.com/',
  ]) ok(!re.test(url), '不应命中: ' + url);
});

check('isGatedUrl 与配置联动，且拒绝非 http(s)', () => {
  ok(isGatedUrl('https://www.bilibili.com/', SITES));
  ok(!isGatedUrl('ftp://bilibili.com/', SITES));
  ok(!isGatedUrl('javascript:alert(1)', SITES));
  ok(!isGatedUrl('https://www.bilibili.com/', []), '空名单不应拦任何东西');
});

check('多站点名单同时生效', () => {
  const src = siteRegexSource(['bilibili.com', 'zhihu.com']);
  const r = new RegExp(src, 'i');
  ok(r.test('https://www.zhihu.com/question/1'));
  ok(r.test('https://space.bilibili.com/1'));
  ok(!r.test('https://zhihu.com.evil.com/'));
});

/* ------------------------------------------------------------ 3. 验证码生成 */

check('默认生成 30 位且四类字符齐全（3000 次抽样）', () => {
  for (let i = 0; i < 3000; i++) {
    const code = generateCode(30);
    eq(code.length, 30, '长度');
    const info = inspectCode(code);
    ok(info.valid, `第 ${i} 次生成不合格: "${code}" illegal=${info.illegal} missing=${info.missing}`);
  }
});

check('生成的每个字符都在需求给定的字符集内', () => {
  const allowed = new Set(fullPool());
  eq(allowed.size, 26 + 26 + 10 + 25);
  for (const c of '!@#$%^&*_+-=?<>,.;:\'"[]{}') ok(allowed.has(c), '缺少符号: ' + c);
  for (let i = 0; i < 500; i++) {
    for (const c of generateCode(30)) ok(allowed.has(c), '非法字符: ' + c);
  }
});

check('排除易混字符时四类仍然齐全', () => {
  const pools = charsetPools({ excludeAmbiguous: true });
  ok(!pools.digit.includes('0') && !pools.digit.includes('1'));
  ok(!pools.lower.includes('o') && !pools.lower.includes('l'));
  ok(!pools.upper.includes('O') && !pools.upper.includes('I'));
  for (let i = 0; i < 500; i++) {
    const code = generateCode(30, { excludeAmbiguous: true });
    eq(code.length, 30);
    ok(inspectCode(code, { excludeAmbiguous: true }).valid, '不合格: ' + code);
    ok(!/[0OoIl1]/.test(code), '含易混字符: ' + code);
  }
});

check('长度参数被夹在合法区间内', () => {
  eq(generateCode(1).length, LENGTH_MIN);
  eq(generateCode(9999).length, LENGTH_MAX);
  eq(generateCode(undefined).length, 30);
});

check('要求四类时，短长度也不会丢类别', () => {
  for (let i = 0; i < 200; i++) {
    const code = generateCode(8);
    eq(code.length, 8);
    ok(inspectCode(code).valid, '不合格: ' + code);
  }
});

check('不要求四类时允许缺类', () => {
  // 注意：这条是统计性断言，必须把抽样规模放大到"不可能误报"。
  // 8 位随机串缺数字类的概率约 0.885^8 ≈ 37.6%，抽 500 次全都四类齐全的概率约 e^-236 ≈ 0。
  // （早先用 30 位 × 200 次，单次缺数字类只有 2.6%，导致约 0.6% 的运行会假失败。）
  let missingSeen = 0;
  for (let i = 0; i < 500; i++) {
    const code = generateCode(8, { requireAllClasses: false });
    eq(code.length, 8);
    const info = inspectCode(code);
    eq(info.illegal.length, 0, '出现了非法字符: ' + code);
    if (info.missing.length > 0) missingSeen++;
  }
  ok(missingSeen > 0, '500 次 8 位抽样居然每次都四类齐全，生成逻辑或抽样规模有问题');
});

/* ------------------------------------------------------------ 4. 输入校验 */

check('codesMatch 正确识别对/错/空白', () => {
  const code = 'aB3!xY9@qWeRtY1234567890ABCDEF';
  eq(code.length, 30, '测试用验证码本身必须是 30 位');
  ok(codesMatch(code, code));
  ok(codesMatch('  ' + code + '\n', code), '应容忍首尾空白');
  ok(codesMatch(code.slice(0, 10) + ' ' + code.slice(10), code), '应容忍中间空白');
  ok(!codesMatch(code.slice(0, 29), code), '长度不足应失败');
  ok(!codesMatch(code + 'x', code), '超长应失败');
  ok(!codesMatch(code.replace(/./, (c) => (c === 'a' ? 'b' : 'a')), code), '改一位应失败');
  ok(!codesMatch('', ''), '空串不应算通过');
});

check('codesMatch 区分大小写', () => {
  const code = generateCode(30);
  const swapped = [...code].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');
  if (swapped !== code) ok(!codesMatch(swapped, code), '大小写不应被忽略');
});

/* ------------------------------------------------------ 4b. 失败后的逐位比对 */

const SAMPLE = 'aB3!xY9@qWeRtY1234567890ABCDEF';

check('diffCode 标出出错位置与正确字符', () => {
  eq(SAMPLE.length, 30);
  const typed = 'aB3!zY9@qWeRtY1234567890ABCDEf'; // 第 5 位 x→z，第 30 位 F→f
  const diff = diffCode(typed, SAMPLE);
  eq(diff.ok, false);
  eq(diff.wrongCount, 2);
  eq(diff.wrongPositions, [5, 30]);
  eq(diff.lengthMatches, true);
  eq(diff.cells[4].status, 'wrong');
  eq([diff.cells[4].left, diff.cells[4].right], ['z', 'x']);
  eq(diff.cells[29].status, 'wrong', '大小写不同应当算错');
  eq(diff.cells[0].status, 'ok');
  eq(diff.cells.filter((c) => c.status === 'ok').length, 28);
});

check('diffCode 完全正确时 ok 且无差异', () => {
  const diff = diffCode(SAMPLE, SAMPLE);
  eq(diff.ok, true);
  eq(diff.wrongCount, 0);
  eq(diff.wrongPositions, []);
  eq(diff.cells.length, 30);
});

check('diffCode 处理少输（missing）', () => {
  const diff = diffCode(SAMPLE.slice(0, 28), SAMPLE);
  eq(diff.lengthMatches, false);
  eq([diff.inputLength, diff.codeLength], [28, 30]);
  eq(diff.wrongCount, 2);
  eq(diff.wrongPositions, [29, 30]);
  eq(diff.cells[28].status, 'missing');
  eq([diff.cells[28].left, diff.cells[28].right], [null, SAMPLE[28]]);
});

check('diffCode 处理多输（extra）', () => {
  const diff = diffCode(SAMPLE + 'ZZ', SAMPLE);
  eq(diff.lengthMatches, false);
  eq([diff.inputLength, diff.codeLength], [32, 30]);
  eq(diff.wrongCount, 2);
  eq(diff.cells[30].status, 'extra');
  eq(diff.cells[30].right, null);
  eq(diff.cells[30].left, 'Z');
});

check('diffCode 处理空输入与空验证码', () => {
  const diff = diffCode('', SAMPLE);
  eq(diff.ok, false);
  eq(diff.wrongCount, 30);
  ok(diff.cells.every((c) => c.status === 'missing'), '空输入应当全是 missing');
  eq(diffCode('', '').ok, false, '两边都空不算通过');
  eq(diffCode(SAMPLE, '').wrongCount, 30);
  eq(diffCode(SAMPLE, '').cells[0].status, 'extra');
});

check('diffCode 容忍空白但不容忍大小写', () => {
  ok(diffCode('  ' + SAMPLE + '\n', SAMPLE).ok);
  ok(!diffCode(SAMPLE.toLowerCase(), SAMPLE).ok);
});

check('diffCode 对符号密集的验证码同样正确', () => {
  const symbols = '!@#$%^&*_+-=?<>,.;:\'"[]{}';
  const code = symbols + symbols.slice(0, 5); // 30 位全是符号
  eq(code.length, 30);
  const diff = diffCode(code, code);
  eq([diff.ok, diff.wrongCount], [true, 0]);
  const broken = code.replace('"', "'");
  const diff2 = diffCode(broken, code);
  eq(diff2.wrongCount, 1);
  eq([diff2.cells[20].left, diff2.cells[20].right], ["'", '"']);
});

check('codesMatch 与 diffCode.ok 永远一致（这是"标红却过不去"这类 bug 的防线）', () => {
  const code = generateCode(30);
  eq(codesMatch(code, code), diffCode(code, code).ok);
  eq(codesMatch('', code), diffCode('', code).ok);
  eq(codesMatch(code.slice(0, 12), code), diffCode(code.slice(0, 12), code).ok);
  eq(codesMatch(code + '!', code), diffCode(code + '!', code).ok);
  for (let i = 0; i < 300; i++) {
    const typed = generateCode(30);
    eq(codesMatch(typed, code), diffCode(typed, code).ok, '第 ' + i + ' 次不一致');
  }
});

/* ------------------------------------------------------------ 5. 重定向往返 */

// Chrome 的 regexSubstitution 与 JS 的 String.replace 的 $& 语义一致（RE2 用 \0 表示整个匹配）。
// 这里用 JS 模拟 DNR 的重定向，验证目标 URL 绕一圈后能否原样还原。
const CHALLENGE_BASE = 'chrome-extension://abcdefghijklmnop/challenge/challenge.html';

function simulateRedirect(targetUrl, sites = SITES) {
  const src = siteRegexSource(sites);
  const r = new RegExp(src, 'i');
  if (!r.test(targetUrl)) return null;
  return targetUrl.replace(r, CHALLENGE_BASE + '#$&');
}

check('buildChallengeUrl / targetFromHash 直接往返', () => {
  const target = 'https://www.bilibili.com/video/BV1xx?p=2#reply';
  const challenge = buildChallengeUrl(CHALLENGE_BASE, target);
  eq(challenge, CHALLENGE_BASE + '#' + target);
  eq(targetFromHash(new URL(challenge).hash), target, '带 ? 和 # 的地址必须完整还原');
  eq(targetFromHash(''), '');
  eq(targetFromHash('#not-a-url'), '');
});

check('模拟 DNR 重定向后仍能还原目标地址', () => {
  const cases = [
    'https://www.bilibili.com/',
    'https://www.bilibili.com/video/BV1xx?p=2',
    'https://www.bilibili.com/video/BV1xx?p=2&t=3#reply',
    'https://search.bilibili.com/all?keyword=%E4%B8%AD%E6%96%87',
    'https://space.bilibili.com/123456/dynamic',
  ];
  for (const target of cases) {
    const redirected = simulateRedirect(target);
    ok(redirected, '应被重定向: ' + target);
    ok(redirected.startsWith(CHALLENGE_BASE + '#'), '重定向结果不对: ' + redirected);
    const recovered = targetFromHash(new URL(redirected).hash);
    eq(recovered, target, '往返失败: ' + target);
    // 二次确认：还原出的地址仍然属于受管站点，否则放行逻辑会拒绝放行。
    ok(isGatedUrl(recovered, SITES), '还原后不在名单内: ' + recovered);
  }
});

check('DNR 重定向的替换串形状正确', () => {
  const substitution = CHALLENGE_BASE + '#\\0';
  ok(substitution.endsWith('#\\0'), 'RE2 用 \\0 表示整个匹配');
  ok(!substitution.includes('$&'), '不能把 JS 的 $& 写进 DNR 规则');
});

check('未受管的地址不会被重定向', () => {
  eq(simulateRedirect('https://example.com/'), null);
  eq(simulateRedirect('https://bilibili.com.evil.com/'), null);
});

check('sameOriginPath 只放过"同一页面的内部整理"', () => {
  // 应当放过：B 站加载完自己补 spm_id_from / vd_source 之类的参数
  ok(sameOriginPath(
    'https://www.bilibili.com/video/BV1xx',
    'https://www.bilibili.com/video/BV1xx?spm_id_from=333.999&vd_source=abc',
  ), '同路径补参数应被放过');
  ok(sameOriginPath(
    'https://www.bilibili.com/video/BV1xx',
    'https://www.bilibili.com/video/BV1xx#reply',
  ), '同路径加锚点应被放过');
  ok(sameOriginPath('https://www.bilibili.com/', 'https://www.bilibili.com/?spm=1'));

  // 应当拦住：真的换了页面
  ok(!sameOriginPath('https://www.bilibili.com/', 'https://www.bilibili.com/video/BV1xx'), '换视频应重验');
  ok(!sameOriginPath('https://www.bilibili.com/video/BV1xx', 'https://www.bilibili.com/video/BV2yy'), '换视频应重验');
  ok(!sameOriginPath('https://www.bilibili.com/video/BV1xx', 'https://space.bilibili.com/1'), '换子域应重验');
  ok(!sameOriginPath('https://www.bilibili.com/video/BV1xx', 'https://www.bilibili.com.evil.com/video/BV1xx'), '换站应重验');
  ok(!sameOriginPath('not a url', 'https://www.bilibili.com/'), '非法输入不应放过');
});

/* ------------------------------------------------------------ 6. 配置归一化 */

check('normalizeConfig 夹取非法值', () => {
  const c = normalizeConfig({ sites: 'Bilibili.com\nwww.bilibili.com', codeLength: 999, jitterMs: -5, patrolMinutes: 1e9 });
  eq(c.sites, ['bilibili.com'], '重复/带 www 的域名应去重归一');
  eq(c.codeLength, CODE_MAX, '普通验证码上限是 64');
  eq(c.jitterMs, 0);
  eq(c.patrolMinutes, 240);
});

check('normalizeConfig 空名单时回退默认', () => {
  eq(normalizeConfig({ sites: [] }).sites, DEFAULT_CONFIG.sites);
  eq(normalizeConfig({}).sites, ['bilibili.com']);
});

check('normalizeConfig 布尔项被强制成布尔', () => {
  const c = normalizeConfig({ spaGuard: 0, allowPaste: 'yes', requireAllClasses: null });
  eq([c.spaGuard, !!c.allowPaste, c.requireAllClasses], [false, true, false]);
});

/* -------------------------- 6b. 输入难度：Shift 交错 + 易混字符加权 */

check('isShifted 把符号集不重不漏地分成两半', () => {
  const symbols = [...CHARSETS.symbol];
  eq(symbols.length, 25);
  eq(symbols.filter(isShifted).join(''), SHIFTED_SYMBOLS, '需要 Shift 的符号集合');
  eq(symbols.filter((c) => !isShifted(c)).join(''), UNSHIFTED_SYMBOLS, '不需要 Shift 的符号集合');
  eq(SHIFTED_SYMBOLS.length + UNSHIFTED_SYMBOLS.length, 25);
  for (const ch of 'abcxyz019') ok(!isShifted(ch), ch + ' 不该算需要 Shift');
  for (const ch of 'ABZ') ok(isShifted(ch), ch + ' 应当算需要 Shift');
});

check('shiftChaos 明显提高相邻字符的 Shift 切换率', () => {
  const measure = (opts, samples = 300) => {
    let toggles = 0;
    let pairs = 0;
    for (let i = 0; i < samples; i++) {
      const chars = [...generateCode(30, opts)];
      for (let j = 1; j < chars.length; j++) {
        pairs++;
        if (isShifted(chars[j]) !== isShifted(chars[j - 1])) toggles++;
      }
    }
    return toggles / pairs;
  };

  const base = measure({});
  // 字符池里"要 Shift"和"不要 Shift"各占约一半，纯随机排列的切换率天然就接近 0.5
  ok(base > 0.4 && base < 0.6, `纯随机切换率应接近 0.5，实际 ${base.toFixed(3)}`);

  const chaos = measure({ shiftChaos: 0.65 });
  ok(chaos > base + 0.15, `交错模式应明显提高切换率：${base.toFixed(3)} → ${chaos.toFixed(3)}`);
  ok(chaos > 0.7, `交错模式切换率应高于 0.7，实际 ${chaos.toFixed(3)}`);

  // 设成 1 就是严格交替（四类补齐偶尔会打断一两对，所以留一点余量）
  ok(measure({ shiftChaos: 1 }) > 0.9, '取 1 时应当接近强制交替');
});

check('confusableBoost 提高易混字符占比', () => {
  const share = (boost, samples = 300) => {
    let hit = 0;
    let total = 0;
    for (let i = 0; i < samples; i++) {
      for (const ch of generateCode(30, { confusableBoost: boost })) {
        total++;
        if (CONFUSABLE_CHARS.includes(ch)) hit++;
      }
    }
    return hit / total;
  };

  const base = share(1);
  const boosted = share(3);
  ok(base > 0.1 && base < 0.25, `基准占比应接近 17%，实际 ${base.toFixed(3)}`);
  ok(boosted > base * 1.3, `加权后占比应明显上升：${base.toFixed(3)} → ${boosted.toFixed(3)}`);
  ok(boosted < 0.55, `"小幅度"提高不该把占比推到离谱：实际 ${boosted.toFixed(3)}`);
});

check('易混字符集合保持精简（否则等于把标点整体拔高）', () => {
  const confusable = [...new Set(CONFUSABLE_CHARS)];
  eq(confusable.length, CONFUSABLE_CHARS.length, '不应有重复字符');
  ok(confusable.length <= 20, `易混字符不该超过 20 个，实际 ${confusable.length} 个`);
  for (const ch of confusable) ok(fullPool().includes(ch), ch + ' 不在字符集里');
  for (const ch of '0Oo1Il5S2Z\'";:_') ok(confusable.includes(ch), '应当包含形近字符 ' + ch);
});

check('难度选项不破坏长度与"四类齐全"', () => {
  for (let i = 0; i < 600; i++) {
    const code = generateCode(30, { shiftChaos: 0.65, confusableBoost: 2 });
    eq(code.length, 30);
    ok(inspectCode(code).valid, '不合格: ' + code);
  }
});

check('难度选项对 180 位长码同样成立', () => {
  for (let i = 0; i < 50; i++) {
    const code = generateCode(180, { shiftChaos: 0.8, confusableBoost: 3 });
    eq(code.length, 180);
    ok(inspectCode(code).valid, '长码必须四类齐全');
  }
});

check('加权与"剔除易混字符"不冲突', () => {
  // 剔除易混字符后，加权集合里的那些字符本来就不在池子里，不该因为加权又冒出来
  for (let i = 0; i < 300; i++) {
    const code = generateCode(30, { excludeAmbiguous: true, confusableBoost: 3 });
    ok(!/[0OoIl1]/.test(code), '不该出现被剔除的字符: ' + code);
    ok(inspectCode(code, { excludeAmbiguous: true }).valid, '不合格: ' + code);
  }
});

check('难度的默认值是"开着的"，并如实反映到 codeOptions', () => {
  const config = normalizeConfig({});
  eq([config.shiftChaos, config.confusableBoost], [0.65, 2]);
  eq(codeOptions(config), {
    requireAllClasses: true,
    excludeAmbiguous: false,
    confusableBoost: 2,
    shiftChaos: 0.65,
  });
});

check('难度配置被夹取到合法区间', () => {
  eq([normalizeConfig({ shiftChaos: 5 }).shiftChaos, normalizeConfig({ confusableBoost: 99 }).confusableBoost], [1, 5]);
  eq([normalizeConfig({ shiftChaos: -1 }).shiftChaos, normalizeConfig({ confusableBoost: 0 }).confusableBoost], [0, 1]);
  eq(normalizeConfig({ shiftChaos: 0.654 }).shiftChaos, 0.65, '小数应被规整到两位');
});

/* -------------------- 6c. 输入方式随机：正常 50% / 逆序 35% / 日语假名 15% */

check('输入方式的分布符合 50 / 35 / 15', () => {
  const counts = { normal: 0, reverse: 0, kana: 0 };
  const total = 20000;
  for (let i = 0; i < total; i++) counts[rollInputMode({ kana: 15, reverse: 35 })] += 1;
  const pct = (mode) => (counts[mode] / total) * 100;
  ok(Math.abs(pct('kana') - 15) < 1.5, `假名占比应约 15%，实际 ${pct('kana').toFixed(2)}%`);
  ok(Math.abs(pct('reverse') - 35) < 1.5, `逆序占比应约 35%，实际 ${pct('reverse').toFixed(2)}%`);
  ok(Math.abs(pct('normal') - 50) < 1.5, `正常占比应约 50%，实际 ${pct('normal').toFixed(2)}%`);
});

check('输入方式权重的边界情况', () => {
  eq(rollInputMode({ kana: 100, reverse: 0 }), INPUT_MODES.kana, '给 100% 就该必出');
  eq(rollInputMode({ kana: 0, reverse: 100 }), INPUT_MODES.reverse);
  eq(rollInputMode({ kana: 0, reverse: 0 }), INPUT_MODES.normal, '两项都是 0 时必然正常输入');
  eq(rollInputMode({}), INPUT_MODES.normal, '缺参数时也要有确定结果');
  eq(rollInputMode({ kana: -5, reverse: 0 }), INPUT_MODES.normal, '负数份额按 0 处理');

  // 两项之和超过 100：正常份额被挤成 0，其余按比例归一
  const counts = { normal: 0, reverse: 0, kana: 0 };
  for (let i = 0; i < 4000; i++) counts[rollInputMode({ kana: 90, reverse: 90 })] += 1;
  eq(counts.normal, 0, '超额时不该再出现"正常输入"');
  ok(counts.kana > 0 && counts.reverse > 0, '两项都该还能抽到');
});

check('reverseText 按 code point 反转', () => {
  eq(reverseText(''), '');
  eq(reverseText('abc'), 'cba');
  eq(reverseText('あアい'), 'いアあ');
  const code = generateCode(30);
  eq(reverseText(reverseText(code)), code, '反转两次应当回到原样');
});

check('expectedInputFor：逆序模式下"期望输入"就是倒过来的码', () => {
  eq(expectedInputFor('aB3!xY', INPUT_MODES.normal), 'aB3!xY');
  eq(expectedInputFor('aB3!xY', INPUT_MODES.reverse), 'Yx!3Ba');
  eq(expectedInputFor('aB3!xY', INPUT_MODES.kana), 'aB3!xY');
  const kana = generateKanaCode(30);
  eq(expectedInputFor(kana, INPUT_MODES.reverse), reverseText(kana));
});

check('逆序模式：正着敲不通过，倒着敲才通过', () => {
  let checked = 0;
  for (let i = 0; i < 300; i++) {
    const code = generateCode(30);
    const required = expectedInputFor(code, INPUT_MODES.reverse);
    if (code === required) continue; // 回文（概率约等于 0）跳过
    checked += 1;
    eq(required.length, code.length, '逆序不该改变长度');
    ok(codesMatch(required, required), '倒着敲应当通过');
    ok(!codesMatch(code, required), '照着屏幕正着敲不该通过');
    ok(diffCode(code, required).wrongCount > 0, '正着敲应当能报出差异');
    eq(diffCode(required, required).wrongCount, 0);
  }
  ok(checked > 290, '样本量异常: ' + checked);
});

check('假名验证码：纯假名、平片混排、长度正确', () => {
  eq(HIRAGANA.length, 46, '五十音清音平假名应当 46 个');
  eq(KATAKANA.length, 46, '五十音清音片假名应当 46 个');
  const all = HIRAGANA + KATAKANA;
  for (let i = 0; i < 500; i++) {
    const code = generateKanaCode(30);
    eq(code.length, 30);
    for (const ch of code) ok(all.includes(ch), '混入了非假名字符: ' + ch);
    ok([...code].some((ch) => HIRAGANA.includes(ch)), '必须含平假名');
    ok([...code].some((ch) => KATAKANA.includes(ch)), '必须含片假名');
  }
});

check('假名加权只作用在易混假名上', () => {
  const share = (boost) => {
    let hit = 0;
    let total = 0;
    for (let i = 0; i < 300; i++) {
      for (const ch of generateKanaCode(30, { confusableBoost: boost })) {
        total += 1;
        if (KANA_CONFUSABLE.includes(ch)) hit += 1;
      }
    }
    return hit / total;
  };
  const base = share(1);
  const boosted = share(3);
  ok(base > 0.15 && base < 0.3, `基准占比应接近 20%，实际 ${base.toFixed(3)}`);
  ok(boosted > base * 1.3, `加权后应明显上升：${base.toFixed(3)} → ${boosted.toFixed(3)}`);
  for (const ch of KANA_CONFUSABLE) ok((HIRAGANA + KATAKANA).includes(ch), '易混假名不在池子里: ' + ch);
});

check('假名长码（180 位）同样成立', () => {
  const code = generateKanaCode(180, { confusableBoost: 2 });
  eq(code.length, 180);
  eq(expectedInputFor(code, INPUT_MODES.reverse).length, 180);
});

check('每种输入方式都有中文名（会直接显示到界面上）', () => {
  const modes = Object.values(INPUT_MODES);
  eq(modes.length, 3);
  for (const mode of modes) ok(MODE_LABEL[mode], 'MODE_LABEL 缺少 ' + mode);
  eq(Object.keys(MODE_LABEL).length, modes.length, 'MODE_LABEL 不该有多余项');
});

check('三种输入方式默认等概率（33 / 33 / 34）', () => {
  const config = normalizeConfig({});
  eq([config.modeKanaShare, config.modeReverseShare], [33, 33]);
  eq(modeWeights(config), { kana: 33, reverse: 33 });
  eq(modeShares(config), { kana: 33, reverse: 33, normal: 34 });
  // 超额时"正常"份额归零而不是变负数
  eq(modeShares(normalizeConfig({ modeKanaShare: 80, modeReverseShare: 80 })).normal, 0);
  // 实际抽出来的分布也要接近三等分
  const counts = { normal: 0, reverse: 0, kana: 0 };
  const total = 15000;
  for (let i = 0; i < total; i += 1) counts[rollInputMode(modeWeights(config))] += 1;
  for (const mode of Object.keys(counts)) {
    const pct = (counts[mode] / total) * 100;
    ok(Math.abs(pct - 33.3) < 2, `${mode} 占比应约 33%，实际 ${pct.toFixed(1)}%`);
  }
});

check('输入方式权重被夹取到 0..100', () => {
  const config = normalizeConfig({ modeKanaShare: -20, modeReverseShare: 999 });
  eq([config.modeKanaShare, config.modeReverseShare], [0, 100]);
});

/* -------------------- 6d. 假名模式：屏幕显示假名，输入罗马音 */

check('假名→罗马音映射覆盖全部 92 个假名，且平/片假名同音', () => {
  const all = HIRAGANA + KATAKANA;
  eq(all.length, 92);
  for (const kana of all) ok(KANA_TO_SOUND.has(kana), '缺少罗马音映射: ' + kana);

  // 由平假名 + 0x60 推出的片假名，必须与手写的 KATAKANA 常量逐个一致（互相校验，防抄错）
  eq(KANA_OFFSET, 0x60);
  eq(HIRAGANA.length, KATAKANA.length);
  for (let i = 0; i < HIRAGANA.length; i += 1) {
    const derived = String.fromCodePoint(HIRAGANA.codePointAt(i) + KANA_OFFSET);
    eq(derived, KATAKANA[i], `第 ${i + 1} 个假名对不上`);
    eq(KANA_TO_SOUND.get(derived), KANA_TO_SOUND.get(HIRAGANA[i]), '平/片假名必须同音');
  }

  // 每个音只对应一个假名，否则 SOUND_TO_KANA 会有歧义。
  // 清音 46 + 浊音/半浊音 23 + 拗音 33 = 102
  eq(SOUND_TO_KANA.size, 102);
  eq(new Set(SOUND_TO_KANA.keys()).size, 102);
});

check('浊音 / 半浊音 / 拗音都进了罗马音表', () => {
  eq(KANA_TO_SOUND.get('が'), 'ga');
  eq(KANA_TO_SOUND.get('ガ'), 'ga', '平/片同音');
  eq(KANA_TO_SOUND.get('じ'), 'ji');
  eq(KANA_TO_SOUND.get('ぱ'), 'pa');
  eq(KANA_TO_SOUND.get('しゃ'), 'sha');
  eq(KANA_TO_SOUND.get('シャ'), 'sha');
  eq(KANA_TO_SOUND.get('きょ'), 'kyo');
  eq(KANA_TO_SOUND.get('じゃ'), 'ja');
  // 拗音是两个码点算一个音
  eq(romajiSounds('しゃしん'), ['sha', 'shi', 'n']);
  eq(romajiSounds('きょうしつ'), ['kyo', 'u', 'shi', 'tsu']);
  eq(romajiSounds('ぎゅうにく'), ['gyu', 'u', 'ni', 'ku']);
});

check('汉语词库：读音全部可解析，且带浊音/拗音的词确实存在', () => {
  ok(KANJI_WORDS.length >= 100, '词库应当足够大，实际 ' + KANJI_WORDS.length);
  for (const word of KANJI_WORDS) {
    ok(word.romaji, word.glyph + ' 没有罗马音');
    ok(word.sounds.length > 0, word.glyph + ' 没有音');
    ok(word.sounds.every(Boolean), word.glyph + ' 的读音里含有无法解析的假名（っ / ー 之类）: ' + word.kana);
    eq(word.romaji, joinSounds(word.sounds), word.glyph + ' 的罗马音应当与音序列一致');
  }
  const voiced = KANJI_WORDS.filter((word) => /[がぎぐげござじずぜぞだでどばびぶべぼぱぴぷぺぽ]/.test(word.kana));
  const youon = KANJI_WORDS.filter((word) => /[ゃゅょ]/.test(word.kana));
  ok(voiced.length >= 10, '带浊音的词应当够多，实际 ' + voiced.length);
  ok(youon.length >= 10, '带拗音的词应当够多，实际 ' + youon.length);
  // 每个词都能被规范罗马音原样拼回来
  for (const word of KANJI_WORDS) {
    eq(parseRomaji(word.romaji).tokens, word.sounds, word.glyph + ' 的罗马音无法解析回音序列');
  }
});

check('parseRomaji 接受常见变体拼法与直接输入的假名', () => {
  const sound = (text) => parseRomaji(text).tokens;
  eq(sound('shi'), ['shi']);
  eq(sound('si'), ['shi'], 'si 是 shi 的常见写法');
  eq(sound('chi'), ['chi']);
  eq(sound('ti'), ['chi']);
  eq(sound('tsu'), ['tsu']);
  eq(sound('tu'), ['tsu']);
  eq(sound('fu'), ['fu']);
  eq(sound('hu'), ['fu']);
  eq(sound('SHI'), ['shi'], '大写也接受');
  eq(sound('shi ka'), ['shi', 'ka'], '允许用空格分隔');
  eq(sound('しか'), ['shi', 'ka'], '直接用输入法打假名也接受');
  eq(sound('シカ'), ['shi', 'ka'], '片假名同样接受');
  eq(sound('しゃしん'), ['sha', 'shi', 'n'], '直接打平假名拗音应当完整解析');
  eq(sound('シャシン'), ['sha', 'shi', 'n'], '直接打片假名拗音应当完整解析');
  eq(sound('きょうしつ'), ['kyo', 'u', 'shi', 'tsu'], '含拗音的长词应当完整解析');
  eq(sound('n\u2019i'), ['n', 'i'], '弯引号 n’i 也应按撇号解析');
});

check('汉字词库不包含重复词条', () => {
  const glyphs = KANJI_WORDS.map((w) => w.glyph);
  eq(new Set(glyphs).size, glyphs.length, 'KANJI_TABLE 中存在重复汉字词条');
});

check('isValidSite 与 normalizeConfig 会过滤非法域名', () => {
  ok(isValidSite('bilibili.com'));
  ok(isValidSite('sub.example.co.jp'));
  ok(!isValidSite('notadomain'));
  ok(!isValidSite('.bilibili.com'));
  ok(!isValidSite('a..b.com'));
  eq(normalizeConfig({ sites: ['notadomain', 'zhihu.com'] }).sites, ['zhihu.com']);
  eq(normalizeConfig({ sites: ['invalid'] }).sites, DEFAULT_CONFIG.sites);
});

check('parseRomaji 把没拼完的尾巴当作"未完成"', () => {
  eq(parseRomaji('sh'), { tokens: [], pending: 'sh', kana: '' });
  eq(parseRomaji('shik').tokens, ['shi']);
  eq(parseRomaji('shik').pending, 'k');
  eq(parseRomaji('').tokens, []);
  eq(parseRomaji('123').pending, '123', '拼不出来的输入整体算未完成');
});

check('ん 的自然输入：支持 nn / 空格 / n\' / xn，无需强制打撇号，同时兼容单 n+n 行', () => {
  eq(parseRomaji('ni').tokens, ['ni'], '"ni" 是一个音：に');
  eq(parseRomaji('nni').tokens, ['n', 'i'], '输入法语义下 nni = ん + い');
  eq(parseRomaji('n i').tokens, ['n', 'i'], '空格分隔 n i = ん + い');
  eq(parseRomaji("n'i").tokens, ['n', 'i'], "兼容 n'i = ん + い");
  eq(parseRomaji('xni').tokens, ['n', 'i'], '兼容输入法 xn = ん');
  eq(parseRomaji('nnya').tokens, ['n', 'ya'], 'nnya = ん + や');
  eq(parseRomaji('n ya').tokens, ['n', 'ya'], '空格分隔 n ya = ん + や');
  eq(parseRomaji('nnka').tokens, ['n', 'ka'], 'nnka = ん + か');
  eq(parseRomaji('jikann').tokens, ['ji', 'ka', 'n'], '词尾 nn = ん');
  eq(parseRomaji('nnne').tokens, ['n', 'ne'], 'nnne = ん + ね');
  eq(parseRomaji('nnnn').tokens, ['n', 'n'], 'nnnn = ん + ん');

  // 语境消歧匹配：所有常见自然打法均应通过，不再强制输入撇号
  eq(romajiMatches('ni', 'に'), true);
  eq(romajiMatches('nni', 'に'), false, 'nni 不能误判成单个 に');
  eq(romajiMatches('ni', 'んい'), false, '漏打分隔的 ni 仍不能误判成 んい');
  eq(romajiMatches('nni', 'んい'), true, 'nni 应当通过 んい（无需打撇号）');
  eq(romajiMatches('n i', 'んい'), true, '空格分隔 n i 应当通过 んい');
  eq(romajiMatches("n'i", 'んい'), true, "旧写法 n'i 仍兼容");
  eq(romajiMatches('nnya', 'んや'), true, 'nnya 应当通过 んや（无需打撇号）');
  eq(romajiMatches('n ya', 'んや'), true, '空格分隔 n ya 应当通过 んや');
  eq(romajiMatches('nya', 'んや'), false, 'nya 不能误判成 んや');
  eq(romajiMatches('nne', 'んえ'), true, 'nne 应当通过 んえ');
  eq(romajiMatches('nne', 'んね'), true, '单 n + ne 写法 nne 应当通过 んね');
  eq(romajiMatches('nnne', 'んね'), true, '输入法写法 nnne 应当通过 んね');
  eq(romajiMatches('nni', 'んに'), true, '单 n + ni 写法 nni 应当通过 んに');
  eq(romajiMatches('nnni', 'んに'), true, '输入法写法 nnni 应当通过 んに');
  eq(romajiMatches('nnka', 'んか'), true, '输入法写法 nnka 应当通过 んか');
  eq(romajiMatches('nka', 'んか'), true, '简写 nka 应当通过 んか');
  eq(romajiMatches('nn', 'んん'), true, 'nn 应当通过 んん');
  eq(romajiMatches('nnnn', 'んん'), true, 'nnnn 应当通过 んん');
  eq(romajiMatches('jikann', 'じかん'), true, '词尾 nn 应当通过 じかん');
  eq(romajiMatches('shikaq', 'しか'), false, '末尾带有未识别字符时不可误判通过');
});

check('日语输入进度计数绝不校验对错（不能在提交前当逐位正确率提示器）', () => {
  const items = [
    { glyph: 'し', kanji: false, romaji: 'shi', sounds: ['shi'] },
    { glyph: '世界', kanji: true, kana: 'せかい', romaji: 'sekai', sounds: ['se', 'ka', 'i'] },
  ];
  // 全部输入错误读音，但音节数量一致 → 进度计数仍应正常推进到满值
  eq(typedSoundCount('kakakaka'), 4, '错误音节也应计入已输入音数');
  eq(completedItems('kakakaka', items), 2, 'completedItems 仅按数量推进，不应校验对错');
  eq(typedSoundCount('kaka'), 2);
  eq(completedItems('kaka', items), 1);
  // 提交校验仍然严格判错
  eq(romajiMatchesSounds('kakakaka', ['shi', 'se', 'ka', 'i']), false);
});

check('规范罗马音串能把任意假名码原样表达回来且不含撇号（可玩性的硬保证）', () => {
  eq(joinSounds(['n', 'i']), 'nni', 'ん 后面接元音用 nn，无需撇号');
  eq(joinSounds(['n', 'ya']), 'nnya', 'ん 后面接 y 用 nn，无需撇号');
  eq(joinSounds(['n', 'ne']), 'nnne', 'ん 后面接 n 行用 nn');
  eq(joinSounds(['shi', 'ka']), 'shika');
  for (let i = 0; i < 400; i += 1) {
    const code = generateKanaCode(45);
    const canonical = canonicalRomaji(code);
    ok(canonical.length > 0, '规范串不该为空');
    ok(!canonical.includes("'"), '规范串不应要求输入撇号: ' + canonical);
    eq(parseRomaji(canonical).pending, '', '规范串必须能被完整解析，不能留尾巴: ' + canonical);
    ok(romajiMatches(canonical, code), `规范串必须能通过：${code} → ${canonical}`);
    eq(romajiSounds(code).length, [...code].length, '每个假名都要有一个音');
  }
});

check('romajiDiff 逐位比对（单位是假名）', () => {
  const code = 'しかツん';
  eq([...code].length, 4);

  const good = romajiDiff('shikatsun', code);
  eq([good.ok, good.wrongCount, good.inputCount, good.expectedCount], [true, 0, 4, 4]);
  eq(romajiDiff('sikatun', code).ok, true, '变体拼法也应当通过');

  const oneWrong = romajiDiff('shikitsun', code);
  eq([oneWrong.ok, oneWrong.wrongCount, oneWrong.wrongPositions], [false, 1, [2]]);
  eq([oneWrong.cells[1].left, oneWrong.cells[1].right], ['き', 'か']);
  eq(oneWrong.cells[1].leftSound, 'ki');
  eq(oneWrong.cells[0].status, 'ok');

  const short = romajiDiff('shi', code);
  eq([short.ok, short.inputCount, short.lengthMatches], [false, 1, false]);
  eq(short.cells[1].status, 'missing');

  const long = romajiDiff('shikatsunka', code);
  eq([long.ok, long.inputCount], [false, 5]);
  eq(long.cells[4].status, 'extra');
});

check('romajiDiff.ok 与 romajiMatches 永远一致', () => {
  const code = generateKanaCode(45);
  for (const typed of ['', 'a', 'shi', 'nni', 'zzz', code, 'x'.repeat(50)]) {
    eq(romajiDiff(typed, code).ok, romajiMatches(typed, code), 'typed=' + JSON.stringify(typed));
  }
});

check('每一份随机假名码都能被罗马音表达（否则这个模式无法通过）', () => {
  for (let i = 0; i < 300; i += 1) {
    const code = generateKanaCode(45);
    ok(romajiLengthOf(code) >= code.length, '罗马音字母数不该少于假名数');
    ok([...code].every((kana) => KANA_TO_SOUND.has(kana)), '有假名没有罗马音: ' + code);
  }
});

check('日语模式：45 个条目、可混入汉字、汉字必出现、平/片混排', () => {
  for (let i = 0; i < 200; i += 1) {
    const items = generateJapaneseCode(45, { kanjiShare: 30, confusableBoost: 2 });
    eq(items.length, 45);
    for (const item of items) {
      ok([...item.glyph].length <= 4, '条目字形过长: ' + item.glyph);
      ok(item.sounds && item.sounds.length > 0, '条目没有音: ' + item.glyph);
      ok(item.romaji, '条目没有罗马音: ' + item.glyph);
    }
    const kanji = items.filter((item) => item.kanji);
    ok(kanji.length > 0, '开了汉字占比就必须至少出现一个汉字');
    ok(kanji.every((item) => KANJI_WORDS.some((word) => word.glyph === item.glyph)), '汉字必须来自词库');
    const kanaItems = items.filter((item) => !item.kanji);
    const hira = kanaItems.filter((item) => !item.glyph.match(/[\u30A1-\u30F6]/));
    const kata = kanaItems.filter((item) => item.glyph.match(/[\u30A1-\u30F6]/));
    ok(hira.length > 0 && kata.length > 0, '假名条目里平假名与片假名都要出现');
  }
  // 占比 0 时必须是纯假名
  const pure = generateJapaneseCode(45, { kanjiShare: 0 });
  eq(pure.filter((item) => item.kanji).length, 0);
  eq(pure.length, 45);
});

check('汉字注音是假名（平假名或片假名），且与读音的音序列一致', () => {
  const hira = /^[\u3041-\u3096]+$/;
  const kata = /^[\u30A1-\u30F6]+$/;
  let sawHira = 0;
  let sawKata = 0;

  for (let i = 0; i < 300; i += 1) {
    const items = generateJapaneseCode(45, { kanjiShare: 40, confusableBoost: 2 });
    for (const item of items) {
      if (!item.kanji) {
        eq(item.rt, undefined, '假名条目不该有注音: ' + item.glyph);
        continue;
      }
      ok(typeof item.rt === 'string' && item.rt.length > 0, '汉字条目缺少注音: ' + item.glyph);
      ok(!/[a-zA-Z]/.test(item.rt), '注音必须是假名，不能是罗马音: ' + item.glyph + '/' + item.rt);
      const isHira = hira.test(item.rt);
      const isKata = kata.test(item.rt);
      ok(isHira || isKata, '注音必须是清一色的平假名或片假名: ' + item.glyph + '/' + item.rt);
      if (isHira) sawHira += 1; else sawKata += 1;
      // 注音换成假名后读音不变：注音解析出的音序列必须等于条目自己的音序列
      eq(romajiSounds(item.rt), item.sounds, '注音与读音不一致: ' + item.glyph + '/' + item.rt);
    }
  }
  ok(sawHira > 0 && sawKata > 0, `平假名与片假名注音都应当出现（平${sawHira}/片${sawKata}）`);
});

check('日语模式可玩性：整串规范罗马音必须判定通过（含汉字与浊音拗音）', () => {
  for (let i = 0; i < 400; i += 1) {
    const items = generateJapaneseCode(45, { kanjiShare: 30, confusableBoost: 2 });
    const sounds = itemSounds(items);
    const canonical = joinSounds(sounds);
    ok(romajiMatchesSounds(canonical, sounds), '不可玩: ' + items.map((it) => it.glyph + '(' + it.romaji + ')').join(' '));
    ok(sounds.every(Boolean), '存在解析不出罗马音的音');
    // 少一个音必须不通过
    ok(!romajiMatchesSounds(joinSounds(sounds.slice(0, -1)), sounds), '少一个音不该通过');
  }
});

check('日语模式的敲击量：45 条目约 110 个字母（比其他模式重但可控）', () => {
  let total = 0;
  const rounds = 300;
  for (let i = 0; i < rounds; i += 1) {
    const items = generateJapaneseCode(45, { kanjiShare: 30, confusableBoost: 2 });
    total += joinSounds(itemSounds(items)).length;
  }
  const average = total / rounds;
  ok(average > 80 && average < 160, `平均字母数应在 80~160，实际 ${average.toFixed(1)}`);
});

check('假名模式判定：整串拼对就通过，少一个音就不通过', () => {
  const variants = { shi: 'si', chi: 'ti', tsu: 'tu', fu: 'hu', sha: 'sya', ja: 'zya' };
  for (let i = 0; i < 200; i += 1) {
    const code = generateKanaCode(45, { confusableBoost: 2 });
    const sounds = romajiSounds(code);
    ok(romajiMatches(joinSounds(sounds), code), '整串拼对应通过: ' + code);
    ok(romajiMatches(joinSounds(sounds.map((s) => variants[s] || s)), code), '变体拼法应通过: ' + code);
    ok(!romajiMatches(joinSounds(sounds.slice(0, -1)), code), '少一个音不该通过');
  }
});

/* ------------------------------------ 6e. 自适应难度（按耗时收缩长度） */

check('自适应：异常样本被丢弃，正常样本进入窗口', () => {
  let state = emptyAdaptState();
  state = recordSample(state, 'normal', 20000, 30);
  eq(state.samples.normal, [20000]);
  state = recordSample(state, 'normal', 200, 30); // 太短（手滑）
  state = recordSample(state, 'normal', 3600_000, 30); // 太长（中途离开）
  state = recordSample(state, 'normal', NaN, 30);
  eq(state.samples.normal, [20000], '只有合法样本进入窗口');
  // 非普通模式存"每单位耗时"
  const withReverse = recordSample(state, 'reverse', 24000, 20);
  eq(withReverse.samples.reverse, [1200], '逆序应归一化为每字符耗时');
});

check('自适应：普通模式样本不足时，长度维持配置上限', () => {
  let state = emptyAdaptState();
  state = recordSample(state, 'reverse', 40000, 20);
  state = recordSample(state, 'reverse', 40000, 20);
  state = calibrate(state, { reverse: 30, kana: 45 });
  eq(state.lengths, { reverse: 30, kana: 45 }, '没有基准就按上限走');
});

check('自适应：更费时间的模式会被缩短，且不低于下限', () => {
  let state = emptyAdaptState();
  const ceilings = { reverse: 30, kana: 45 };
  // 基准 18s；逆序每字符 1.2s、日语每条目 2.6s
  for (let i = 0; i < 5; i += 1) {
    state = recordSample(state, 'normal', 18000, 30);
    state = recordSample(state, 'reverse', 30 * 1200, 30);
    state = recordSample(state, 'kana', 45 * 2600, 45);
    state = calibrate(state, ceilings);
  }
  ok(state.lengths.reverse < 30, '逆序应当被缩短，实际 ' + state.lengths.reverse);
  ok(state.lengths.kana < 45, '日语应当被缩短，实际 ' + state.lengths.kana);
  ok(state.lengths.kana >= 8, '不能低于下限 8，实际 ' + state.lengths.kana);
});

check('自适应：闭环收敛到与普通模式同量级耗时（含 30% 噪声）', () => {
  const ceilings = { reverse: 30, kana: 45 };
  const baseMs = 18000; // 普通模式 30 字符 × 0.6s
  const reversePerChar = 1200;
  const kanaPerItem = 2600;

  let state = emptyAdaptState();
  const noise = () => 1 + (Math.random() - 0.5) * 0.3;

  for (let round = 0; round < 60; round += 1) {
    const lens = adaptiveLengths(state, ceilings);
    state = recordSample(state, 'normal', baseMs * noise(), 30);
    state = recordSample(state, 'reverse', lens.reverse * reversePerChar * noise(), lens.reverse);
    state = recordSample(state, 'kana', lens.kana * kanaPerItem * noise(), lens.kana);
    state = calibrate(state, ceilings);
  }

  const summary = adaptSummary(state, ceilings);
  const reverseMs = summary.modes.reverse.averageMs;
  const kanaMs = summary.modes.kana.averageMs;
  ok(reverseMs < baseMs * 1.35, `逆序耗时应收敛到基准附近，实际 ${(reverseMs / 1000).toFixed(1)}s / 基准 18s`);
  ok(kanaMs < baseMs * 1.6, `日语耗时应收敛到基准附近（受下限限制），实际 ${(kanaMs / 1000).toFixed(1)}s`);
  ok(summary.lengths.reverse >= 8 && summary.lengths.reverse <= 30);
  ok(summary.lengths.kana >= 8 && summary.lengths.kana <= 45);
});

check('自适应：模式变快了会加长回去，但不超过配置上限', () => {
  let state = emptyAdaptState();
  const ceilings = { reverse: 30, kana: 45 };
  for (let i = 0; i < 6; i += 1) {
    state = recordSample(state, 'normal', 18000, 30);
    state = recordSample(state, 'reverse', 300, 30); // 快到不可能（每字符 10ms）
    state = calibrate(state, ceilings);
  }
  eq(state.lengths.reverse, 30, '不应超过配置上限');
});

/* ------------------------------------ 7. 访问频率封锁（滑动窗口 + 封锁状态机） */

const RATE = { enabled: true, windowMinutes: 30, maxVisits: 10, lockMinutes: 15 };
const MIN = 60000;
const T = 1_000_000_000; // 固定时间基准，避免依赖真实时钟

check('pruneVisits 只保留窗口内的记录', () => {
  const visits = [T - 31 * MIN, T - 29 * MIN, T - 1 * MIN, T];
  eq(pruneVisits(visits, T, 30), [T - 29 * MIN, T - 1 * MIN, T]);
  eq(pruneVisits(null, T, 30), []);
  eq(pruneVisits([NaN, 'x', undefined, null], T, 30), []);
});

check('gateStatus：未达上限放行', () => {
  const visits = Array.from({ length: 9 }, (_, i) => T - i * MIN);
  const status = gateStatus({ visits, lockUntil: 0 }, RATE, T);
  eq([status.locked, status.reason, status.remainMs], [false, 'ok', 0]);
  eq(status.visits.length, 9);
});

check('gateStatus：窗口内满 10 次 → 第 11 次访问触发封锁', () => {
  const visits = Array.from({ length: 10 }, (_, i) => T - i * MIN);
  const status = gateStatus({ visits, lockUntil: 0 }, RATE, T);
  eq([status.locked, status.reason], [true, 'quota']);
  eq(status.remainMs, 15 * MIN, '封锁时长应是 15 分钟');
  eq(status.lockUntil, T + 15 * MIN);
});

check('gateStatus：窗口外的访问不参与计数', () => {
  const visits = Array.from({ length: 30 }, (_, i) => T - (31 + i) * MIN);
  const status = gateStatus({ visits, lockUntil: 0 }, RATE, T);
  eq([status.locked, status.reason, status.visits.length], [false, 'ok', 0]);
});

check('gateStatus：已落盘的封锁优先，并按剩余时间倒计时', () => {
  const locked = gateStatus({ visits: [], lockUntil: T + 5 * MIN }, RATE, T);
  eq([locked.locked, locked.reason, locked.remainMs], [true, 'locked', 5 * MIN]);
  const expired = gateStatus({ visits: [], lockUntil: T - 1 }, RATE, T);
  eq([expired.locked, expired.reason, expired.remainMs], [false, 'ok', 0]);
});

check('gateStatus：封锁中即使窗口已空也仍然锁着', () => {
  // 场景：封锁 15 分钟后窗口里已经没有记录，但用户还没走完倒计时
  const status = gateStatus({ visits: [T - 100 * MIN], lockUntil: T + MIN }, RATE, T);
  eq([status.locked, status.reason, status.visits.length], [true, 'locked', 0]);
});

check('gateStatus：关闭频率封锁后永不封锁', () => {
  const visits = Array.from({ length: 50 }, () => T);
  eq(gateStatus({ visits, lockUntil: 0 }, { ...RATE, enabled: false }, T).locked, false);
});

check('recordVisit 累加访问并在窗口滑动后自然淘汰', () => {
  let state = { lockUntil: 0, visits: [] };
  for (let i = 0; i < 10; i++) state = recordVisit(state, T + i * MIN, RATE);
  eq(state.visits.length, 10, '10 次访问应全部记下');
  // 再等 31 分钟：前面 10 次都在窗口外了
  const later = T + 10 * MIN + 31 * MIN;
  const after = recordVisit(state, later, RATE);
  eq(after.visits.length, 1);
  eq(after.visits[0], later);
});

check('recordVisit 顺手清掉过期的 lockUntil', () => {
  eq(recordVisit({ lockUntil: T - 1, visits: [] }, T, RATE).lockUntil, 0);
  eq(recordVisit({ lockUntil: T + 1, visits: [] }, T, RATE).lockUntil, T + 1);
});

check('recordVisit → gateStatus 的完整剧本：第 11 次访问被封锁', () => {
  let state = { lockUntil: 0, visits: [] };
  let now = T;
  for (let i = 1; i <= 10; i++) {
    const status = gateStatus(state, RATE, now);
    eq(status.locked, false, `第 ${i} 次访问不该被封锁`);
    state = recordVisit(state, now, RATE);
    now += MIN;
  }
  const eleventh = gateStatus(state, RATE, now);
  eq([eleventh.locked, eleventh.reason], [true, 'quota'], '第 11 次访问应进封锁页');
});

check('解封后计数清零，重新给满 10 次', () => {
  const visits = Array.from({ length: 12 }, (_, i) => T - i * MIN);
  const locked = gateStatus({ visits, lockUntil: 0 }, RATE, T);
  eq(locked.locked, true);
  const cleared = unlockState();
  eq(cleared, { lockUntil: 0, visits: [] });
  eq(gateStatus(cleared, RATE, T).locked, false);
});

check('unlockState 返回的是干净对象（不共享引用）', () => {
  const a = unlockState();
  a.visits.push(T);
  eq(unlockState().visits, [], '两次调用不应共享 visits 数组');
});

check('formatCountdown 输出 mm:ss', () => {
  eq(formatCountdown(15 * MIN), '15:00');
  eq(formatCountdown(59_000), '00:59');
  eq(formatCountdown(61_000), '01:01');
  eq(formatCountdown(0), '00:00');
  eq(formatCountdown(-5), '00:00');
  eq(formatCountdown(9 * MIN + 500), '09:01', '不足一秒应向上取整');
});

check('历史长度有上限，不会无限膨胀', () => {
  let state = { lockUntil: 0, visits: [] };
  for (let i = 0; i < MAX_HISTORY + 100; i++) state = recordVisit(state, T + i, { ...RATE, windowMinutes: 100000 });
  eq(state.visits.length, MAX_HISTORY);
});

check('matchSite 找出 URL 属于哪个受管主域', () => {
  const sites = ['bilibili.com', 'zhihu.com'];
  eq(matchSite('https://www.bilibili.com/video/BV1xx', sites), 'bilibili.com');
  eq(matchSite('https://space.bilibili.com/1/dynamic', sites), 'bilibili.com');
  eq(matchSite('https://www.zhihu.com/question/1', sites), 'zhihu.com');
  eq(matchSite('https://bilibili.com.evil.com/', sites), null);
  eq(matchSite('https://evilbilibili.com/', sites), null);
  eq(matchSite('https://example.com/', sites), null);
  eq(matchSite('not-a-url', sites), null);
  eq(matchSite('https://www.bilibili.com/', []), null);
});

check('频率封锁的默认值就是"30 分钟 / 10 次 / 封锁 15 分钟 / 180 位"', () => {
  const config = normalizeConfig({});
  eq(
    [config.rateEnabled, config.rateWindowMinutes, config.rateMaxVisits, config.rateLockMinutes, config.lockCodeLength],
    [true, 30, 10, 15, 180],
  );
  eq(rateOptions(config), { enabled: true, windowMinutes: 30, maxVisits: 10, lockMinutes: 15 });
});

check('频率封锁配置被夹取到合法区间', () => {
  const config = normalizeConfig({
    rateWindowMinutes: 0,
    rateMaxVisits: 9999,
    rateLockMinutes: -3,
    lockCodeLength: 100000,
  });
  eq(
    [config.rateWindowMinutes, config.rateMaxVisits, config.rateLockMinutes, config.lockCodeLength],
    [1, 500, 1, LENGTH_MAX],
    '封锁时长下限是 1 分钟：设成 0 会变成活锁',
  );
  eq(normalizeConfig({ rateEnabled: 0 }).rateEnabled, false);
});

check('普通验证码长度上限仍是 64，不受长验证码影响', () => {
  eq(normalizeConfig({ codeLength: 999 }).codeLength, CODE_MAX);
  eq(normalizeConfig({ codeLength: 1 }).codeLength, LENGTH_MIN);
});

check('180 位长验证码能正常生成且四类齐全', () => {
  const code = generateCode(180);
  eq(code.length, 180);
  eq(inspectCode(code).valid, true, '长码也必须四类齐全');
  eq(diffCode(code, code).ok, true);
});

/* ------------------------------------ 8. 页面 id / class 静态对齐（防运行时崩溃） */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readRel = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const PAGES = [
  { html: 'challenge/challenge.html', js: ['challenge/challenge.js'] },
  { html: 'options/options.html', js: ['options/options.js'] },
  { html: 'popup/popup.html', js: ['popup/popup.js'] },
];

check('JS 里引用的 DOM id 都真实存在于对应 HTML', () => {
  for (const page of PAGES) {
    const ids = new Set([...readRel(page.html).matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
    for (const jsFile of page.js) {
      const used = [...readRel(jsFile).matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
      ok(used.length > 0, jsFile + ' 没有解析出任何 DOM 引用，检查器本身可能失效了');
      for (const id of used) {
        ok(ids.has(id), `${jsFile} 引用了 ${page.html} 里不存在的 id: #${id}`);
      }
    }
  }
});

check('验证页用到的 CSS class 都有样式定义', () => {
  const css = readRel('challenge/challenge.css');
  const defined = new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
  for (const cls of ['cell', 'ok', 'wrong', 'missing', 'extra', 'hint', 'blank', 'dead', 'shake', 'code-state', 'diff-panel', 'lock-banner', 'lock-countdown', 'lock-sub', 'long', 'mode-hint', 'kana', 'reverse']) {
    ok(defined.has(cls), 'challenge.css 缺少 .' + cls);
  }
});

check('manifest 是合法 JSON 且引用的文件都存在', () => {
  const manifest = JSON.parse(readRel('manifest.json'));
  eq(manifest.manifest_version, 3);
  ok(manifest.background.type === 'module', 'service worker 必须声明 type: module');
  ok(manifest.permissions.includes('declarativeNetRequest'));
  const refs = [
    manifest.background.service_worker,
    manifest.options_page,
    manifest.action.default_popup,
    ...Object.values(manifest.icons),
    ...manifest.web_accessible_resources.flatMap((r) => r.resources),
  ];
  for (const rel of refs) {
    readRel(rel); // 文件不存在会直接抛错
  }
  const pkg = JSON.parse(readRel('package.json'));
  eq(manifest.version, pkg.version, 'manifest.json 与 package.json 版本号应保持一致');
});

check('renderCodeItems 把汉字渲染成 <ruby> + 假名注音', () => {
  const makeEl = (tag) => ({
    tagName: tag,
    children: [],
    textContent: '',
    ownerDocument: doc, // renderCodeItems 用的是 container.ownerDocument
    appendChild(child) { this.children.push(child); },
  });
  const doc = { createElement: makeEl, createTextNode: (text) => ({ nodeType: 3, textContent: text }) };
  const container = makeEl('div');

  const items = [
    { glyph: 'し', kanji: false, romaji: 'shi', sounds: ['shi'] },
    { glyph: '世界', kanji: true, kana: 'せかい', rt: 'セカイ', romaji: 'sekai', sounds: ['se', 'ka', 'i'] },
  ];
  renderCodeItems(container, items);

  eq(container.children.length, 2);
  eq(container.children[0].textContent, 'し', '假名就是普通文本');
  const ruby = container.children[1];
  eq(ruby.tagName, 'ruby');
  eq(ruby.children[0].textContent, '世界');
  eq(ruby.children[1].tagName, 'rt');
  eq(ruby.children[1].textContent, 'セカイ', '注音必须是假名，不是罗马音');

  // 没有 rt 时退回到假名读音，绝不退回罗马音
  const fallback = makeEl('div');
  renderCodeItems(fallback, [{ glyph: '山', kanji: true, kana: 'やま', romaji: 'yama', sounds: ['ya', 'ma'] }]);
  eq(fallback.children[0].children[1].textContent, 'やま');
});

check('验证页必须把条目数组交给 showCode（否则汉字与注音会整体丢失）', () => {
  const js = readRel('challenge/challenge.js');
  ok(js.includes('showCode(codeItems || code)'), '首次渲染必须传 codeItems，传拼好的字符串会丢掉 ruby');
  ok(!/showCode\(\s*code\s*[,)]/.test(js), '不能直接把拼平的字符串传给 showCode');
  ok(js.includes('placeholderFor'), '输入框提示语必须随输入方式变化');
});

/* ------------------------------------------------------------ 汇总 */

const total = passed + failures.length;
if (failures.length) {
  console.error(`\n✗ ${failures.length}/${total} 项失败\n`);
  for (const f of failures) console.error('  ✗ ' + f.name + '\n      ' + f.message);
  process.exit(1);
}
console.log(`✓ 全部 ${total} 项断言通过`);
console.log(`  字符集规模: ${fullPool().length}（小写 26 / 大写 26 / 数字 10 / 符号 ${CHARSETS.symbol.length}）`);
console.log(`  类别: ${CLASS_ORDER.join(', ')}`);
