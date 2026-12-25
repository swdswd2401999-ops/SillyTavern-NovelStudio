/**
 * SillyTavern - Novel Studio 本地持久化与内容寻址去重快照引擎 (db.js v2.2.0)
 * 核心升级：
 * 1. IndexedDB v3 新增 book_meta 轻量书架元数据索引与 assets 大体积扩展资源库（本地预设/正则包外置，不再膨胀酒馆 settings.json）；
 * 2. dbSaveBook 采用零 JSON 往返结构化浅拷贝，仅在无 IndexedDB 环境下使用内存回退池，彻底消除双倍内存占用与主线程序列化卡顿；
 * 3. gcOrphanChunks 合并为单笔 [snapshots, chapter_chunks] readwrite 原子事务，根除多标签页并发快照回收竞态；
 * 4. 保留 chapter_chunks 内容哈希去重存储与旧版内联快照透明水合，100% 向下兼容 v1.x / v2.0 / v2.1 数据。
 */

const DB_NAME = 'SillyTavern_NovelStudio_DB';
const DB_VERSION = 3;
const STORE_BOOKS = 'books';
const STORE_BOOK_META = 'book_meta';
const STORE_SNAPSHOTS = 'snapshots';
const STORE_CHUNKS = 'chapter_chunks';
const STORE_ASSETS = 'assets';

// 超过该字符长度的章节正文启用内容哈希去重块存储
const DEDUP_MIN_CHARS = 64;

let dbPromise = null;
const memoryFallbackBooks = new Map();
const memoryFallbackBookMeta = new Map();
const memoryFallbackSnapshots = new Map();
const memoryFallbackChunks = new Map();
const memoryFallbackAssets = new Map();

export function __resetDbForTest() {
  dbPromise = null;
  memoryFallbackBooks.clear();
  memoryFallbackBookMeta.clear();
  memoryFallbackSnapshots.clear();
  memoryFallbackChunks.clear();
  memoryFallbackAssets.clear();
}

export function openNovelDB(options = {}) {
  if (dbPromise) return dbPromise;
  if (!globalThis.indexedDB) {
    return Promise.resolve(null);
  }

  const timeoutMs = Math.max(30, Number(options?.timeoutMs) || 6000);
  dbPromise = new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timerId !== null) clearTimeout(timerId);
      if (!val) dbPromise = null;
      resolve(val);
    };

    timerId = setTimeout(() => {
      console.warn('[NovelStudio] IndexedDB 打开超时，已降级回退至内存存储防止卡死');
      finish(null);
    }, timeoutMs);

    try {
      const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_BOOKS)) {
          db.createObjectStore(STORE_BOOKS, { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains(STORE_BOOK_META)) {
          db.createObjectStore(STORE_BOOK_META, { keyPath: 'bookId' });
        }
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          const snapStore = db.createObjectStore(STORE_SNAPSHOTS, { keyPath: 'snapshotId' });
          snapStore.createIndex('by_book', 'bookId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          db.createObjectStore(STORE_CHUNKS, { keyPath: 'hash' });
        }
        if (!db.objectStoreNames.contains(STORE_ASSETS)) {
          db.createObjectStore(STORE_ASSETS, { keyPath: 'key' });
        }
      };
      req.onblocked = () => {
        console.warn('[NovelStudio] IndexedDB 被其他标签页占用 (onblocked)，已降级回退防止永久卡死');
        finish(null);
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db && typeof db === 'object') {
          db.onversionchange = () => {
            try {
              db.close?.();
            } catch {
              // ignore
            }
            dbPromise = null;
          };
          db.onclose = () => {
            dbPromise = null;
          };
        }
        finish(db);
      };
      req.onerror = (err) => {
        console.warn('[NovelStudio] IndexedDB 打开失败，已切换至内存与扩展配置回退存储:', err);
        finish(null);
      };
    } catch (err) {
      console.warn('[NovelStudio] IndexedDB 不可用:', err);
      finish(null);
    }
  });
  return dbPromise;
}

function fastCloneValue(obj) {
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(obj);
    } catch {
      // fallback below
    }
  }
  return JSON.parse(JSON.stringify(obj));
}

/**
 * 零 JSON 往返构造干净的落盘书籍对象：
 * 字符串在 JS 中不可变，章节正文直接按引用拷贝即可安全隔离后续原地修改，同时剔除运行时字数缓存字段。
 */
function cloneBookForStorage(book) {
  const { _cachedTotalWords, ...restBook } = book;
  return {
    ...restBook,
    voiceProfile: book.voiceProfile ? { ...book.voiceProfile } : null,
    wiOverrides: book.wiOverrides
      ? {
          pinnedIds: Array.isArray(book.wiOverrides.pinnedIds) ? [...book.wiOverrides.pinnedIds] : [],
          mutedIds: Array.isArray(book.wiOverrides.mutedIds) ? [...book.wiOverrides.mutedIds] : [],
        }
      : { pinnedIds: [], mutedIds: [] },
    glossary: Array.isArray(book.glossary)
      ? book.glossary.map((g) => ({
          ...g,
          variants: Array.isArray(g.variants) ? [...g.variants] : [],
          aliasesAllowed: Array.isArray(g.aliasesAllowed) ? [...g.aliasesAllowed] : [],
        }))
      : [],
    plotThreads: Array.isArray(book.plotThreads) ? book.plotThreads.map((t) => ({ ...t })) : [],
    characterCards: Array.isArray(book.characterCards) ? book.characterCards.map((c) => ({ ...c })) : [],
    ingestPool: Array.isArray(book.ingestPool)
      ? book.ingestPool.map((w) => ({
          ...w,
          keys: Array.isArray(w.keys) ? [...w.keys] : [],
          sourceChapters: Array.isArray(w.sourceChapters) ? [...w.sourceChapters] : [],
        }))
      : [],
    forkOrigin: book.forkOrigin ? { ...book.forkOrigin } : null,
    volumes: Array.isArray(book.volumes) ? book.volumes.map((v) => ({ ...v })) : [],
    chapters: Array.isArray(book.chapters)
      ? book.chapters.map((ch) => {
          const { _cachedWords, ...restCh } = ch;
          return {
            ...restCh,
            beats: Array.isArray(ch.beats) ? ch.beats.map((b) => ({ ...b })) : [],
          };
        })
      : [],
  };
}

function countPlainWords(text) {
  if (!text) return 0;
  return String(text).replace(/\s+/g, '').length;
}

/**
 * 双通道 FNV-1a 64-bit 级别低碰撞内容指纹（结合精确长度避免哈希冲突）
 */
export function hashChapterContent(text) {
  const str = String(text ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `chk_${str.length}_${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

/**
 * 将快照中的章节大段正文剥离为去重块列表，返回瘦身后的 payload 与待写入 chunks
 */
export function dehydrateBookForSnapshot(book) {
  const payload = cloneBookForStorage(book);
  const chunksToStore = new Map(); // hash -> text

  if (Array.isArray(payload?.chapters)) {
    for (const ch of payload.chapters) {
      const prose = String(ch?.content || '');
      if (prose.length >= DEDUP_MIN_CHARS) {
        const hash = hashChapterContent(prose);
        chunksToStore.set(hash, prose);
        ch._chunkHash = hash;
        ch.content = '';
      }
    }
  }
  return { payload, chunksToStore };
}

/**
 * 将瘦身快照还原为完整书籍对象（自动兼容 v1.x/v2.0 未去重的旧版内联快照）
 */
async function hydrateSnapshotRecord(snapRecord, db) {
  if (!snapRecord || !snapRecord.payload) return snapRecord;
  const hydrated = fastCloneValue(snapRecord);
  const chapters = Array.isArray(hydrated.payload?.chapters) ? hydrated.payload.chapters : [];
  const neededHashes = [...new Set(chapters.map((c) => c?._chunkHash).filter(Boolean))];
  if (neededHashes.length === 0) {
    return hydrated;
  }

  const chunkMap = new Map();
  if (!db) {
    for (const h of neededHashes) {
      if (memoryFallbackChunks.has(h)) {
        chunkMap.set(h, memoryFallbackChunks.get(h));
      }
    }
  }

  const missingHashes = neededHashes.filter((h) => !chunkMap.has(h));
  if (db && missingHashes.length > 0 && db.objectStoreNames.contains(STORE_CHUNKS)) {
    await new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      const tx = db.transaction(STORE_CHUNKS, 'readonly');
      tx.onabort = () => done(false);
      tx.onerror = () => done(false);
      const store = tx.objectStore(STORE_CHUNKS);
      let pending = missingHashes.length;
      for (const h of missingHashes) {
        const req = store.get(h);
        req.onsuccess = () => {
          if (req.result && typeof req.result.text === 'string') {
            chunkMap.set(h, req.result.text);
          }
          if (--pending === 0) done(true);
        };
        req.onerror = () => {
          if (--pending === 0) done(false);
        };
      }
    });
  }

  for (const ch of chapters) {
    if (ch._chunkHash) {
      ch.content = chunkMap.get(ch._chunkHash) ?? ch.content ?? '';
      delete ch._chunkHash;
    }
  }
  return hydrated;
}

/**
 * 原子回收不再被任何快照引用的孤儿正文块：
 * 在单笔 [snapshots, chapter_chunks] readwrite 事务中完成扫描与删除，杜绝并发快照写漏删或误删竞态。
 */
async function gcOrphanChunks(db) {
  const referencedHashes = new Set();

  for (const snap of memoryFallbackSnapshots.values()) {
    for (const ch of snap?.payload?.chapters || []) {
      if (ch?._chunkHash) referencedHashes.add(ch._chunkHash);
    }
  }

  if (db && db.objectStoreNames.contains(STORE_SNAPSHOTS) && db.objectStoreNames.contains(STORE_CHUNKS)) {
    await new Promise((resolve) => {
      const tx = db.transaction([STORE_SNAPSHOTS, STORE_CHUNKS], 'readwrite');
      const snapStore = tx.objectStore(STORE_SNAPSHOTS);
      const chunkStore = tx.objectStore(STORE_CHUNKS);

      const allSnapsReq = snapStore.getAll();
      allSnapsReq.onsuccess = () => {
        const allDbSnaps = Array.isArray(allSnapsReq.result) ? allSnapsReq.result : [];
        for (const snap of allDbSnaps) {
          for (const ch of snap?.payload?.chapters || []) {
            if (ch?._chunkHash) referencedHashes.add(ch._chunkHash);
          }
        }
        const keysReq = chunkStore.getAllKeys();
        keysReq.onsuccess = () => {
          const allKeys = Array.isArray(keysReq.result) ? keysReq.result : [];
          for (const key of allKeys) {
            if (!referencedHashes.has(key)) {
              chunkStore.delete(key);
            }
          }
        };
      };

      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  }

  for (const key of [...memoryFallbackChunks.keys()]) {
    if (!referencedHashes.has(key)) {
      memoryFallbackChunks.delete(key);
    }
  }
}

export function getChunkStoreStatsForTest() {
  return {
    uniqueChunkCount: memoryFallbackChunks.size,
    snapshotCount: memoryFallbackSnapshots.size,
    fallbackBookCount: memoryFallbackBooks.size,
    fallbackMetaCount: memoryFallbackBookMeta.size,
  };
}

export function summarizeBookMeta(book) {
  // 若传入的已是预汇总的元数据记录，直接规范化返回
  if (book && !Array.isArray(book.chapters) && typeof book.chapterCount === 'number') {
    return {
      bookId: book.bookId,
      bookTitle: book.bookTitle || '未命名小说',
      linkedWorldBook: book.linkedWorldBook || '',
      volumeCount: book.volumeCount || 1,
      chapterCount: book.chapterCount || 0,
      activeThreadCount: book.activeThreadCount || 0,
      glossaryCount: book.glossaryCount || 0,
      hasVoiceAnchor: Boolean(book.hasVoiceAnchor),
      forkOriginLabel: String(book.forkOriginLabel || ''),
      totalWords: book.totalWords || 0,
      updatedAt: book.updatedAt || Date.now(),
    };
  }

  const chapters = Array.isArray(book?.chapters) ? book.chapters : [];
  const volumes = Array.isArray(book?.volumes) ? book.volumes : [];
  const threads = Array.isArray(book?.plotThreads) ? book.plotThreads : [];
  const glossary = Array.isArray(book?.glossary) ? book.glossary : [];
  const activeThreadCount = threads.filter((t) => t.status === 'active' || t.status === 'progressed').length;
  const glossaryCount = glossary.filter((g) => g && g.canonical).length;
  const hasVoiceAnchor = Boolean(
    book?.voiceProfile?.enabled &&
      (book?.voiceProfile?.styleAnalysis?.trim() ||
        book?.voiceProfile?.representativeExcerpt?.trim() ||
        book?.styleGuide?.trim())
  );
  const totalWords = chapters.reduce(
    (sum, c) => sum + (typeof c._cachedWords === 'number' ? c._cachedWords : countPlainWords(c.content)),
    0
  );
  const forkOriginLabel = book?.forkOrigin?.sourceBookTitle
    ? `分叉自《${book.forkOrigin.sourceBookTitle}》第${book.forkOrigin.forkChapterIndex || 1}章`
    : '';
  return {
    bookId: book.bookId,
    bookTitle: book.bookTitle || '未命名小说',
    linkedWorldBook: book.linkedWorldBook || '',
    volumeCount: volumes.length || 1,
    chapterCount: chapters.length,
    activeThreadCount,
    glossaryCount,
    hasVoiceAnchor,
    forkOriginLabel,
    totalWords,
    updatedAt: book.updatedAt || Date.now(),
  };
}

/**
 * 轻量列出书架全部作品元数据（仅读取 book_meta，绝不加载各书章节正文）
 * 首次从 v2 升级至 v3 时若 book_meta 为空，自动从 books 回填一次索引。
 */
export async function dbListBookMetas() {
  const db = await openNovelDB();
  if (!db) {
    if (memoryFallbackBookMeta.size > 0) {
      return [...memoryFallbackBookMeta.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    return [...memoryFallbackBooks.values()]
      .map((b) => summarizeBookMeta(b))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  if (db.objectStoreNames.contains(STORE_BOOK_META)) {
    const existingMetas = await new Promise((resolve) => {
      const tx = db.transaction(STORE_BOOK_META, 'readonly');
      tx.onabort = () => resolve([]);
      tx.onerror = () => resolve([]);
      const req = tx.objectStore(STORE_BOOK_META).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => resolve([]);
    });

    if (existingMetas.length > 0) {
      existingMetas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return existingMetas;
    }

    // v2 -> v3 首次升级回填：扫描已有 books 构建 book_meta 索引
    const allBooks = await dbGetAllBooks();
    if (!allBooks.length) return [];
    const metas = allBooks.map((b) => summarizeBookMeta(b));
    await new Promise((resolve) => {
      const tx = db.transaction(STORE_BOOK_META, 'readwrite');
      const store = tx.objectStore(STORE_BOOK_META);
      for (const m of metas) store.put(m);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
    metas.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return metas;
  }

  const allBooks = await dbGetAllBooks();
  return allBooks.map((b) => summarizeBookMeta(b)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function dbGetAllBooks() {
  const db = await openNovelDB();
  if (!db) {
    return [...memoryFallbackBooks.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    tx.onabort = () => resolve([]);
    tx.onerror = () => resolve([]);
    const store = tx.objectStore(STORE_BOOKS);
    const req = store.getAll();
    req.onsuccess = () => {
      const list = Array.isArray(req.result) ? req.result : [];
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      resolve(list);
    };
    req.onerror = () => resolve([]);
  });
}

export async function dbGetBook(bookId) {
  if (!bookId) return null;
  const db = await openNovelDB();
  if (!db) {
    return memoryFallbackBooks.get(bookId) ? fastCloneValue(memoryFallbackBooks.get(bookId)) : null;
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_BOOKS, 'readonly');
    tx.onabort = () => resolve(null);
    tx.onerror = () => resolve(null);
    const req = tx.objectStore(STORE_BOOKS).get(bookId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
}

export async function dbSaveBook(book) {
  if (!book || !book.bookId) return false;
  const now = Date.now();
  book.updatedAt = now;
  const meta = summarizeBookMeta(book);
  meta.updatedAt = now;
  const copy = cloneBookForStorage(book);
  copy.updatedAt = now;

  const db = await openNovelDB();
  if (!db) {
    memoryFallbackBooks.set(copy.bookId, copy);
    memoryFallbackBookMeta.set(meta.bookId, meta);
    return true;
  }

  const storesToWrite = db.objectStoreNames.contains(STORE_BOOK_META)
    ? [STORE_BOOKS, STORE_BOOK_META]
    : [STORE_BOOKS];

  return new Promise((resolve) => {
    const tx = db.transaction(storesToWrite, 'readwrite');
    tx.objectStore(STORE_BOOKS).put(copy);
    if (storesToWrite.includes(STORE_BOOK_META)) {
      tx.objectStore(STORE_BOOK_META).put(meta);
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = (err) => {
      console.warn('[NovelStudio] dbSaveBook 写入异常:', err);
      resolve(false);
    };
    tx.onabort = (err) => {
      console.warn('[NovelStudio] dbSaveBook 事务中止 (可能空间不足或后台挂起):', err);
      resolve(false);
    };
  });
}

export async function dbDeleteBook(bookId) {
  if (!bookId) return false;
  memoryFallbackBooks.delete(bookId);
  memoryFallbackBookMeta.delete(bookId);
  for (const [sid, snap] of memoryFallbackSnapshots.entries()) {
    if (snap.bookId === bookId) memoryFallbackSnapshots.delete(sid);
  }

  const db = await openNovelDB();
  if (!db) {
    await gcOrphanChunks(null);
    return true;
  }

  const snaps = await dbListSnapshots(bookId);
  const storeNames = db.objectStoreNames.contains(STORE_BOOK_META)
    ? [STORE_BOOKS, STORE_BOOK_META, STORE_SNAPSHOTS]
    : [STORE_BOOKS, STORE_SNAPSHOTS];

  const ok = await new Promise((resolve) => {
    const tx = db.transaction(storeNames, 'readwrite');
    tx.objectStore(STORE_BOOKS).delete(bookId);
    if (storeNames.includes(STORE_BOOK_META)) {
      tx.objectStore(STORE_BOOK_META).delete(bookId);
    }
    const snapStore = tx.objectStore(STORE_SNAPSHOTS);
    for (const s of snaps) {
      snapStore.delete(s.snapshotId);
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
  await gcOrphanChunks(db);
  return ok;
}

export async function dbListSnapshots(bookId) {
  if (!bookId) return [];
  const db = await openNovelDB();
  if (!db) {
    return [...memoryFallbackSnapshots.values()]
      .filter((s) => s.bookId === bookId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_SNAPSHOTS, 'readonly');
    tx.onabort = () => resolve([]);
    tx.onerror = () => resolve([]);
    const idx = tx.objectStore(STORE_SNAPSHOTS).index('by_book');
    const req = idx.getAll(bookId);
    req.onsuccess = () => {
      const list = Array.isArray(req.result) ? req.result : [];
      list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      resolve(list);
    };
    req.onerror = () => resolve([]);
  });
}

export async function dbGetSnapshot(snapshotId) {
  if (!snapshotId) return null;
  const db = await openNovelDB();
  if (!db) {
    const memSnap = memoryFallbackSnapshots.get(snapshotId) || null;
    return hydrateSnapshotRecord(memSnap, null);
  }

  const rawRecord = await new Promise((resolve) => {
    const tx = db.transaction(STORE_SNAPSHOTS, 'readonly');
    tx.onabort = () => resolve(null);
    tx.onerror = () => resolve(null);
    const req = tx.objectStore(STORE_SNAPSHOTS).get(snapshotId);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => resolve(null);
  });
  return hydrateSnapshotRecord(rawRecord, db);
}

export async function dbDeleteSnapshot(snapshotId, skipGc = false) {
  if (!snapshotId) return false;
  memoryFallbackSnapshots.delete(snapshotId);
  const db = await openNovelDB();
  if (!db) {
    if (!skipGc) await gcOrphanChunks(null);
    return true;
  }

  const ok = await new Promise((resolve) => {
    const tx = db.transaction(STORE_SNAPSHOTS, 'readwrite');
    tx.objectStore(STORE_SNAPSHOTS).delete(snapshotId);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
  if (!skipGc) await gcOrphanChunks(db);
  return ok;
}

export async function dbCreateSnapshot(book, reason = '自动定时快照', maxPerBook = 25) {
  if (!book || !book.bookId) return null;
  const meta = summarizeBookMeta(book);
  const { payload, chunksToStore } = dehydrateBookForSnapshot(book);

  const snapshot = {
    snapshotId: `snap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    bookId: book.bookId,
    bookTitle: meta.bookTitle,
    reason,
    createdAt: Date.now(),
    volumeCount: meta.volumeCount,
    chapterCount: meta.chapterCount,
    totalWords: meta.totalWords,
    dedupedChunks: chunksToStore.size,
    payload,
  };

  const db = await openNovelDB();
  if (!db) {
    for (const [hash, text] of chunksToStore.entries()) {
      memoryFallbackChunks.set(hash, text);
    }
    memoryFallbackSnapshots.set(snapshot.snapshotId, snapshot);
  } else {
    const storeNames = db.objectStoreNames.contains(STORE_CHUNKS)
      ? [STORE_SNAPSHOTS, STORE_CHUNKS]
      : [STORE_SNAPSHOTS];
    await new Promise((resolve) => {
      const tx = db.transaction(storeNames, 'readwrite');
      if (storeNames.includes(STORE_CHUNKS)) {
        const chunkStore = tx.objectStore(STORE_CHUNKS);
        for (const [hash, text] of chunksToStore.entries()) {
          chunkStore.put({ hash, text });
        }
      }
      tx.objectStore(STORE_SNAPSHOTS).put(snapshot);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    });
  }

  const allForBook = await dbListSnapshots(book.bookId);
  const cap = Math.max(5, Number(maxPerBook) || 25);
  if (allForBook.length > cap) {
    const toRemove = allForBook.slice(cap);
    for (const old of toRemove) {
      await dbDeleteSnapshot(old.snapshotId, true);
    }
    await gcOrphanChunks(db);
  }

  return snapshot;
}

/* ---------------- 独立大资源仓库（外置预设 JSON / 正则包，避免膨胀酒馆 settings.json） ---------------- */

export async function dbSaveAsset(key, value) {
  if (!key) return false;
  const record = { key: String(key), value: fastCloneValue(value), updatedAt: Date.now() };
  const db = await openNovelDB();
  if (!db || !db.objectStoreNames.contains(STORE_ASSETS)) {
    memoryFallbackAssets.set(record.key, record.value);
    return true;
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).put(record);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}

export async function dbGetAsset(key) {
  if (!key) return null;
  const strKey = String(key);
  const db = await openNovelDB();
  if (!db || !db.objectStoreNames.contains(STORE_ASSETS)) {
    return memoryFallbackAssets.has(strKey) ? fastCloneValue(memoryFallbackAssets.get(strKey)) : null;
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_ASSETS, 'readonly');
    tx.onabort = () => resolve(null);
    tx.onerror = () => resolve(null);
    const req = tx.objectStore(STORE_ASSETS).get(strKey);
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => resolve(null);
  });
}

export async function dbDeleteAsset(key) {
  if (!key) return false;
  const strKey = String(key);
  memoryFallbackAssets.delete(strKey);
  const db = await openNovelDB();
  if (!db || !db.objectStoreNames.contains(STORE_ASSETS)) {
    return true;
  }

  return new Promise((resolve) => {
    const tx = db.transaction(STORE_ASSETS, 'readwrite');
    tx.objectStore(STORE_ASSETS).delete(strKey);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
  });
}
