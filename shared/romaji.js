// 日语假名 ⇄ 罗马音。
//
// 用途：假名模式从"必须用日文输入法打假名"改成"屏幕显示假名、你输入罗马音"。
// 这样不需要任何输入法，难度也从"输入法转换开销"回到"认得假名 + 拼得出罗马音"，
// 和符号/字母模式不再差一个量级。
//
// 三个刻意的设计决定：
//   1) 比的是【音】不是【字形】：し 与 シ 的罗马音都是 shi，罗马音无法表达平/片假名之别，
//      所以平假名与片假名视为同一个音（屏幕上仍可混排，作为"看错字形"的难度来源）。
//   2) 接受常见变体拼法：si/shi、ti/chi、tu/tsu、hu/fu、ん 的 n/nn/n'。
//      否则会变成"会读但拼法不合出题人口味"的硬卡，那不是在考记忆力，是在猜实现。
//   3) 也接受直接用输入法打出真假名（有些人会顺手打出 し），两者等价。
//
// 另外一个容易踩的坑：ん + い 与 に 的罗马音串都是 "ni"。所以**不能**把输入压成一个平坦字符串
// 再比对（那样 "ni" 会被判成匹配 んい），必须按"每个假名一个音"逐位比较 token 数组。

/** 五十音清音 46 个：假名 + 规范罗马音（Hepburn 为主）。 */
const SOUND_TABLE = [
  ['あ', 'a'], ['い', 'i'], ['う', 'u'], ['え', 'e'], ['お', 'o'],
  ['か', 'ka'], ['き', 'ki'], ['く', 'ku'], ['け', 'ke'], ['こ', 'ko'],
  ['さ', 'sa'], ['し', 'shi'], ['す', 'su'], ['せ', 'se'], ['そ', 'so'],
  ['た', 'ta'], ['ち', 'chi'], ['つ', 'tsu'], ['て', 'te'], ['と', 'to'],
  ['な', 'na'], ['に', 'ni'], ['ぬ', 'nu'], ['ね', 'ne'], ['の', 'no'],
  ['は', 'ha'], ['ひ', 'hi'], ['ふ', 'fu'], ['へ', 'he'], ['ほ', 'ho'],
  ['ま', 'ma'], ['み', 'mi'], ['む', 'mu'], ['め', 'me'], ['も', 'mo'],
  ['や', 'ya'], ['ゆ', 'yu'], ['よ', 'yo'],
  ['ら', 'ra'], ['り', 'ri'], ['る', 'ru'], ['れ', 're'], ['ろ', 'ro'],
  ['わ', 'wa'], ['を', 'wo'], ['ん', 'n'],
];

/** 平假名与片假名相差固定 0x60（あ U+3042 ↔ ア U+30A2），不手抄片假名表以免打错。 */
export const KANA_OFFSET = 0x60;

/** 浊音 / 半浊音（都是单码点，可以直接当一个"字形"用）。ぢ/づ 刻意不收，避免与 じ/ず 同音歧义。 */
const DAKUTEN_TABLE = [
  ['が', 'ga'], ['ぎ', 'gi'], ['ぐ', 'gu'], ['げ', 'ge'], ['ご', 'go'],
  ['ざ', 'za'], ['じ', 'ji'], ['ず', 'zu'], ['ぜ', 'ze'], ['ぞ', 'zo'],
  ['だ', 'da'], ['で', 'de'], ['ど', 'do'],
  ['ば', 'ba'], ['び', 'bi'], ['ぶ', 'bu'], ['べ', 'be'], ['ぼ', 'bo'],
  ['ぱ', 'pa'], ['ぴ', 'pi'], ['ぷ', 'pu'], ['ぺ', 'pe'], ['ぽ', 'po'],
];

/** 拗音（两个码点算一个音，只用于汉字读音；作验证码字形会把"一格一个字形"的排版搞乱）。 */
const YOON_TABLE = [
  ['きゃ', 'kya'], ['きゅ', 'kyu'], ['きょ', 'kyo'],
  ['しゃ', 'sha'], ['しゅ', 'shu'], ['しょ', 'sho'],
  ['ちゃ', 'cha'], ['ちゅ', 'chu'], ['ちょ', 'cho'],
  ['にゃ', 'nya'], ['にゅ', 'nyu'], ['にょ', 'nyo'],
  ['ひゃ', 'hya'], ['ひゅ', 'hyu'], ['ひょ', 'hyo'],
  ['みゃ', 'mya'], ['みゅ', 'myu'], ['みょ', 'myo'],
  ['りゃ', 'rya'], ['りゅ', 'ryu'], ['りょ', 'ryo'],
  ['ぎゃ', 'gya'], ['ぎゅ', 'gyu'], ['ぎょ', 'gyo'],
  ['じゃ', 'ja'], ['じゅ', 'ju'], ['じょ', 'jo'],
  ['びゃ', 'bya'], ['びゅ', 'byu'], ['びょ', 'byo'],
  ['ぴゃ', 'pya'], ['ぴゅ', 'pyu'], ['ぴょ', 'pyo'],
];

/** 变体拼法 → 规范罗马音。nn 在解析器里单独按日文输入法语义处理（同时兼容单 n + n 行）。 */
const VARIANT_TABLE = {
  si: 'shi',
  ti: 'chi',
  tu: 'tsu',
  hu: 'fu',
  zi: 'ji',
  sya: 'sha', syu: 'shu', syo: 'sho',
  tya: 'cha', tyu: 'chu', tyo: 'cho',
  cya: 'cha', cyu: 'chu', cyo: 'cho',
  zya: 'ja', zyu: 'ju', zyo: 'jo',
  jya: 'ja', jyu: 'ju', jyo: 'jo',
  xn: 'n',
  "n'": 'n',
};

const VOWELS = 'aiueo';

/** 所有"一个字形一个码点"的假名（清音 + 浊音/半浊音），用作验证码条目的假名池。 */
const SINGLE_GLYPH_TABLE = [...SOUND_TABLE, ...DAKUTEN_TABLE];

/** 全部假名 → 规范罗马音（清音 + 浊音 + 拗音；平假名与片假名同音）。 */
export const KANA_TO_SOUND = new Map();
for (const [hiragana, sound] of [...SINGLE_GLYPH_TABLE, ...YOON_TABLE]) {
  KANA_TO_SOUND.set(hiragana, sound);
  // 片假名逐字符加 0x60（拗音是两个字符，两个都加）
  KANA_TO_SOUND.set([...hiragana].map((ch) => String.fromCodePoint(ch.codePointAt(0) + KANA_OFFSET)).join(''), sound);
}

/** 规范罗马音 → 假名（一律用平假名表示，因为音本身不区分平/片）。 */
export const SOUND_TO_KANA = new Map([...SINGLE_GLYPH_TABLE, ...YOON_TABLE].map(([hiragana, sound]) => [sound, hiragana]));

/** 输入片段（规范拼法 + 变体）→ 规范罗马音。 */
const PIECE_TO_SOUND = new Map();
for (const [, sound] of [...SINGLE_GLYPH_TABLE, ...YOON_TABLE]) PIECE_TO_SOUND.set(sound, sound);
for (const [variant, sound] of Object.entries(VARIANT_TABLE)) PIECE_TO_SOUND.set(variant, sound);

/** 最长片段长度（sha / jya / tsu）。 */
const MAX_PIECE = Math.max(...[...PIECE_TO_SOUND.keys()].map((piece) => piece.length));

/** 作验证码"字形"用的假名池：只要单码点的（清音 + 浊音），平假名与片假名都要。 */
export const KANA_POOL = [
  ...SINGLE_GLYPH_TABLE.map(([hiragana]) => hiragana),
  ...SINGLE_GLYPH_TABLE.map(([hiragana]) => String.fromCodePoint(hiragana.codePointAt(0) + KANA_OFFSET)),
].join('');

/** 按空白切分成词块：空格本身作为音节分隔边界（如 "n i" → ん + い），同时兼容弯引号。 */
function splitRomajiChunks(text) {
  return String(text ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .trim()
    .split(/[\s\u3000]+/)
    .filter(Boolean);
}

/** 单个词块在位置 index 处的确定性（非 nn 分支）解析步骤；无法解析时返回 null。 */
function nextDeterministicStep(chunk, index) {
  // 1) 直接输入的真假名：先检查两字符拗音（如 しゃ / きょう），再检查单字符假名
  const pair = chunk.slice(index, index + 2);
  if (pair.length === 2 && KANA_TO_SOUND.has(pair)) {
    return { sound: KANA_TO_SOUND.get(pair), next: index + 2 };
  }
  const ch = chunk[index];
  if (KANA_TO_SOUND.has(ch)) {
    return { sound: KANA_TO_SOUND.get(ch), next: index + 1 };
  }

  // 2) n' 显式表示 ん
  if (pair === "n'") {
    return { sound: 'n', next: index + 2 };
  }

  // 3) 常规罗马音片段（含变体拼法与 xn）
  for (let length = MAX_PIECE; length >= 1; length -= 1) {
    const piece = chunk.slice(index, index + length);
    if (piece.length < length) continue;
    if (PIECE_TO_SOUND.has(piece)) {
      return { sound: PIECE_TO_SOUND.get(piece), next: index + length };
    }
  }

  // 4) 单个 n：末尾或后面不接元音/y 时成 ん；若后接 y（如输入到 "ny"）则留作未完成尾巴
  if (ch === 'n') {
    const next = chunk[index + 1];
    if (next === undefined || (!VOWELS.includes(next) && next !== 'y')) {
      return { sound: 'n', next: index + 1 };
    }
  }

  return null;
}

/** 默认（日文输入法语义）解析单个词块：nn 直接作一个 ん（如 nni → んい，nnya → んや）。 */
function parseChunkDefault(chunk) {
  const tokens = [];
  let index = 0;
  while (index < chunk.length) {
    if (chunk[index] === 'n' && chunk[index + 1] === 'n') {
      tokens.push('n');
      index += 2;
      continue;
    }
    const step = nextDeterministicStep(chunk, index);
    if (!step) return { tokens, pending: chunk.slice(index) };
    tokens.push(step.sound);
    index = step.next;
  }
  return { tokens, pending: '' };
}

/**
 * 把用户输入解析成"每个假名一个音"的 token 数组（遵循日文输入法习惯）。
 *   - 空格可作为音节分隔（"n i" → ん + い）
 *   - nn 直接作 ん（"nni" → ん + い，"nnya" → ん + や，"jikann" → じ + か + ん）
 *   - n' 与 xn 同样支持
 * @returns {{tokens: string[], pending: string, kana: string}}
 */
export function parseRomaji(text) {
  const chunks = splitRomajiChunks(text);
  const tokens = [];
  for (let c = 0; c < chunks.length; c += 1) {
    const res = parseChunkDefault(chunks[c]);
    tokens.push(...res.tokens);
    if (res.pending) {
      const tail = [res.pending, ...chunks.slice(c + 1)].join(' ');
      return { tokens, pending: tail, kana: tokensToKana(tokens) };
    }
  }
  return { tokens, pending: '', kana: tokensToKana(tokens) };
}

/**
 * 面向已知期望音序列的消歧解析：
 * 罗马音里唯一存在多义切分的是 "nn" —— 既可能是输入法习惯的一个 ん（nni = んい，nne = んえ，nnka = んか），
 * 也可能是单 n 后接 n 行/另一个 ん（nni = んに，nne = んね，nn = んん）。
 * 通过小型记忆化 DP 在 nn 处择优对齐，保证两种自然打法都直接通过，无需再强迫输入撇号 '。
 */
function parseRomajiForExpected(text, expected) {
  const chunks = splitRomajiChunks(text);
  if (!chunks.length) return { tokens: [], pending: '' };

  const memo = new Map();

  function finishDefault(chunkIdx, charPos, soundPos) {
    const tokens = [];
    let pending = '';
    const first = parseChunkDefault(chunks[chunkIdx].slice(charPos));
    tokens.push(...first.tokens);
    if (first.pending) {
      pending = [first.pending, ...chunks.slice(chunkIdx + 1)].join(' ');
    } else {
      for (let c = chunkIdx + 1; c < chunks.length; c += 1) {
        const res = parseChunkDefault(chunks[c]);
        tokens.push(...res.tokens);
        if (res.pending) {
          pending = [res.pending, ...chunks.slice(c + 1)].join(' ');
          break;
        }
      }
    }
    let cost = pending ? 1 : 0;
    const total = Math.max(soundPos + tokens.length, expected.length);
    for (let k = soundPos; k < total; k += 1) {
      const tIdx = k - soundPos;
      const got = tIdx < tokens.length ? tokens[tIdx] : null;
      const exp = k < expected.length ? expected[k] : null;
      if (got !== exp) cost += 1;
    }
    return { cost, tokens, pending };
  }

  function solve(chunkIdx, charPos, soundPos) {
    if (chunkIdx >= chunks.length) {
      return { cost: Math.max(0, expected.length - soundPos), tokens: [], pending: '' };
    }
    const chunk = chunks[chunkIdx];
    if (charPos >= chunk.length) {
      return solve(chunkIdx + 1, 0, soundPos);
    }
    if (soundPos >= expected.length) {
      return finishDefault(chunkIdx, charPos, soundPos);
    }

    const key = `${chunkIdx}:${charPos}:${soundPos}`;
    if (memo.has(key)) return memo.get(key);

    let best;
    if (chunk[charPos] === 'n' && chunk[charPos + 1] === 'n') {
      const stepCost = expected[soundPos] === 'n' ? 0 : 1;
      // 分支 A（优先）：nn 作为单个 ん（输入法习惯：nni → んい、nne → んえ、nnka → んか）
      const subA = solve(chunkIdx, charPos + 2, soundPos + 1);
      const candA = { cost: stepCost + subA.cost, tokens: ['n', ...subA.tokens], pending: subA.pending };
      // 分支 B：前一个 n 作为 ん，后一个 n 留给后续 n 行或下一个 ん（nne → んね、nni → んに、nn → んん）
      const subB = solve(chunkIdx, charPos + 1, soundPos + 1);
      const candB = { cost: stepCost + subB.cost, tokens: ['n', ...subB.tokens], pending: subB.pending };
      best = candB.cost < candA.cost ? candB : candA;
    } else {
      const step = nextDeterministicStep(chunk, charPos);
      if (!step) {
        const pending = [chunk.slice(charPos), ...chunks.slice(chunkIdx + 1)].join(' ');
        best = { cost: Math.max(0, expected.length - soundPos) + 1, tokens: [], pending };
      } else {
        const stepCost = expected[soundPos] === step.sound ? 0 : 1;
        const sub = solve(chunkIdx, step.next, soundPos + 1);
        best = { cost: stepCost + sub.cost, tokens: [step.sound, ...sub.tokens], pending: sub.pending };
      }
    }

    memo.set(key, best);
    return best;
  }

  const res = solve(0, 0, 0);
  return { tokens: res.tokens, pending: res.pending };
}

export function tokensToKana(tokens) {
  return tokens.map((sound) => SOUND_TO_KANA.get(sound) || '?').join('');
}

/**
 * 把假名字串拆成音序列。
 * 需要两位前瞻：拗音（きゃ / しゅ / ちょ）是两个码点算一个音。
 * 认不出来的字符（例如促音 っ、长音 ー）给空串占位 —— 它们不在词库里，出现就是 bug，测试会挡住。
 */
export function romajiSounds(kanaText) {
  const chars = [...String(kanaText)];
  const sounds = [];
  let i = 0;
  while (i < chars.length) {
    const pair = chars[i] + (chars[i + 1] || '');
    if (KANA_TO_SOUND.has(pair)) {
      sounds.push(KANA_TO_SOUND.get(pair));
      i += 2;
      continue;
    }
    sounds.push(KANA_TO_SOUND.get(chars[i]) || '');
    i += 1;
  }
  return sounds;
}

/**
 * 把音序列拼成规范罗马音串（遵循日文输入法习惯，不需要撇号 '）。
 * 规则：ん 后面接元音、y 或 n 开头的音时写作 nn：
 *   - んい → "nni"
 *   - んや → "nnya"
 *   - んね → "nnne"
 *   - んん → "nnn"
 */
export function joinSounds(sounds) {
  let out = '';
  for (let i = 0; i < sounds.length; i += 1) {
    out += sounds[i];
    const next = sounds[i + 1] || '';
    if (sounds[i] === 'n' && next && (VOWELS.includes(next[0]) || next[0] === 'y' || next[0] === 'n')) {
      out += 'n';
    }
  }
  return out;
}

/** 一个假名验证码对应的规范罗马音串。 */
export function canonicalRomaji(kanaCode) {
  return joinSounds(romajiSounds(kanaCode));
}

/** 一个假名验证码对应的规范罗马音串有多长（仅用于显示"约需敲几个字母"）。 */
export function romajiLengthOf(kanaCode) {
  return canonicalRomaji(kanaCode).length;
}

/* ------------------------------------------------------------ 带读音的汉字 */

/**
 * 汉字 → 假名读音。
 * 现在允许浊音/半浊音/拗音（じかん、しゃしん、きょうしつ 都行）—— 更接近真实日语，也更难。
 * 仍然不收促音 っ 和长音 ー：它们的罗马音是"延长前一个音/重复后一个辅音"，没法当成独立一音来比对。
 * 读音一律用平假名写，罗马音由 canonicalRomaji 推导，只有一处事实来源。
 */
const KANJI_TABLE = [
  ['山', 'やま'], ['川', 'かわ'], ['空', 'そら'], ['海', 'うみ'], ['花', 'はな'],
  ['雨', 'あめ'], ['雪', 'ゆき'], ['星', 'ほし'], ['月', 'つき'], ['火', 'ひ'],
  ['木', 'き'], ['石', 'いし'], ['犬', 'いぬ'], ['猫', 'ねこ'], ['鳥', 'とり'],
  ['魚', 'さかな'], ['虫', 'むし'], ['森', 'もり'], ['林', 'はやし'], ['秋', 'あき'],
  ['夏', 'なつ'], ['春', 'はる'], ['冬', 'ふゆ'], ['朝', 'あさ'], ['夜', 'よる'],
  ['道', 'みち'], ['草', 'くさ'], ['葉', 'は'], ['音', 'おと'], ['手', 'て'],
  ['足', 'あし'], ['目', 'め'], ['耳', 'みみ'], ['口', 'くち'], ['顔', 'かお'],
  ['心', 'こころ'], ['名前', 'なまえ'], ['世界', 'せかい'], ['日本', 'にほん'], ['一', 'いち'],
  ['二', 'に'], ['三', 'さん'], ['四', 'し'], ['六', 'ろく'], ['七', 'しち'],
  ['八', 'はち'], ['千', 'せん'], ['万', 'まん'], ['北', 'きた'], ['南', 'みなみ'],
  ['東', 'ひがし'], ['西', 'にし'], ['上', 'うえ'], ['下', 'した'], ['中', 'なか'],
  ['外', 'そと'], ['前', 'まえ'], ['後', 'あと'], ['左', 'ひだり'], ['先生', 'せんせい'],
  ['毎日', 'まいにち'], ['今朝', 'けさ'], ['明日', 'あした'], ['声', 'こえ'], ['色', 'いろ'],
  ['光', 'ひかり'], ['雲', 'くも'], ['池', 'いけ'], ['岩', 'いわ'], ['島', 'しま'],
  ['谷', 'たに'], ['港', 'みなと'], ['船', 'ふね'], ['車', 'くるま'], ['町', 'まち'],
  // ---- 以下是带浊音 / 半浊音 / 拗音的常用词 ----
  ['時間', 'じかん'], ['会社', 'かいしゃ'], ['写真', 'しゃしん'], ['電車', 'でんしゃ'], ['電話', 'でんわ'],
  ['元気', 'げんき'], ['天気', 'てんき'], ['病気', 'びょうき'], ['友達', 'ともだち'], ['家族', 'かぞく'],
  ['部屋', 'へや'], ['料理', 'りょうり'], ['旅行', 'りょこう'], ['地図', 'ちず'], ['音楽', 'おんがく'],
  ['銀行', 'ぎんこう'], ['病院', 'びょういん'], ['教室', 'きょうしつ'], ['公園', 'こうえん'], ['図書館', 'としょかん'],
  ['交番', 'こうばん'], ['葉書', 'はがき'], ['封筒', 'ふうとう'], ['財布', 'さいふ'], ['眼鏡', 'めがね'],
  ['帽子', 'ぼうし'], ['靴', 'くつ'], ['傘', 'かさ'], ['皿', 'さら'], ['箸', 'はし'],
  ['布団', 'ふとん'], ['台所', 'だいどころ'], ['冷蔵庫', 'れいぞうこ'], ['牛肉', 'ぎゅうにく'], ['野菜', 'やさい'],
  ['果物', 'くだもの'], ['味噌', 'みそ'], ['砂糖', 'さとう'], ['弁当', 'べんとう'], ['飲物', 'のみもの'],
  ['菓子', 'かし'], ['時計', 'とけい'], ['鍵', 'かぎ'], ['鏡', 'かがみ'], ['糸', 'いと'],
  ['針', 'はり'], ['箱', 'はこ'], ['袋', 'ふくろ'], ['椅子', 'いす'], ['机', 'つくえ'],
  ['窓', 'まど'], ['屋根', 'やね'], ['壁', 'かべ'], ['庭', 'にわ'], ['門', 'もん'],
  ['橋', 'はし'], ['風', 'かぜ'], ['村', 'むら'], ['駅', 'えき'], ['店', 'みせ'],
  ['米', 'こめ'], ['塩', 'しお'], ['肉', 'にく'], ['豆', 'まめ'], ['力', 'ちから'],
];

/** 汉字条目：字形、假名读音、规范罗马音、音序列（供逐位比对）。 */
export const KANJI_WORDS = KANJI_TABLE.map(([glyph, kana]) => ({
  glyph,
  kanji: true,
  kana,
  romaji: canonicalRomaji(kana),
  sounds: romajiSounds(kana),
}));

/** 假名条目的罗马音（用于显示与朗读）。 */
export function kanaRomaji(kana) {
  return KANA_TO_SOUND.get(kana) || '';
}

/** 平假名 ⇄ 片假名（同音换字形）。 */
export function toKatakana(kana) {
  return String.fromCodePoint(kana.codePointAt(0) + KANA_OFFSET);
}

export function toHiragana(kana) {
  return String.fromCodePoint(kana.codePointAt(0) - KANA_OFFSET);
}

/** 整串读音转片假名（逐字符 +0x60，拗音 しゃ→シャ 会自然跟着转）。 */
export function kanaToKatakana(text) {
  return [...String(text)]
    .map((ch) => {
      const code = ch.codePointAt(0);
      // 只转平假名区间，标点/其他字符原样保留
      return code >= 0x3041 && code <= 0x3096 ? String.fromCodePoint(code + KANA_OFFSET) : ch;
    })
    .join('');
}

/** 该假名是不是片假名。 */
export function isKatakana(kana) {
  return kana.codePointAt(0) >= 0x30a1 && kana.codePointAt(0) <= 0x30f6;
}

/**
 * 逐位比对（单位是"音"，不是字母），输入是**期望的音序列**。
 * 汉字条目展开成它的读音音序列，所以混入汉字之后这套逻辑完全不用改。
 * 返回结构与 codegen.diffCode 兼容，可以直接交给 renderDiffView 渲染。
 */
export function romajiDiffSounds(typed, expectedSounds) {
  const expected = (expectedSounds || []).map((sound) => sound);
  const { tokens, pending } = parseRomajiForExpected(typed, expected);

  const total = Math.max(tokens.length, expected.length);
  const cells = [];
  for (let i = 0; i < total; i += 1) {
    const typedSound = i < tokens.length ? tokens[i] : null;
    const expectedSound = i < expected.length ? expected[i] : null;
    let status = 'ok';
    if (typedSound === null) status = 'missing';
    else if (expectedSound === null) status = 'extra';
    else if (typedSound !== expectedSound) status = 'wrong';

    cells.push({
      index: i,
      position: i + 1,
      left: typedSound === null ? null : SOUND_TO_KANA.get(typedSound) || '?',
      right: expectedSound === null ? null : SOUND_TO_KANA.get(expectedSound) || expectedSound,
      leftSound: typedSound,
      rightSound: expectedSound,
      status,
    });
  }

  const wrongCells = cells.filter((cell) => cell.status !== 'ok');
  return {
    cells,
    ok: cells.length > 0 && wrongCells.length === 0 && !pending,
    pending,
    inputCount: tokens.length,
    expectedCount: expected.length,
    lengthMatches: tokens.length === expected.length,
    wrongCount: wrongCells.length,
    wrongPositions: wrongCells.map((cell) => cell.position),
    inputLength: tokens.length,
    codeLength: expected.length,
  };
}

/** 逐位比对：输入是假名串（会先展开成音序列）。 */
export function romajiDiff(typed, kanaCode) {
  return romajiDiffSounds(typed, romajiSounds(kanaCode));
}

/** 判断是否通过。与 romajiDiff 用同一份逻辑，避免"界面全绿却过不去"。 */
export function romajiMatches(typed, kanaCode) {
  return romajiDiff(typed, kanaCode).ok;
}

export function romajiMatchesSounds(typed, expectedSounds) {
  return romajiDiffSounds(typed, expectedSounds).ok;
}

/**
 * 统计用户已输入的有效音节数（绝不校验对错，防止在提交前泄露逐位正确性）。
 */
export function typedSoundCount(typed) {
  return parseRomaji(typed).tokens.length;
}

/**
 * 按音节数量换算已输入到的条目数（不校验对错，仅按数量推进）。
 */
export function completedItems(typed, items) {
  const count = typedSoundCount(typed);
  let cursor = 0;
  let done = 0;
  for (const item of items) {
    const size = item.sounds.length;
    if (cursor + size > count) break;
    cursor += size;
    done += 1;
  }
  return done;
}
