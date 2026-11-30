// 逐位比对的渲染层。验证页和离线预览页共用同一份实现，避免两处逻辑漂移。
//
// 调用方负责"先换码、再渲染"的顺序 —— 见 shared/codegen.js 里 diffCode 的安全前提。

/** 造一个格子。用 textContent 赋值，所以 `"` `<` `&` 这类字符天然安全。 */
export function cellElement(doc, ch, cls) {
  const span = doc.createElement('span');
  span.className = 'cell ' + cls;
  span.textContent = ch;
  return span;
}

/**
 * 渲染日语模式的验证码条目：汉字用 <ruby> 标注读音（rt 优先用假名注音，其次退到罗马音），
 * 假名是普通文本。全部走 createElement + textContent，不拼 innerHTML。
 */
export function renderCodeItems(container, items) {
  const doc = container.ownerDocument;
  container.textContent = '';
  for (const item of items) {
    if (!item.kanji) {
      container.appendChild(doc.createTextNode(item.glyph));
      continue;
    }
    const ruby = doc.createElement('ruby');
    ruby.appendChild(doc.createTextNode(item.glyph));
    const rt = doc.createElement('rt');
    rt.textContent = item.rt || item.kana || item.romaji;
    ruby.appendChild(rt);
    container.appendChild(ruby);
  }
}

/**
 * 把 diffCode 的结果渲染进给定容器。
 * @param {{typed: Element, expected: Element, summary?: Element, panel?: Element}} els
 * @param {ReturnType<import('./codegen.js').diffCode>} diff
 * @returns {string} 汇总文案
 */
export function renderDiffView(els, diff, { unit = '位' } = {}) {
  const doc = els.typed.ownerDocument;
  els.typed.textContent = '';
  els.expected.textContent = '';

  for (const cell of diff.cells) {
    // 第一行：用户实际敲的字符；少输的位置用 ∅ 占位。
    els.typed.appendChild(cellElement(doc, cell.left === null ? '∅' : cell.left, cell.status));
    // 第二行：只在有出入的位置给出正确字符，一致的位置留暗点保持逐格对齐。
    const reveal = cell.status === 'wrong' || cell.status === 'missing';
    els.expected.appendChild(cellElement(doc, reveal ? cell.right : '·', reveal ? 'hint' : 'blank'));
  }

  const bits = [];
  if (!diff.lengthMatches) bits.push(`你输入 ${diff.inputLength} ${unit} / 应为 ${diff.codeLength} ${unit}`);
  bits.push(`${diff.wrongCount} 处不同`);
  const summary = bits.join(' · ');

  if (els.summary) els.summary.textContent = summary;
  if (els.panel) els.panel.hidden = false;
  return summary;
}
