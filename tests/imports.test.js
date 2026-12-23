import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listRootJsFiles() {
  return fs
    .readdirSync(ROOT_DIR)
    .filter((f) => f.endsWith('.js'))
    .sort();
}

test('所有 11 个原生 ES 模块无循环依赖且可正常加载', async () => {
  const files = listRootJsFiles();
  assert.ok(files.length >= 11);

  // 1. 检测静态 import 依赖图无环（DAG）
  const graph = new Map();
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8');
    const deps = [];
    for (const m of src.matchAll(/import[\s\S]*?from\s+['"]\.\/([^'"]+)['"]/g)) {
      deps.push(m[1]);
    }
    graph.set(f, deps);
  }

  const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
  function dfs(node, stack) {
    state.set(node, 1);
    for (const dep of graph.get(node) || []) {
      if (state.get(dep) === 1) {
        assert.fail(`检测到循环依赖: ${[...stack, node, dep].join(' -> ')}`);
      }
      if (!state.get(dep)) dfs(dep, [...stack, node]);
    }
    state.set(node, 2);
  }
  for (const f of files) {
    if (!state.get(f)) dfs(f, []);
  }

  // 2. 真实动态导入全部模块验证语法与绑定无错误
  globalThis.jQuery = () => {};
  for (const f of files) {
    await import(`../${f}`);
  }
  delete globalThis.jQuery;
});

test('跨模块引用符号均已显式导入（防 ReferenceError 遗漏导入回归）', () => {
  const files = listRootJsFiles();
  const allExports = new Map();

  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8');
    for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
      allExports.set(m[1], f);
    }
  }

  const missingReport = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8');
    // 剥离注释与普通字符串，但保留模板字符串中的 ${...} 表达式以便检查插值里的函数调用
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/'(?:\\.|[^'\\\n])*'/g, '""')
      .replace(/"(?:\\.|[^"\\\n])*"/g, '""');

    const declared = new Set();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const part of m[1].split(',')) {
        const clean = part.trim().split(/\s+as\s+/).pop().trim();
        if (clean) declared.add(clean);
      }
    }
    for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
      declared.add(m[1]);
    }

    for (const [sym, origin] of allExports.entries()) {
      if (origin === f) continue;
      if (declared.has(sym)) continue;
      const rx = new RegExp(`(?<![.\\w$])${sym}(?![\\w$])`);
      // 过滤仅作为对象属性键出现（后跟冒号）的情况
      const callOrRefRx = new RegExp(`(?<![.\\w$])${sym}(?!\\s*:)(?![\\w$])`);
      if (rx.test(stripped) && callOrRefRx.test(stripped)) {
        missingReport.push(`${f} 引用了 ${sym}（来自 ${origin}）但未导入`);
      }
    }
  }

  assert.deepEqual(missingReport, [], `发现跨模块遗漏导入：\n${missingReport.join('\n')}`);
});

test('跨模块调用非导出函数均已在本地声明或通过 Hook 注入（防 updateCommandDockModeUI 类 ReferenceError）', () => {
  const files = listRootJsFiles();
  const allTopFns = new Map();

  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8');
    for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) {
      if (!allTopFns.has(m[1])) allTopFns.set(m[1], f);
    }
  }

  const undeclared = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT_DIR, f), 'utf8');
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
      .replace(/'(?:\\.|[^'\\\n])*'/g, '""')
      .replace(/"(?:\\.|[^"\\\n])*"/g, '""');

    const localDecl = new Set();
    for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from/g)) {
      for (const part of m[1].split(',')) {
        const clean = part.trim().split(/\s+as\s+/).pop().trim();
        if (clean) localDecl.add(clean);
      }
    }
    for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) {
      localDecl.add(m[1]);
    }
    for (const m of src.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g)) {
      localDecl.add(m[1]);
    }

    for (const [fn, origin] of allTopFns.entries()) {
      if (origin === f || localDecl.has(fn)) continue;
      const callRx = new RegExp(`(?<![.\\w$])${fn}\\s*\\(`);
      if (callRx.test(stripped)) {
        undeclared.push(`${f} 调用了 ${fn}()（定义于 ${origin}）但本地未声明或注入`);
      }
    }
  }

  assert.deepEqual(undeclared, [], `发现跨模块未声明函数调用：\n${undeclared.join('\n')}`);
});
