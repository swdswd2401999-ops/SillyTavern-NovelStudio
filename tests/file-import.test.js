import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateImportableFile, copyTextToClipboard } from '../utils.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('validateImportableFile 放行常见文本/JSON/无后缀移动端文件，拦截二进制与超大文件', () => {
  assert.equal(validateImportableFile({ name: '剑来.txt', size: 1024 }, 'novel').ok, true);
  assert.equal(validateImportableFile({ name: 'chapter1.md', size: 2048 }, 'novel').ok, true);
  assert.equal(validateImportableFile({ name: 'novel_backup.json', size: 4096 }, 'novel').ok, true);
  assert.equal(validateImportableFile({ name: '微信下载无后缀小说', size: 4096 }, 'novel').ok, true);

  const epub = validateImportableFile({ name: 'test.epub', size: 4096 }, 'novel');
  assert.equal(epub.ok, false);
  assert.match(epub.reason, /epub|txt|md/i);

  const docx = validateImportableFile({ name: 'draft.docx', size: 4096 }, 'novel');
  assert.equal(docx.ok, false);

  const png = validateImportableFile({ name: 'cover.png', size: 4096 }, 'novel');
  assert.equal(png.ok, false);

  const huge = validateImportableFile({ name: 'huge.txt', size: 60 * 1024 * 1024 }, 'novel');
  assert.equal(huge.ok, false);
  assert.match(huge.reason, /过大|MB/);

  const badJsonExt = validateImportableFile({ name: 'photo.jpg', size: 1024 }, 'json');
  assert.equal(badJsonExt.ok, false);
});

test('所有文件上传控件均使用防酒馆隐藏的离屏类且不设易在移动端置灰的纯后缀 accept', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'center-modals.js'), 'utf8');
  const fileInputs = [...src.matchAll(/<input\b[^>]*type="file"[^>]*>/g)].map((m) => m[0]);

  assert.equal(fileInputs.length, 4, `应检测到 4 处文件上传 input，实际 ${fileInputs.length}`);

  for (const tag of fileInputs) {
    assert.match(
      tag,
      /class="[^"]*\bns-sr-file-input\b/,
      `文件控件必须使用 ns-sr-file-input 离屏类与自定义触发按钮配合，避免被 SillyTavern 全局 CSS 隐藏：${tag}`
    );
    assert.doesNotMatch(
      tag,
      /display\s*:\s*none/i,
      `文件控件不应内联 display:none（部分移动端 WebView 下会阻止触发选文件弹窗）：${tag}`
    );
    assert.doesNotMatch(
      tag,
      /\baccept="/i,
      `文件控件不应使用易在安卓/iOS 把 .txt/.md/.json 置灰的 accept 属性（应改由 JS 校验）：${tag}`
    );
  }
});

test('copyTextToClipboard 在非 HTTPS 局域网无 navigator.clipboard 时优雅降级 execCommand，且永不抛未捕获异常', async () => {
  const origDoc = globalThis.document;
  let copiedValue = '';
  globalThis.document = {
    body: {
      appendChild(el) {
        copiedValue = el.value;
      },
      removeChild() {},
    },
    createElement() {
      return {
        value: '',
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      };
    },
    execCommand(cmd) {
      return cmd === 'copy';
    },
  };
  try {
    // 强制模拟非安全上下文（navigator.clipboard 不可用）
    const ok = await copyTextToClipboard('测试复制全文内容', { clipboard: null });
    assert.equal(ok, true);
    assert.equal(copiedValue, '测试复制全文内容');
  } finally {
    globalThis.document = origDoc;
  }
});
