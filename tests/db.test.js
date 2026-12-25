import test from 'node:test';
import assert from 'node:assert/strict';

import {
  openNovelDB,
  dbSaveBook,
  dbGetBook,
  dbDeleteBook,
  dbListBookMetas,
  dbCreateSnapshot,
  dbGetSnapshot,
  dbDeleteSnapshot,
  dbSaveAsset,
  dbGetAsset,
  dbDeleteAsset,
  summarizeBookMeta,
  getChunkStoreStatsForTest,
  __resetDbForTest,
} from '../db.js';

/**
 * 轻量真实行为 IndexedDB 内存模拟器（校验版本升级、单事务多仓库原子性、索引查询）
 */
function installMockIndexedDB() {
  const stores = new Map(); // storeName -> { keyPath, indexes: Map<name, field>, rows: Map<key, val> }
  let currentVersion = 0;
  const txLog = [];

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req, error: err });
      }
    });
    return req;
  }

  function makeStoreProxy(name, txState) {
    if (!txState.storeNames.includes(name)) {
      throw new Error(`Store ${name} not in transaction [${txState.storeNames.join(',')}]`);
    }
    const meta = stores.get(name);
    if (!meta) throw new Error(`Missing objectStore ${name}`);
    const track = (req) => {
      txState.pending++;
      const origSuccess = () => {
        if (--txState.pending === 0 && !txState.finished) {
          txState.finished = true;
          queueMicrotask(() => txState.tx.oncomplete?.());
        }
      };
      const origErr = (err) => {
        if (!txState.finished) {
          txState.finished = true;
          txState.tx.onerror?.(err);
        }
      };
      const wrapped = {
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        try {
          wrapped.result = req();
          wrapped.onsuccess?.({ target: wrapped });
          origSuccess();
        } catch (err) {
          wrapped.error = err;
          wrapped.onerror?.(err);
          origErr(err);
        }
      });
      return wrapped;
    };

    return {
      put(val) {
        if (txState.mode !== 'readwrite') throw new Error('ReadOnlyError');
        return track(() => {
          const cloned = structuredClone(val);
          meta.rows.set(cloned[meta.keyPath], cloned);
          return cloned[meta.keyPath];
        });
      },
      get(key) {
        return track(() => {
          const found = meta.rows.get(key);
          return found ? structuredClone(found) : undefined;
        });
      },
      getAll() {
        return track(() => [...meta.rows.values()].map((v) => structuredClone(v)));
      },
      getAllKeys() {
        return track(() => [...meta.rows.keys()]);
      },
      delete(key) {
        if (txState.mode !== 'readwrite') throw new Error('ReadOnlyError');
        return track(() => {
          meta.rows.delete(key);
          return undefined;
        });
      },
      index(idxName) {
        const field = meta.indexes.get(idxName);
        if (!field) throw new Error(`Unknown index ${idxName}`);
        return {
          getAll(keyVal) {
            return track(() =>
              [...meta.rows.values()]
                .filter((v) => v[field] === keyVal)
                .map((v) => structuredClone(v))
            );
          },
        };
      },
    };
  }

  const dbHandle = {
    get objectStoreNames() {
      return {
        contains: (name) => stores.has(name),
      };
    },
    createObjectStore(name, { keyPath }) {
      const s = { keyPath, indexes: new Map(), rows: new Map() };
      stores.set(name, s);
      return {
        createIndex(idxName, field) {
          s.indexes.set(idxName, field);
        },
      };
    },
    transaction(storeNamesArg, mode = 'readonly') {
      const storeNames = Array.isArray(storeNamesArg) ? storeNamesArg : [storeNamesArg];
      txLog.push({ storeNames: [...storeNames], mode });
      const txState = { storeNames, mode, pending: 0, finished: false, tx: null };
      const tx = {
        oncomplete: null,
        onerror: null,
        objectStore: (n) => makeStoreProxy(n, txState),
      };
      txState.tx = tx;
      return tx;
    },
  };

  globalThis.indexedDB = {
    open(_name, version) {
      const req = { result: dbHandle, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        if (version > currentVersion) {
          currentVersion = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return { stores, txLog };
}

function makeBook(bookId, title, chapterTexts) {
  return {
    bookId,
    bookTitle: title,
    linkedWorldBook: '青云界',
    volumes: [{ id: 'v1', title: '第一卷', volumeSummary: '', archivedInPrompt: true, collapsed: false }],
    chapters: chapterTexts.map((txt, idx) => ({
      id: `${bookId}_ch${idx + 1}`,
      volumeId: 'v1',
      title: `第${idx + 1}章`,
      content: txt,
      _cachedWords: txt.replace(/\s+/g, '').length,
      outline: '',
      summary: '',
      nextBeat: '',
      updatedAt: Date.now(),
    })),
    plotThreads: [],
    glossary: [],
    _cachedTotalWords: chapterTexts.join('').replace(/\s+/g, '').length,
    updatedAt: Date.now(),
  };
}

test('IndexedDB v3 升级、book_meta 轻量索引、assets 仓库与内存不双倍膨胀', async () => {
  const { stores, txLog } = installMockIndexedDB();
  __resetDbForTest();

  const db = await openNovelDB();
  assert.ok(db, '应成功打开 mock IndexedDB');
  assert.equal(db.objectStoreNames.contains('book_meta'), true, '应创建 book_meta 轻量索引仓库');
  assert.equal(db.objectStoreNames.contains('assets'), true, '应创建 assets 独立大资源仓库');

  const proseA = '剑气纵横三万里，一剑光寒十九州。'.repeat(10);
  const book = makeBook('b_meta_1', '剑来测试卷', [proseA]);
  await dbSaveBook(book);

  // 验证落盘已清除内部缓存字段且未污染 memoryFallbackBooks
  const rawSaved = stores.get('books').rows.get('b_meta_1');
  assert.equal('_cachedTotalWords' in rawSaved, false, '落盘书对象不应残留 _cachedTotalWords');
  assert.equal('_cachedWords' in rawSaved.chapters[0], false, '落盘章节不应残留 _cachedWords');

  txLog.length = 0;
  const metas = await dbListBookMetas();
  assert.equal(metas.length, 1);
  assert.equal(metas[0].bookId, 'b_meta_1');
  assert.equal(metas[0].bookTitle, '剑来测试卷');
  assert.equal(metas[0].totalWords, proseA.length);
  assert.equal(
    txLog.some((t) => t.storeNames.includes('books')),
    false,
    'dbListBookMetas 在 book_meta 命中时绝不应读取全量 books 仓库'
  );

  // assets 仓库读写删
  const bigPreset = { prompts: [{ identifier: 'p1', content: 'A'.repeat(2048) }] };
  await dbSaveAsset('uploaded_preset', bigPreset);
  const loadedAsset = await dbGetAsset('uploaded_preset');
  assert.deepEqual(loadedAsset, bigPreset);
  await dbDeleteAsset('uploaded_preset');
  assert.equal(await dbGetAsset('uploaded_preset'), null);
});

test('内容哈希去重快照透明水合与单事务原子孤儿块 GC', async () => {
  const { stores, txLog } = installMockIndexedDB();
  __resetDbForTest();
  await openNovelDB();

  const ch1Text = '沈青舟立于寒潭之畔，衣袂在夜风中猎猎作响，手中长剑微鸣不止。'.repeat(5);
  const ch2Text = '山雨欲来风满楼，黑石城北门的铁闸在雷声中缓缓落下，火把明灭。'.repeat(5);
  const book = makeBook('b_snap_1', '快照测试书', [ch1Text, ch2Text]);
  await dbSaveBook(book);

  const snap1 = await dbCreateSnapshot(book, '快照1', 10);
  // 修改第二章，第一章未改动应复用同一内容块
  book.chapters[1].content = ch2Text + '又添新段风雪夜归人，马蹄踏碎青石板。'.repeat(3);
  const snap2 = await dbCreateSnapshot(book, '快照2', 10);

  // 2 份快照共 4 个章节槽位，但仅应有 3 个去重正文块
  assert.equal(stores.get('chapter_chunks').rows.size, 3, '未改动章节应共享同一内容块');

  // 透明水合校验
  const hydrated1 = await dbGetSnapshot(snap1.snapshotId);
  assert.equal(hydrated1.payload.chapters[0].content, ch1Text);
  assert.equal(hydrated1.payload.chapters[1].content, ch2Text);
  assert.equal('_chunkHash' in hydrated1.payload.chapters[0], false);

  // 删除 snap1 后校验原子单事务 GC：snapshots 与 chapter_chunks 必须在同一 readwrite 事务中回收
  txLog.length = 0;
  await dbDeleteSnapshot(snap1.snapshotId);
  const hasAtomicGcTx = txLog.some(
    (t) =>
      t.mode === 'readwrite' &&
      t.storeNames.includes('snapshots') &&
      t.storeNames.includes('chapter_chunks')
  );
  assert.equal(hasAtomicGcTx, true, 'gcOrphanChunks 应在单笔 [snapshots, chapter_chunks] readwrite 事务中原子执行');
  assert.equal(stores.get('chapter_chunks').rows.size, 2, '删去 snap1 后其独占块应被回收，仅剩 snap2 的 2 块');

  // 删除整本书应同步清理 book_meta、snapshots 与全部孤儿块
  await dbDeleteBook('b_snap_1');
  assert.equal(stores.get('books').rows.size, 0);
  assert.equal(stores.get('book_meta').rows.size, 0);
  assert.equal(stores.get('snapshots').rows.size, 0);
  assert.equal(stores.get('chapter_chunks').rows.size, 0);
  const stats = getChunkStoreStatsForTest();
  assert.equal(stats.uniqueChunkCount, 0);
  assert.equal(stats.fallbackBookCount, 0, 'IndexedDB 模式下不应在内存 fallback 中留存整本书副本');
});

test('summarizeBookMeta 绝不因过期的 book._cachedTotalWords 返回错误 0 字（如导入新书替换 chapters 后）', () => {
  const prose = '十步杀一人，千里不留行。';
  const importedBook = {
    bookId: 'b_imp_1',
    bookTitle: '导入新书',
    volumes: [{ id: 'v1', title: '第一卷' }],
    chapters: [{ id: 'c1', volumeId: 'v1', title: '第1章', content: prose, _cachedWords: prose.length }],
    _cachedTotalWords: 0, // 模拟 createDefaultBook 后直接替换 chapters 但尚未同步 _cachedTotalWords 的场景
  };
  const meta = summarizeBookMeta(importedBook);
  assert.equal(meta.totalWords, prose.length, 'summarizeBookMeta 应以章节级字数汇总为准，绝不返回过期 0 字');
});

test('IndexedDB 触发 onblocked 或事务触发 onabort 时绝不永久挂起，能安全回退并正常返回', async () => {
  __resetDbForTest();
  const origIDB = globalThis.indexedDB;
  try {
    // 1. 模拟多标签页占用导致 indexedDB.open 触发 onblocked
    globalThis.indexedDB = {
      open() {
        const req = { onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onblocked?.(new Event('blocked')));
        return req;
      },
    };
    const db = await Promise.race([
      openNovelDB({ timeoutMs: 50 }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('openNovelDB 因 onblocked 永久挂起！')), 400)),
    ]);
    assert.equal(db, null, 'onblocked 无法打开时应安全降级回退内存模式，绝不永久死等');

    // 2. 模拟事务触发 onabort（如配额满或手机浏览器后台中止事务）
    __resetDbForTest();
    globalThis.indexedDB = {
      open() {
        const fakeDb = {
          objectStoreNames: { contains: () => true },
          transaction() {
            const tx = {
              oncomplete: null,
              onerror: null,
              onabort: null,
              objectStore: () => ({ put: () => {} }),
            };
            queueMicrotask(() => tx.onabort?.(new Event('abort')));
            return tx;
          },
        };
        const req = { result: fakeDb, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    const savedOk = await Promise.race([
      dbSaveBook({
        bookId: 'b_abort_1',
        bookTitle: '中止事务测试',
        volumes: [{ id: 'v1', title: '一卷' }],
        chapters: [{ id: 'c1', volumeId: 'v1', title: '一章', content: '正文' }],
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('dbSaveBook 因 tx.onabort 永久挂起！')), 400)),
    ]);
    assert.equal(savedOk, false, 'tx.onabort 必须立即结束 Promise 并返回 false，不可永久悬挂');
  } finally {
    globalThis.indexedDB = origIDB;
    __resetDbForTest();
  }
});

