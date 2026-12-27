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
  savePendingReviewDraft,
  loadPendingReviewDraft,
  clearPendingReviewDraft,
  uploadBookToTavernServer,
  downloadBookFromTavernServer,
  listCloudSyncedBooks,
} from '../state.js';
import { dbGetBook, dbSaveBook, dbDeleteBook, dbListSnapshots, __resetDbForTest } from '../db.js';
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

test('未采纳续写草稿本地防丢缓存：支持跨刷新恢复、按书隔离与采纳/放弃后清除', () => {
  const store = new Map();
  const origLS = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  try {
    const saved = savePendingReviewDraft('book_alpha', {
      active: true,
      isStreaming: false,
      mode: 'continue',
      chapterId: 'ch_1',
      candidates: [
        { text: '第一版续写正文内容。', regexHits: 1, glossaryFixes: 0 },
        { text: '第二版改意见重抽后的正文内容。', regexHits: 0, glossaryFixes: 2 },
      ],
      activeCandidateIdx: 1,
    });
    assert.equal(saved, true);

    assert.equal(loadPendingReviewDraft('book_other'), null, '其他书籍不应误读本书草稿');
    const restored = loadPendingReviewDraft('book_alpha');
    assert.ok(restored);
    assert.equal(restored.candidates.length, 2);
    assert.equal(restored.activeCandidateIdx, 1);
    assert.equal(restored.candidates[1].text, '第二版改意见重抽后的正文内容。');

    clearPendingReviewDraft();
    assert.equal(loadPendingReviewDraft('book_alpha'), null, '清除后应彻底清空缓存');
  } finally {
    globalThis.localStorage = origLS;
  }
});

test('手机 ↔ 电脑酒馆服务端云同步：完整工程 UTF-8 Base64 上传、跨端索引登记与拉取覆盖前自动留快照', async () => {
  __resetDbForTest();
  const origST = globalThis.SillyTavern;
  const origFetch = globalThis.fetch;
  const serverFiles = new Map();
  const extSettings = { novel_studio: { cloudSyncIndex: {} } };

  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: extSettings,
      saveSettingsDebounced() {},
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    }),
  };

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/api/files/upload')) {
      const body = JSON.parse(init.body);
      const decoded = Buffer.from(body.data, 'base64').toString('utf8');
      const path = `/user/files/${body.name}`;
      serverFiles.set(path, decoded);
      return { ok: true, status: 200, json: async () => ({ path }) };
    }
    const cleanPath = u.split('?')[0];
    if (serverFiles.has(cleanPath)) {
      return { ok: true, status: 200, text: async () => serverFiles.get(cleanPath) };
    }
    return { ok: false, status: 404, text: async () => '' };
  };

  try {
    const book = createDefaultBook('跨端同步测试小说', '测试世界书');
    book.chapters[0].content = '云端最新正文：风雪夜归人，推门见故友。';
    book.chapters[0].summary = '主角风雪夜归，重逢故友。';
    book.characterCards.push({ id: 'c1', name: '沈青舟', role: '主角', state: '刚抵客栈', relations: '' });

    // 先在本地写一版旧正文以验证拉取覆盖前自动留保护快照
    const olderLocal = createDefaultBook('跨端同步测试小说', '测试世界书');
    olderLocal.bookId = book.bookId;
    olderLocal.chapters[0].content = '本地旧版本正文。';
    await dbSaveBook(olderLocal);

    const meta = await uploadBookToTavernServer(book);
    assert.equal(meta.bookId, book.bookId);
    assert.match(meta.serverPath, /^\/user\/files\/novel_studio_sync_/);
    assert.equal(listCloudSyncedBooks().length, 1);

    const pulled = await downloadBookFromTavernServer(book.bookId);
    assert.equal(pulled.chapters[0].content, '云端最新正文：风雪夜归人，推门见故友。');
    assert.equal(pulled.chapters[0].summary, '主角风雪夜归，重逢故友。');
    assert.equal(pulled.characterCards[0].name, '沈青舟');

    const snaps = await dbListSnapshots(book.bookId);
    assert.ok(snaps.some((s) => /云端拉取覆盖前/.test(s.reason)), '覆盖本地已有书籍前必须自动留存保护快照');
  } finally {
    globalThis.SillyTavern = origST;
    globalThis.fetch = origFetch;
  }
});

