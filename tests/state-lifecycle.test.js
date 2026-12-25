import test from 'node:test';
import assert from 'node:assert/strict';

import {
  runtimeState,
  createDefaultBook,
  updateChapterWordCacheIncremental,
  getBookTotalWordsFast,
  saveCurrentBookDebounced,
  cancelPendingBookSave,
  flushPendingBookSave,
  pushUndoSnapshot,
  popUndoSnapshot,
  popRedoSnapshot,
  createStandardWIEntry,
  saveWorldBookData,
} from '../state.js';
import { dbGetBook, dbDeleteBook, __resetDbForTest } from '../db.js';
import { countWords } from '../utils.js';

test('O(1) 增量字数缓存与全量重算完全一致', () => {
  const book = createDefaultBook('字数测试');
  const ch = book.chapters[0];
  const s1 = '春风又绿江南岸，明月何时照我还。';
  const r1 = updateChapterWordCacheIncremental(book, ch, s1);
  assert.equal(r1.chapterWords, countWords(s1));
  assert.equal(r1.totalWords, countWords(s1));

  const s2 = s1 + '\n\n孤舟蓑笠翁，独钓寒江雪。';
  const r2 = updateChapterWordCacheIncremental(book, ch, s2);
  assert.equal(r2.chapterWords, countWords(s2));
  assert.equal(getBookTotalWordsFast(book), countWords(s2));
});

test('防抖取消与立即刷盘：删书后取消防抖绝不复活已删书籍，flush 立即落盘', async () => {
  delete globalThis.indexedDB;
  __resetDbForTest();

  const book = createDefaultBook('防抖竞态测试');
  runtimeState.currentBook = book;
  runtimeState.activeChapterId = book.chapters[0].id;
  book.chapters[0].content = '刚写好的第一段正文。';

  // 触发 650ms 防抖保存后立刻 flush，应立即写入数据库
  saveCurrentBookDebounced(650);
  await flushPendingBookSave();
  const saved = await dbGetBook(book.bookId);
  assert.equal(saved?.chapters?.[0]?.content, '刚写好的第一段正文。');

  // 再次修改后触发短防抖，随即取消防抖并删书，等待定时器时间过去后确认未复活
  book.chapters[0].content = '临删前改了一句。';
  saveCurrentBookDebounced(40);
  cancelPendingBookSave();
  await dbDeleteBook(book.bookId);
  await new Promise((r) => setTimeout(r, 80));

  const afterWait = await dbGetBook(book.bookId);
  assert.equal(afterWait, null, '取消防抖后删书绝不应被过期 timer 重新写回复活');
});

test('撤销 / 重做双栈对称且新写入清空 Redo 栈', () => {
  const book = createDefaultBook('撤销重做测试');
  const ch = book.chapters[0];
  runtimeState.undoStack = [];
  runtimeState.redoStack = [];

  ch.content = '第一版正文';
  pushUndoSnapshot(ch);
  ch.content = '第二版正文';

  const undoSnap = popUndoSnapshot(ch);
  assert.equal(undoSnap.content, '第一版正文');
  assert.equal(runtimeState.redoStack.length, 1, '执行撤销后当前状态应压入 redoStack');
  assert.equal(runtimeState.redoStack[0].content, '第二版正文');

  ch.content = undoSnap.content;
  const redoSnap = popRedoSnapshot(ch);
  assert.equal(redoSnap.content, '第二版正文');
  assert.equal(runtimeState.undoStack.length, 1, '执行重做后应重新压回 undoStack');

  // 新编辑压栈应清空 redoStack
  ch.content = redoSnap.content;
  popUndoSnapshot(ch);
  assert.equal(runtimeState.redoStack.length, 1);
  pushUndoSnapshot(ch);
  assert.equal(runtimeState.redoStack.length, 0, '新的编辑历史应清空失效的 Redo 分支');
});

test('批量写入世界书绝不调用带 DOM 副作用的 ctx.createWorldInfoEntry，且 updateWorldInfoList / saveWorldInfo 挂起时不会死等', async () => {
  const origST = globalThis.SillyTavern;
  const origFetch = globalThis.fetch;
  let sideEffectCalls = 0;
  let restEditCalls = 0;

  globalThis.SillyTavern = {
    getContext: () => ({
      worldNames: [],
      createWorldInfoEntry() {
        sideEffectCalls++;
        return { uid: 999 };
      },
      // 模拟酒馆 saveWorldInfo 永久挂起（或超时不返）
      saveWorldInfo() {
        return new Promise(() => {});
      },
      // 模拟酒馆 updateWorldInfoList 永久挂起
      updateWorldInfoList() {
        return new Promise(() => {});
      },
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    }),
  };
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/worldinfo/edit')) {
      restEditCalls++;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404 };
  };

  try {
    const wiData = { entries: {} };
    const e1 = createStandardWIEntry('测试世界书', wiData);
    const e2 = createStandardWIEntry('测试世界书', wiData);
    assert.equal(sideEffectCalls, 0, '批量建条目应纯内存构造标准结构，绝不循环触发酒馆 createWorldInfoEntry DOM 副作用');
    assert.notEqual(e1.uid, e2.uid);
    assert.equal(Object.keys(wiData.entries).length, 2);

    // 即使 saveWorldInfo 与 updateWorldInfoList 双双卡死，仍应在超时后自动回退 /api/worldinfo/edit 并迅速完成
    const ok = await Promise.race([
      saveWorldBookData('测试世界书', wiData, { timeoutMs: 40 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('saveWorldBookData 卡死超时！')), 500)),
    ]);
    assert.equal(ok, true);
    assert.equal(restEditCalls, 1, 'saveWorldInfo 挂起超时后应自动回退直连 /api/worldinfo/edit');
  } finally {
    globalThis.SillyTavern = origST;
    globalThis.fetch = origFetch;
  }
});

