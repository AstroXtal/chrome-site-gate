// 极简断言工具：test/run.mjs（纯函数）与 test/sw.test.mjs（service worker 集成）共用。
export const state = { passed: 0, failures: [] };

export function check(name, fn) {
  try {
    fn();
    state.passed++;
  } catch (err) {
    state.failures.push({ name, message: err && err.message ? err.message : String(err) });
  }
}

export async function checkAsync(name, fn) {
  try {
    await fn();
    state.passed++;
  } catch (err) {
    state.failures.push({ name, message: err && err.message ? err.message : String(err) });
  }
}

export function eq(actual, expected, label = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label} 期望 ${b}，实际 ${a}`);
}

export function ok(value, label = '断言失败') {
  if (!value) throw new Error(label);
}

/** 打印结果；有失败则退出码 1。 */
export function report(title = '') {
  const total = state.passed + state.failures.length;
  if (state.failures.length) {
    console.error(`\n✗ ${state.failures.length}/${total} 项失败${title ? ' · ' + title : ''}\n`);
    for (const failure of state.failures) {
      console.error('  ✗ ' + failure.name + '\n      ' + failure.message);
    }
    process.exit(1);
  }
  console.log(`✓ ${title ? title + '：' : ''}全部 ${total} 项断言通过`);
}
