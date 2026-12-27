/**
 * SillyTavern - Novel Studio (v2.1.0)
 * 状态存储、O(1) 增量字数缓存、单一文风同步、世界书读写与长文分章/导出引擎
 */

import {
  MODULE_NAME,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_SUMMARY_PROMPT,
  DEFAULT_VOLUME_SUMMARY_PROMPT,
  DEFAULT_WI_EXTRACT_PROMPT,
  DEFAULT_CHAPTER_REGEX,
  getSTContext,
  uid,
  countWords,
} from './utils.js';

import {
  openNovelDB,
  dbListBookMetas,
  dbGetBook,
  dbSaveBook,
  dbCreateSnapshot,
  summarizeBookMeta,
} from './db.js';

import {
  DEFAULT_BOILERPLATE_STYLE,
  resolveUnifiedStyleText,
} from './extractors.js';

import {
  PRESET_SOURCE_AUTO,
  PRESET_SOURCE_LIVE,
  DEFAULT_PRESET_BRIDGE_CONFIG,
  normalizePresetBridgeConfig,
  hydratePresetAssetsFromDB,
} from './preset-bridge.js';

import { normalizeBookGlossary } from './consistency.js';
import { normalizeWIOverrides } from './context-engine.js';

export const DEFAULT_SETTINGS = Object.freeze({
  showFloatingBtn: true,
  followChatBook: false,
  includeCharCard: true,
  includeWorldInfo: true,
  enableStreaming: true,
  injectMemorySummaries: true,
  enableEpisodicRecall: true,
  maxRecallChapters: 3,
  injectPlotThreads: true,
  injectGlossary: true,
  autoEnforceGlossaryOnProse: true,
  presetBridge: DEFAULT_PRESET_BRIDGE_CONFIG,
  proseProfileId: '',
  utilityProfileId: '',
  proseMaxTokens: 4096,
  utilityMaxTokens: 2048,
  cmIncludePreset: true,
  strictProfileRouting: false,
  taskProfileOverrides: {},
  autoSnapshotMinutes: 3,
  maxSnapshotsPerBook: 25,
  maxSummaryChapters: 25,
  maxSummaryCharsBudget: 14000,
  summaryDetailLevel: 'detailed',
  stripThinkTags: true,
  maxContextChars: 6000,
  maxWorldInfoChars: 6000,
  ingestConcurrency: 1,
  cloudSyncIndex: {},
  targetContinueWords: 1000,
  studioMode: 'fullscreen',
  editorTheme: 'ink',
  editorFontFamily: 'serif',
  editorFontSize: 16,
  editorLineHeight: 1.9,
  editorMaxWidth: 740,
  assistantContinuationMode: true,
  autoSilentStoryBible: true,
  activeBookId: '',
  defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
  summaryPromptTemplate: DEFAULT_SUMMARY_PROMPT,
  volumeSummaryPromptTemplate: DEFAULT_VOLUME_SUMMARY_PROMPT,
  wiExtractPromptTemplate: DEFAULT_WI_EXTRACT_PROMPT,
  fallbackBook: null,
});

export const runtimeState = {
  isOpen: false,
  isGenerating: false,
  isBatchSummarizing: false,
  cancelBatchRequested: false,
  currentBook: null,
  activeChapterId: null,
  activeCenterTab: 'shelf',
  ioSubMode: 'import',
  presetSubMode: 'prompts',
  consistencySubMode: 'scan',
  consistencyScope: 'all',
  consistencyIncludeMeta: true,
  consistencyIncludeHeuristics: true,
  consistencyFindings: [],
  expandedFindingIds: new Set(),
  glossaryFilterCat: 'all',
  glossarySearchQuery: '',
  threadsFilter: 'active_all',
  expandedPresetIds: new Set(),
  expandedRegexIds: new Set(),
  dirtySinceSnapshot: false,
  lastSnapshotAt: Date.now(),
  lastSnapshotWordHash: '',
  autoSnapshotTimerId: null,
  showBookSearch: false,
  bookSearchQuery: '',
  bookSearchScope: 'all',
  inspectorSubMode: 'overview',
  lastInspectorReport: null,
  showSynopsis: false,
  showOutline: false,
  zenMode: false,
  editorReadMode: false,
  sidebarCollapsed: false,
  rightPanelOpen: true,
  rightPanelTab: 'beats',
  activeBeatId: '',
  plotBranches: [],
  silentBibleBusy: false,
  activeDrawer: '',
  sceneDirector: {
    open: false,
    selectedCharacterIds: [],
    toneTags: [],
  },
  ingest: {
    running: false,
    paused: false,
    cancelRequested: false,
    lastImportedIds: [],
    failedChapterIds: [],
    totalTarget: 0,
    completedCount: 0,
    currentChapterTitle: '',
    logs: [],
  },
  plannedChapters: [],
  forceFullRewriteMode: false,
  selection: {
    chapterId: null,
    start: 0,
    end: 0,
    text: '',
  },
  review: {
    active: false,
    isStreaming: false,
    mode: 'continue',
    chapterId: null,
    rangeStart: 0,
    rangeEnd: 0,
    insertCursorPos: null,
    originalText: '',
    generatedText: '',
    lastInstruction: '',
    candidates: [],
    activeCandidateIdx: 0,
    comparePrevCandidate: false,
    showInlineDiff: false,
    expanded: false,
    editMode: false,
    userToggledEditMode: false,
    selectedParaIdx: -1,
    refineOpen: false,
  },
  wiCandidates: [],
  wiExistingCount: 0,
  undoStack: [],
  redoStack: [],
  importBufferText: '',
  importFileName: '',
};

const uiHooks = {
  onAfterSave: null,
  onUndoChanged: null,
};

export function registerStateUICallbacks(hooks = {}) {
  if (typeof hooks.onAfterSave === 'function') uiHooks.onAfterSave = hooks.onAfterSave;
  if (typeof hooks.onUndoChanged === 'function') uiHooks.onUndoChanged = hooks.onUndoChanged;
}

/* ---------------- 数据结构构造与 O(1) 字数缓存 ---------------- */

export function createEmptyVolume(index = 1, partial = {}) {
  return {
    id: partial.id || uid('vol'),
    title: partial.title ?? `第${index}卷 正文卷`,
    volumeSummary: partial.volumeSummary ?? '',
    archivedInPrompt: partial.archivedInPrompt !== undefined ? Boolean(partial.archivedInPrompt) : true,
    collapsed: Boolean(partial.collapsed),
  };
}

export function createEmptyChapter(index = 1, partial = {}, volumeId = '') {
  const content = partial.content ?? '';
  const rawBeats = Array.isArray(partial.beats) ? partial.beats : [];
  return {
    id: partial.id || uid('ch'),
    volumeId: partial.volumeId || volumeId || '',
    title: partial.title ?? `第${index}章 未命名章节`,
    outline: partial.outline ?? '',
    nextBeat: partial.nextBeat ?? '',
    summary: partial.summary ?? '',
    beats: rawBeats
      .filter((b) => b && String(b.text || '').trim())
      .map((b) => ({
        id: b.id || uid('beat'),
        text: String(b.text || '').trim(),
        done: Boolean(b.done),
      })),
    content,
    _cachedWords: typeof partial._cachedWords === 'number' ? partial._cachedWords : countWords(content),
    updatedAt: partial.updatedAt || Date.now(),
  };
}

export function normalizeCharacterCards(rawCards) {
  if (!Array.isArray(rawCards)) return [];
  const seen = new Set();
  const out = [];
  for (const item of rawCards) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: item.id || uid('chr'),
      name,
      role: String(item.role || '').trim(),
      state: String(item.state || '').trim(),
      relations: String(item.relations || '').trim(),
      updatedAt: item.updatedAt || Date.now(),
    });
  }
  return out;
}

export function createDefaultVoiceProfile(partial = {}) {
  return {
    enabled: partial?.enabled !== undefined ? Boolean(partial.enabled) : true,
    summaryTag: String(partial?.summaryTag || ''),
    sourceSample: String(partial?.sourceSample || ''),
    styleAnalysis: String(partial?.styleAnalysis || ''),
    representativeExcerpt: String(partial?.representativeExcerpt || ''),
    updatedAt: partial?.updatedAt || 0,
  };
}

export function recomputeBookWordCache(book) {
  if (!book || !Array.isArray(book.chapters)) return 0;
  let total = 0;
  for (const ch of book.chapters) {
    const w = countWords(ch.content || '');
    ch._cachedWords = w;
    total += w;
  }
  book._cachedTotalWords = total;
  return total;
}

/**
 * 打字热路径专用 O(1) 增量字数更新：仅计算当前编辑章的新字数并通过差值更新全书总字数，不扫描其余章节
 */
export function updateChapterWordCacheIncremental(book, chapter, nextContent) {
  if (!chapter) return { chapterWords: 0, totalWords: 0, delta: 0 };
  const prevChapterWords =
    typeof chapter._cachedWords === 'number' ? chapter._cachedWords : countWords(chapter.content || '');
  const hadBookCache = book && typeof book._cachedTotalWords === 'number';
  const prevBookTotal = hadBookCache
    ? book._cachedTotalWords
    : book
    ? recomputeBookWordCache(book)
    : prevChapterWords;

  chapter.content = nextContent;
  const nextChapterWords = countWords(nextContent);
  const delta = nextChapterWords - prevChapterWords;
  chapter._cachedWords = nextChapterWords;

  let nextBookTotal = Math.max(0, prevBookTotal + delta);
  if (book) {
    book._cachedTotalWords = nextBookTotal;
  }
  return {
    chapterWords: nextChapterWords,
    totalWords: nextBookTotal,
    delta,
  };
}

export function getChapterWordsFast(chapter) {
  if (!chapter) return 0;
  if (typeof chapter._cachedWords === 'number') return chapter._cachedWords;
  const w = countWords(chapter.content || '');
  chapter._cachedWords = w;
  return w;
}

export function getBookTotalWordsFast(book) {
  if (!book || !Array.isArray(book.chapters)) return 0;
  if (typeof book._cachedTotalWords === 'number') return book._cachedTotalWords;
  return recomputeBookWordCache(book);
}

/**
 * 单轨统一文风写入：让左侧栏基础文风框与工程中心文风规范共享同一份唯一文本，彻底消除双轨同步按钮与重复注入
 */
export function syncBookUnifiedStyle(book, nextStyleText) {
  if (!book) return '';
  const text = String(nextStyleText ?? '');
  book.styleGuide = text;
  if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
  book.voiceProfile.styleAnalysis = text;
  return text;
}

export function createDefaultBook(title = '未命名小说', linkedWorldBook = '') {
  const firstVol = createEmptyVolume(1, { title: '第一卷 初入风云' });
  const firstCh = createEmptyChapter(1, { title: '第1章 开篇' }, firstVol.id);
  const book = {
    bookId: uid('book'),
    version: 12,
    bookTitle: title,
    linkedWorldBook: linkedWorldBook || '',
    globalSynopsis: '',
    styleGuide: DEFAULT_BOILERPLATE_STYLE,
    voiceProfile: createDefaultVoiceProfile({ styleAnalysis: DEFAULT_BOILERPLATE_STYLE }),
    wiOverrides: normalizeWIOverrides(null),
    glossary: [],
    characterCards: [],
    ingestPool: [],
    forkOrigin: null,
    plotThreads: [],
    volumes: [firstVol],
    chapters: [firstCh],
    activeChapterId: firstCh.id,
    _cachedTotalWords: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  recomputeBookWordCache(book);
  return book;
}

export function reorderBookChaptersByVolumes(book) {
  const validVolIds = new Set(book.volumes.map((v) => v.id));
  const fallbackVolId = book.volumes[0]?.id || '';
  for (const ch of book.chapters) {
    if (!validVolIds.has(ch.volumeId)) ch.volumeId = fallbackVolId;
  }
  const ordered = [];
  for (const vol of book.volumes) {
    for (const ch of book.chapters) {
      if (ch.volumeId === vol.id) ordered.push(ch);
    }
  }
  book.chapters = ordered;
}

export function normalizeBookStructure(rawBook) {
  if (!rawBook || typeof rawBook !== 'object') {
    return createDefaultBook();
  }
  const unifiedStyle = resolveUnifiedStyleText(rawBook) || DEFAULT_BOILERPLATE_STYLE;
  const vp = createDefaultVoiceProfile(rawBook.voiceProfile);
  vp.styleAnalysis = unifiedStyle;

  const book = {
    bookId: rawBook.bookId || uid('book'),
    version: 12,
    bookTitle: rawBook.bookTitle || '未命名小说',
    linkedWorldBook: rawBook.linkedWorldBook || '',
    globalSynopsis: rawBook.globalSynopsis || '',
    styleGuide: unifiedStyle,
    voiceProfile: vp,
    wiOverrides: normalizeWIOverrides(rawBook.wiOverrides),
    glossary: normalizeBookGlossary(rawBook.glossary, uid),
    characterCards: normalizeCharacterCards(rawBook.characterCards),
    ingestPool: Array.isArray(rawBook.ingestPool)
      ? rawBook.ingestPool
          .filter((w) => w && typeof w === 'object' && String(w.name || '').trim() && String(w.content || '').trim())
          .map((w) => ({
            id: w.id || uid('wi_pool'),
            category: ['角色', '地点', '物品', '设定'].includes(w.category) ? w.category : '设定',
            name: String(w.name).trim(),
            keys: Array.isArray(w.keys) ? w.keys.map((k) => String(k || '').trim()).filter(Boolean) : [String(w.name).trim()],
            constant: Boolean(w.constant),
            content: String(w.content).trim(),
            sourceChapters: Array.isArray(w.sourceChapters) ? [...w.sourceChapters] : [],
            checked: w.checked !== false,
          }))
      : [],
    forkOrigin:
      rawBook.forkOrigin && typeof rawBook.forkOrigin === 'object'
        ? {
            sourceBookId: String(rawBook.forkOrigin.sourceBookId || ''),
            sourceBookTitle: String(rawBook.forkOrigin.sourceBookTitle || ''),
            forkChapterIndex: Number(rawBook.forkOrigin.forkChapterIndex) || 1,
            forkChapterTitle: String(rawBook.forkOrigin.forkChapterTitle || ''),
            divergencePremise: String(rawBook.forkOrigin.divergencePremise || ''),
            createdAt: Number(rawBook.forkOrigin.createdAt) || Date.now(),
          }
        : null,
    plotThreads: Array.isArray(rawBook.plotThreads)
      ? rawBook.plotThreads.map((t) => ({
          id: t.id || uid('thr'),
          type: t.type === 'subplot' ? 'subplot' : 'foreshadow',
          title: String(t.title || '未命名线索').trim(),
          status: ['active', 'progressed', 'resolved', 'dormant'].includes(t.status) ? t.status : 'active',
          injectMode: t.injectMode === 'advance' ? 'advance' : 'guard',
          plantedChapterId: t.plantedChapterId || '',
          plantedChapterTitle: t.plantedChapterTitle || '',
          resolvedChapterTitle: t.resolvedChapterTitle || '',
          latestNote: String(t.latestNote || t.description || '').trim(),
          updatedAt: t.updatedAt || Date.now(),
        }))
      : [],
    volumes:
      Array.isArray(rawBook.volumes) && rawBook.volumes.length
        ? rawBook.volumes.map((v, i) => createEmptyVolume(i + 1, v))
        : [createEmptyVolume(1, { title: '第一卷 正文卷' })],
    chapters: [],
    activeChapterId: rawBook.activeChapterId || '',
    _cachedTotalWords: 0,
    createdAt: rawBook.createdAt || Date.now(),
    updatedAt: rawBook.updatedAt || Date.now(),
  };

  const validVolIds = new Set(book.volumes.map((v) => v.id));
  const defaultVolId = book.volumes[0].id;

  const rawChapters =
    Array.isArray(rawBook.chapters) && rawBook.chapters.length
      ? rawBook.chapters
      : [createEmptyChapter(1, { title: '第1章 开篇' }, defaultVolId)];

  book.chapters = rawChapters.map((c, idx) => {
    const ch = createEmptyChapter(idx + 1, c, defaultVolId);
    if (!validVolIds.has(ch.volumeId)) ch.volumeId = defaultVolId;
    return ch;
  });

  reorderBookChaptersByVolumes(book);
  if (!book.chapters.some((c) => c.id === book.activeChapterId)) {
    book.activeChapterId = book.chapters[0].id;
  }
  recomputeBookWordCache(book);
  return book;
}

/* ---------------- 设置、书架初始化与 650ms 去抖落盘 ---------------- */

export function getSettings() {
  const ctx = getSTContext();
  if (!ctx) {
    return {
      ...DEFAULT_SETTINGS,
      taskProfileOverrides: {},
      presetBridge: normalizePresetBridgeConfig(null),
    };
  }
  if (!ctx.extensionSettings[MODULE_NAME]) {
    ctx.extensionSettings[MODULE_NAME] = {};
  }
  const store = ctx.extensionSettings[MODULE_NAME];
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(store, key)) {
      if (key === 'taskProfileOverrides') store[key] = {};
      else if (key === 'presetBridge') store[key] = normalizePresetBridgeConfig(null);
      else store[key] = DEFAULT_SETTINGS[key];
    }
  }
  if (!store.taskProfileOverrides || typeof store.taskProfileOverrides !== 'object') {
    store.taskProfileOverrides = {};
  }
  // v2.1.1 平滑升级：让旧版未自定义过预设开关的用户自动升级为「默认优先复用酒馆/配置档预设并隐去内置重复系统提示词」
  if (!store.presetDefaultReuseMigratedV211) {
    const rawPb = store.presetBridge && typeof store.presetBridge === 'object' ? store.presetBridge : {};
    const neverCustomized =
      !rawPb.uploadedPresetData &&
      (!Array.isArray(rawPb.selectedEntryIds) || rawPb.selectedEntryIds.length === 0);
    if (neverCustomized) {
      rawPb.enabled = true;
    }
    if (!rawPb.sourcePresetName || rawPb.sourcePresetName === PRESET_SOURCE_LIVE) {
      rawPb.sourcePresetName = PRESET_SOURCE_AUTO;
    }
    rawPb.systemPromptMode = 'replace_base';
    store.presetBridge = rawPb;
    store.presetDefaultReuseMigratedV211 = true;
  }
  if (!store.presetPrefillDefaultMigratedV214) {
    const rawPb = store.presetBridge && typeof store.presetBridge === 'object' ? store.presetBridge : {};
    if (rawPb.customPrefillOverride === null || rawPb.customPrefillOverride === undefined) {
      rawPb.useAssistantPrefill = true;
    }
    store.presetBridge = rawPb;
    store.presetPrefillDefaultMigratedV214 = true;
  }
  store.presetBridge = normalizePresetBridgeConfig(store.presetBridge);
  return store;
}

export function saveSettings() {
  getSTContext()?.saveSettingsDebounced?.();
}

export function getDefaultBoundWorldName() {
  const ctx = getSTContext();
  if (!ctx) return '';
  const char = ctx.characterId !== undefined ? ctx.characters?.[ctx.characterId] : null;
  return char?.data?.extensions?.world || ctx.chatMetadata?.world_info || '';
}

export function computeBookDigestSignature(book) {
  if (!book) return '';
  const meta = summarizeBookMeta(book);
  return `${book.bookId}:${meta.volumeCount}:${meta.chapterCount}:${meta.totalWords}:${meta.activeThreadCount}:${meta.glossaryCount}:${meta.hasVoiceAnchor}`;
}

export function getCurrentBook() {
  if (!runtimeState.currentBook) {
    runtimeState.currentBook = createDefaultBook('未命名小说', getDefaultBoundWorldName());
  }
  return runtimeState.currentBook;
}

export async function initOrSyncBookshelf(onChatSwitched = false) {
  await openNovelDB();
  const ctx = getSTContext();
  const settings = getSettings();

  // 启动时将本地预设/正则大资源从 IndexedDB 水合至内存，并平滑迁移旧版内联在 extensionSettings 中的大 JSON
  const migratedAssets = await hydratePresetAssetsFromDB(settings);
  if (migratedAssets) {
    saveSettings();
  }

  let allBookMetas = await dbListBookMetas();
  const existingIds = new Set(allBookMetas.map((b) => b.bookId));

  const chatLegacyBook = ctx?.chatMetadata?.[MODULE_NAME];
  if (chatLegacyBook && Array.isArray(chatLegacyBook.chapters)) {
    const hasSubstance =
      chatLegacyBook.chapters.length > 1 ||
      countWords(chatLegacyBook.chapters[0]?.content) > 0 ||
      Boolean(chatLegacyBook.globalSynopsis?.trim());

    if (chatLegacyBook.bookId && existingIds.has(chatLegacyBook.bookId)) {
      if (ctx.chatMetadata && !ctx.chatMetadata.novel_studio_book_id) {
        ctx.chatMetadata.novel_studio_book_id = chatLegacyBook.bookId;
      }
    } else if (hasSubstance) {
      const migrated = normalizeBookStructure(chatLegacyBook);
      await dbSaveBook(migrated);
      existingIds.add(migrated.bookId);
      allBookMetas.unshift(summarizeBookMeta(migrated));
      if (ctx.chatMetadata) {
        ctx.chatMetadata.novel_studio_book_id = migrated.bookId;
        ctx.chatMetadata[MODULE_NAME] = { bookId: migrated.bookId, migratedToShelf: true };
        ctx.saveMetadata?.();
      }
    }
  }

  if (settings.fallbackBook && Array.isArray(settings.fallbackBook.chapters)) {
    const fb = settings.fallbackBook;
    const hasFbSubstance = fb.chapters.length > 1 || countWords(fb.chapters[0]?.content) > 0;
    if (hasFbSubstance && (!fb.bookId || !existingIds.has(fb.bookId))) {
      const migratedFb = normalizeBookStructure(fb);
      await dbSaveBook(migratedFb);
      existingIds.add(migratedFb.bookId);
      allBookMetas.unshift(summarizeBookMeta(migratedFb));
    }
    settings.fallbackBook = null;
    saveSettings();
  }

  let targetBook = null;
  const chatLinkedId = ctx?.chatMetadata?.novel_studio_book_id;

  if (onChatSwitched && !settings.followChatBook && runtimeState.currentBook) {
    return runtimeState.currentBook;
  }

  if (settings.followChatBook && chatLinkedId) {
    targetBook = await dbGetBook(chatLinkedId);
  }
  if (!targetBook && settings.activeBookId) {
    targetBook = await dbGetBook(settings.activeBookId);
  }
  if (!targetBook && allBookMetas.length > 0) {
    targetBook = await dbGetBook(allBookMetas[0].bookId);
  }
  if (!targetBook) {
    const charName = ctx?.characters?.[ctx?.characterId]?.name;
    targetBook = createDefaultBook(charName ? `${charName}·小说卷` : '未命名小说', getDefaultBoundWorldName());
    await dbSaveBook(targetBook);
    await dbCreateSnapshot(targetBook, '初始化建书快照', settings.maxSnapshotsPerBook);
  }

  targetBook = normalizeBookStructure(targetBook);
  runtimeState.currentBook = targetBook;
  runtimeState.activeChapterId = targetBook.activeChapterId;
  runtimeState.lastSnapshotWordHash = computeBookDigestSignature(targetBook);
  runtimeState.dirtySinceSnapshot = false;
  settings.activeBookId = targetBook.bookId;
  saveSettings();
  return targetBook;
}

let dbSaveTimer = null;
let pendingSaveBook = null;

export function cancelPendingBookSave() {
  if (dbSaveTimer) {
    clearTimeout(dbSaveTimer);
    dbSaveTimer = null;
  }
  pendingSaveBook = null;
}

export async function flushPendingBookSave() {
  const target = pendingSaveBook;
  if (dbSaveTimer) {
    clearTimeout(dbSaveTimer);
    dbSaveTimer = null;
  }
  pendingSaveBook = null;
  if (!target) return false;
  const ok = await dbSaveBook(target);
  uiHooks.onAfterSave?.(target);
  return ok;
}

export function saveCurrentBookDebounced(delayMs = 650) {
  const book = getCurrentBook();
  runtimeState.dirtySinceSnapshot = true;
  pendingSaveBook = book;
  clearTimeout(dbSaveTimer);
  dbSaveTimer = setTimeout(async () => {
    const target = pendingSaveBook || book;
    dbSaveTimer = null;
    pendingSaveBook = null;
    await dbSaveBook(target);
    uiHooks.onAfterSave?.(target);
  }, delayMs);
}

export async function createSafetySnapshotNow(reason = '手动保存快照') {
  cancelPendingBookSave();
  const book = getCurrentBook();
  await dbSaveBook(book);
  const snap = await dbCreateSnapshot(book, reason, getSettings().maxSnapshotsPerBook);
  runtimeState.dirtySinceSnapshot = false;
  runtimeState.lastSnapshotAt = Date.now();
  runtimeState.lastSnapshotWordHash = computeBookDigestSignature(book);
  return snap;
}

export function startAutoSnapshotLoop() {
  if (runtimeState.autoSnapshotTimerId) {
    clearInterval(runtimeState.autoSnapshotTimerId);
  }
  runtimeState.autoSnapshotTimerId = setInterval(async () => {
    const mins = Number(getSettings().autoSnapshotMinutes) || 0;
    if (mins <= 0 || !runtimeState.dirtySinceSnapshot || !runtimeState.currentBook) return;
    const elapsed = Date.now() - runtimeState.lastSnapshotAt;
    if (elapsed < mins * 60 * 1000) return;

    const currentSig = computeBookDigestSignature(runtimeState.currentBook);
    if (currentSig === runtimeState.lastSnapshotWordHash) {
      runtimeState.dirtySinceSnapshot = false;
      return;
    }
    await createSafetySnapshotNow('自动定时备份快照');
  }, 25000);
}

export function getActiveChapter(book = getCurrentBook()) {
  const targetId = runtimeState.activeChapterId || book.activeChapterId;
  let chapter = book.chapters.find((c) => c.id === targetId);
  if (!chapter) chapter = book.chapters[0];
  runtimeState.activeChapterId = chapter.id;
  book.activeChapterId = chapter.id;
  return chapter;
}

export function getChapterVolume(book, chapter) {
  return book.volumes.find((v) => v.id === chapter.volumeId) || book.volumes[0];
}

function captureChapterSnapshot(chapter) {
  return {
    chapterId: chapter.id,
    volumeId: chapter.volumeId,
    title: chapter.title,
    content: chapter.content,
    outline: chapter.outline,
    nextBeat: chapter.nextBeat,
    summary: chapter.summary || '',
  };
}

export function pushUndoSnapshot(chapter) {
  if (!chapter) return;
  runtimeState.undoStack.push(captureChapterSnapshot(chapter));
  if (runtimeState.undoStack.length > 25) runtimeState.undoStack.shift();
  runtimeState.redoStack = [];
  uiHooks.onUndoChanged?.();
}

export function popUndoSnapshot(currentChapter = null) {
  const snap = runtimeState.undoStack.pop() || null;
  if (!snap) return null;
  if (currentChapter) {
    runtimeState.redoStack.push(captureChapterSnapshot(currentChapter));
    if (runtimeState.redoStack.length > 25) runtimeState.redoStack.shift();
  }
  uiHooks.onUndoChanged?.();
  return snap;
}

export function popRedoSnapshot(currentChapter = null) {
  const snap = runtimeState.redoStack.pop() || null;
  if (!snap) return null;
  if (currentChapter) {
    runtimeState.undoStack.push(captureChapterSnapshot(currentChapter));
    if (runtimeState.undoStack.length > 25) runtimeState.undoStack.shift();
  }
  uiHooks.onUndoChanged?.();
  return snap;
}

/* ---------------- 酒馆世界书（World Info）底层读写与单遍聚合桶 ---------------- */

export function listAvailableWorldBooks() {
  const ctx = getSTContext();
  const names = new Set();

  const ctxList = ctx?.worldNames || ctx?.world_names;
  if (Array.isArray(ctxList)) ctxList.forEach((n) => n && names.add(String(n).trim()));

  if (typeof document !== 'undefined') {
    document
      .querySelectorAll('#world_editor_select option, #world_info option, #character_world option')
      .forEach((opt) => {
        const label = opt.textContent?.trim();
        if (label && !label.startsWith('---') && label !== 'None' && !label.includes('Select')) names.add(label);
      });
  }

  const charBound = getDefaultBoundWorldName();
  if (charBound) names.add(charBound);
  const book = getCurrentBook();
  if (book.linkedWorldBook) names.add(book.linkedWorldBook);

  return [...names].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function withTimeout(promise, ms, timeoutMessage = '操作超时') {
  const limit = Math.max(20, Number(ms) || 10000);
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(timeoutMessage)), limit);
  });
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

async function fetchJsonWithTimeout(url, options = {}, ms = 12000) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timerId = controller ? setTimeout(() => controller.abort(), Math.max(50, Number(ms) || 12000)) : null;
  try {
    const resp = await fetch(url, controller ? { ...options, signal: controller.signal } : options);
    return resp;
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

export async function loadWorldBookData(bookName, options = {}) {
  if (!bookName) return null;
  const ctx = getSTContext();
  const timeoutMs = Number(options?.timeoutMs) || 10000;

  if (typeof ctx?.loadWorldInfo === 'function') {
    try {
      const data = await withTimeout(ctx.loadWorldInfo(bookName), timeoutMs, '读取世界书超时');
      if (data && typeof data === 'object') {
        if (!data.entries || typeof data.entries !== 'object') data.entries = {};
        return data;
      }
    } catch (err) {
      console.warn('[NovelStudio] ctx.loadWorldInfo 异常或超时，回退 REST:', err);
    }
  }

  if (typeof ctx?.getRequestHeaders === 'function' && typeof fetch === 'function') {
    try {
      const resp = await fetchJsonWithTimeout(
        '/api/worldinfo/get',
        {
          method: 'POST',
          headers: ctx.getRequestHeaders(),
          body: JSON.stringify({ name: bookName }),
        },
        timeoutMs
      );
      if (resp.ok) {
        const data = await resp.json();
        if (data && typeof data === 'object') {
          if (!data.entries || typeof data.entries !== 'object') data.entries = {};
          return data;
        }
      }
    } catch (err) {
      console.warn('[NovelStudio] /api/worldinfo/get 读取失败:', err);
    }
  }
  return null;
}

export async function saveWorldBookData(bookName, wiData, options = {}) {
  if (!bookName || !wiData) throw new Error('世界书名称或数据为空');
  const ctx = getSTContext();
  const timeoutMs = Number(options?.timeoutMs) || 8000;

  const ensureNameRegistered = () => {
    if (Array.isArray(ctx?.worldNames) && !ctx.worldNames.includes(bookName)) ctx.worldNames.push(bookName);
    if (Array.isArray(ctx?.world_names) && !ctx.world_names.includes(bookName)) ctx.world_names.push(bookName);
  };

  const triggerNonBlockingListRefresh = () => {
    if (typeof ctx?.updateWorldInfoList === 'function') {
      // 严禁在主写入链路上阻塞 await updateWorldInfoList()（酒馆重绘全部世界书 DOM 极易在手机端造成长达数十秒卡死）
      Promise.resolve()
        .then(() => ctx.updateWorldInfoList())
        .catch((err) => console.warn('[NovelStudio] 后台刷新世界书列表异常:', err));
    }
  };

  let savedViaCtx = false;
  let lastErr = null;

  if (typeof ctx?.saveWorldInfo === 'function') {
    try {
      await withTimeout(ctx.saveWorldInfo(bookName, wiData, true), timeoutMs, '酒馆 saveWorldInfo 响应超时');
      savedViaCtx = true;
    } catch (err) {
      lastErr = err;
      console.warn('[NovelStudio] ctx.saveWorldInfo 失败或超时，自动回退直连 /api/worldinfo/edit:', err);
    }
  }

  if (!savedViaCtx) {
    if (typeof ctx?.getRequestHeaders === 'function' && typeof fetch === 'function') {
      const resp = await fetchJsonWithTimeout(
        '/api/worldinfo/edit',
        {
          method: 'POST',
          headers: ctx.getRequestHeaders(),
          body: JSON.stringify({ name: bookName, data: wiData }),
        },
        Math.max(timeoutMs, 12000)
      );
      if (!resp.ok) {
        throw new Error(`写入世界书接口返回 HTTP ${resp.status}`);
      }
    } else {
      throw lastErr || new Error('当前酒馆环境未暴露 saveWorldInfo 或 getRequestHeaders 接口');
    }
  }

  ensureNameRegistered();
  triggerNonBlockingListRefresh();
  return true;
}

/**
 * 纯内存构造标准 SillyTavern 世界书条目对象：
 * 严禁在批量写入循环中调用 ctx.createWorldInfoEntry（酒馆内部会逐条触发 DOM 重绘与防抖保存导致浏览器卡死）。
 */
export function createStandardWIEntry(_bookName, wiData) {
  if (!wiData.entries || typeof wiData.entries !== 'object') wiData.entries = {};
  const existingUids = Object.values(wiData.entries)
    .map((e) => Number(e?.uid))
    .filter((n) => !Number.isNaN(n));
  const nextUid = existingUids.length ? Math.max(...existingUids) + 1 : 0;

  const entry = {
    uid: nextUid,
    key: [],
    keysecondary: [],
    comment: '',
    content: '',
    constant: false,
    vectorized: false,
    selective: true,
    selectiveLogic: 0,
    addMemo: true,
    order: 100,
    position: 0,
    disable: false,
    excludeRecursion: false,
    preventRecursion: false,
    delayUntilRecursion: false,
    probability: 100,
    useProbability: true,
    depth: 4,
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    role: null,
    sticky: 0,
    cooldown: 0,
    delay: 0,
    displayIndex: nextUid,
  };
  wiData.entries[String(nextUid)] = entry;
  return entry;
}

export function findMatchingExistingWIEntry(existingEntriesList, candidateName, candidateKeys) {
  const normName = String(candidateName || '').replace(/^\[.*?\]\s*/, '').trim().toLowerCase();
  const normKeys = (candidateKeys || []).map((k) => String(k).trim().toLowerCase()).filter(Boolean);

  for (const entry of existingEntriesList) {
    const cleanComment = String(entry.comment || '')
      .replace(/^\[.*?\]\s*/, '')
      .replace(/^【.*?】\s*/, '')
      .trim()
      .toLowerCase();

    const entryKeys = []
      .concat(entry.key || [])
      .concat(entry.keys || [])
      .flatMap((k) => String(k).split(','))
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);

    if (normName && cleanComment && cleanComment === normName) return entry;
    if (normName && entryKeys.includes(normName)) return entry;
    if (normKeys.length && entryKeys.some((ek) => ek.length >= 2 && normKeys.includes(ek))) return entry;
  }
  return null;
}

export async function loadAllAvailableWorldEntryBuckets(book = getCurrentBook()) {
  const ctx = getSTContext();
  if (!ctx) return { buckets: [], flatEntries: [] };

  const buckets = [];
  const flatEntries = [];

  const char = ctx.characterId !== undefined ? ctx.characters?.[ctx.characterId] : null;
  const embeddedEntries = char?.data?.character_book?.entries;
  if (embeddedEntries) {
    const list = Array.isArray(embeddedEntries) ? embeddedEntries : Object.values(embeddedEntries);
    if (list.length) {
      buckets.push({ sourceName: `角色内嵌(${char?.name || '当前角色'})`, entries: list });
      flatEntries.push(...list);
    }
  }

  const targetBookNames = [
    ...new Set([book?.linkedWorldBook, ctx.chatMetadata?.world_info, char?.data?.extensions?.world].filter(Boolean)),
  ];

  for (const wiName of targetBookNames) {
    const wiData = await loadWorldBookData(wiName);
    if (!wiData?.entries) continue;
    const entries = Object.values(wiData.entries);
    if (entries.length) {
      buckets.push({ sourceName: wiName, entries });
      flatEntries.push(...entries);
    }
  }

  return { buckets, flatEntries };
}

export async function loadBoundWorldEntriesForConsistency(book = getCurrentBook()) {
  const { flatEntries } = await loadAllAvailableWorldEntryBuckets(book);
  return flatEntries;
}

/* ---------------- TXT / Markdown 长文分章与全书合并导出 ---------------- */

export function splitNovelIntoChapters(
  rawText,
  strategy = 'regex_cn',
  customPattern = '',
  chunkChars = 3000,
  volumeId = ''
) {
  const cleanText = String(rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!cleanText) return [];

  if (strategy === 'fixed_length') {
    const limit = Math.max(500, Number(chunkChars) || 3000);
    const paragraphs = cleanText.split(/\n+/);
    const chapters = [];
    let buf = [];
    let bufLen = 0;
    for (const p of paragraphs) {
      const trimmed = p.trim();
      if (!trimmed) continue;
      if (bufLen + trimmed.length > limit && buf.length > 0) {
        chapters.push(
          createEmptyChapter(
            chapters.length + 1,
            { title: `第${chapters.length + 1}章 切分段落`, content: buf.join('\n\n') },
            volumeId
          )
        );
        buf = [];
        bufLen = 0;
      }
      buf.push(trimmed);
      bufLen += trimmed.length;
    }
    if (buf.length > 0) {
      chapters.push(
        createEmptyChapter(
          chapters.length + 1,
          { title: `第${chapters.length + 1}章 切分段落`, content: buf.join('\n\n') },
          volumeId
        )
      );
    }
    return chapters;
  }

  let headingRegex;
  if (strategy === 'markdown') {
    headingRegex = /^#{1,3}\s+.+$/gm;
  } else if (strategy === 'custom_regex' && customPattern.trim()) {
    try {
      headingRegex = new RegExp(customPattern.trim(), 'gm');
    } catch {
      headingRegex = new RegExp(DEFAULT_CHAPTER_REGEX, 'gm');
    }
  } else {
    headingRegex = new RegExp(DEFAULT_CHAPTER_REGEX, 'gm');
  }

  const matches = [...cleanText.matchAll(headingRegex)];
  if (!matches.length) {
    return [createEmptyChapter(1, { title: '第1章 导入正文', content: cleanText }, volumeId)];
  }

  const result = [];
  const leading = cleanText.slice(0, matches[0].index).trim();
  if (leading.length > 20) {
    result.push(createEmptyChapter(1, { title: '序言 / 前置内容', content: leading }, volumeId));
  }

  for (let i = 0; i < matches.length; i++) {
    const rawHeading = matches[i][0].trim().replace(/^#{1,3}\s+/, '').trim();
    const bodyStart = matches[i].index + matches[i][0].length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : cleanText.length;
    const body = cleanText.slice(bodyStart, bodyEnd).trim();
    result.push(
      createEmptyChapter(result.length + 1, { title: rawHeading || `第${result.length + 1}章`, content: body }, volumeId)
    );
  }

  return result;
}

export function formatNovelExport(book, options = {}) {
  const {
    format = 'txt',
    scope = 'all',
    includeOutlines = false,
    includeSummaries = false,
    indentParagraphs = true,
  } = options;

  if (format === 'json') return JSON.stringify(book, null, 2);

  const lines = [];
  const showVolHeaders = scope === 'all' && book.volumes.length > 1;

  if (format === 'md') {
    lines.push(`# ${book.bookTitle || '未命名小说'}`);
    if (includeOutlines && book.globalSynopsis?.trim()) {
      lines.push(`\n> **全书总纲**：${book.globalSynopsis.trim().replace(/\n/g, '\n> ')}`);
    }

    if (scope === 'current') {
      const ch = getActiveChapter(book);
      lines.push(`\n## ${ch.title}`);
      if (includeOutlines && ch.outline?.trim()) lines.push(`\n> **本章细纲**：${ch.outline.trim()}`);
      if (includeSummaries && ch.summary?.trim()) lines.push(`\n> **本章摘要**：${ch.summary.trim()}`);
      lines.push(`\n${(ch.content || '').trim()}`);
      return lines.join('\n').trim() + '\n';
    }

    for (const vol of book.volumes) {
      const volChs = book.chapters.filter((c) => c.volumeId === vol.id);
      if (!volChs.length) continue;
      if (showVolHeaders || includeSummaries) {
        lines.push(`\n## ${vol.title}`);
        if (includeSummaries && vol.volumeSummary?.trim()) {
          lines.push(`\n> **本卷归档记忆**：${vol.volumeSummary.trim().replace(/\n/g, '\n> ')}`);
        }
      }
      for (const ch of volChs) {
        lines.push(`\n${showVolHeaders ? '###' : '##'} ${ch.title}`);
        if (includeOutlines && ch.outline?.trim()) lines.push(`\n> **本章细纲**：${ch.outline.trim()}`);
        if (includeSummaries && ch.summary?.trim()) lines.push(`\n> **本章摘要**：${ch.summary.trim()}`);
        lines.push(`\n${(ch.content || '').trim()}`);
      }
    }
    return lines.join('\n').trim() + '\n';
  }

  lines.push(`《${book.bookTitle || '未命名小说'}》`);
  if (includeOutlines && book.globalSynopsis?.trim()) {
    lines.push(`\n【全书总纲】\n${book.globalSynopsis.trim()}`);
  }

  const renderTxtChapter = (ch) => {
    lines.push(`\n\n${ch.title}\n`);
    if (includeOutlines && ch.outline?.trim()) lines.push(`【本章细纲：${ch.outline.trim()}】\n`);
    if (includeSummaries && ch.summary?.trim()) lines.push(`【本章摘要：${ch.summary.trim()}】\n`);
    const paragraphs = String(ch.content || '')
      .split(/\n+/)
      .map((p) => p.replace(/^[\s\u3000]+/, '').trim())
      .filter(Boolean);
    lines.push(paragraphs.map((p) => (indentParagraphs ? `　　${p}` : p)).join('\n\n'));
  };

  if (scope === 'current') {
    renderTxtChapter(getActiveChapter(book));
  } else {
    for (const vol of book.volumes) {
      const volChs = book.chapters.filter((c) => c.volumeId === vol.id);
      if (!volChs.length) continue;
      if (showVolHeaders) lines.push(`\n\n====================\n${vol.title}\n====================`);
      if (includeSummaries && vol.volumeSummary?.trim()) {
        lines.push(`\n【${vol.title}归档记忆：${vol.volumeSummary.trim()}】`);
      }
      volChs.forEach(renderTxtChapter);
    }
  }
  return lines.join('\n').trim() + '\n';
}

/* ---------------- 未采纳续写草稿防丢本地缓存（防手机切后台杀页） ---------------- */

const PENDING_REVIEW_STORAGE_KEY = 'novel_studio_pending_review_v1';
const PENDING_REVIEW_TTL_MS = 72 * 60 * 60 * 1000;
const PENDING_REVIEW_MAX_BYTES = 450_000;

export function savePendingReviewDraft(bookId, reviewState) {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    if (!bookId || !reviewState?.active || reviewState.isStreaming) return false;
    const validCands = (Array.isArray(reviewState.candidates) ? reviewState.candidates : [])
      .filter((c) => c && String(c.text || '').trim().length > 0)
      .map((c) => ({
        text: String(c.text || ''),
        thinkingActive: false,
        thinkingChars: 0,
        regexHits: Number(c.regexHits) || 0,
        glossaryFixes: Number(c.glossaryFixes) || 0,
        overlapStrippedChars: Number(c.overlapStrippedChars) || 0,
      }));
    if (!validCands.length) {
      storage.removeItem(PENDING_REVIEW_STORAGE_KEY);
      return false;
    }
    const payload = {
      bookId: String(bookId),
      mode: reviewState.mode || 'continue',
      chapterId: reviewState.chapterId || null,
      rangeStart: Number(reviewState.rangeStart) || 0,
      rangeEnd: Number(reviewState.rangeEnd) || 0,
      insertCursorPos: reviewState.insertCursorPos ?? null,
      originalText: String(reviewState.originalText || ''),
      lastInstruction: String(reviewState.lastInstruction || ''),
      candidates: validCands,
      activeCandidateIdx: Math.max(0, Math.min(Number(reviewState.activeCandidateIdx) || 0, validCands.length - 1)),
      savedAt: Date.now(),
    };
    const json = JSON.stringify(payload);
    if (json.length > PENDING_REVIEW_MAX_BYTES) return false;
    storage.setItem(PENDING_REVIEW_STORAGE_KEY, json);
    return true;
  } catch {
    return false;
  }
}

export function loadPendingReviewDraft(bookId) {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return null;
    const raw = storage.getItem(PENDING_REVIEW_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (Date.now() - (Number(parsed.savedAt) || 0) > PENDING_REVIEW_TTL_MS) {
      storage.removeItem(PENDING_REVIEW_STORAGE_KEY);
      return null;
    }
    if (bookId && parsed.bookId !== bookId) return null;
    if (!Array.isArray(parsed.candidates) || !parsed.candidates.some((c) => String(c?.text || '').trim())) {
      storage.removeItem(PENDING_REVIEW_STORAGE_KEY);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function clearPendingReviewDraft() {
  try {
    globalThis.localStorage?.removeItem(PENDING_REVIEW_STORAGE_KEY);
  } catch {
    // ignore
  }
}

/* ---------------- 手机 ↔ 电脑跨端云同步引擎（复用 SillyTavern 服务端文件存储） ---------------- */

export function encodeUtf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64');
  }
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return globalThis.btoa(binary);
}

export function listCloudSyncedBooks() {
  const settings = getSettings();
  const idx = settings.cloudSyncIndex && typeof settings.cloudSyncIndex === 'object' ? settings.cloudSyncIndex : {};
  return Object.values(idx)
    .filter((m) => m && m.bookId && m.serverPath)
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

export function removeCloudSyncEntry(bookId) {
  const settings = getSettings();
  if (settings.cloudSyncIndex && typeof settings.cloudSyncIndex === 'object') {
    delete settings.cloudSyncIndex[bookId];
    saveSettings();
  }
}

export async function uploadBookToTavernServer(book, options = {}) {
  if (!book || !book.bookId) throw new Error('无效的书籍数据');
  const ctx = getSTContext();
  const headers = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : { 'Content-Type': 'application/json' };
  const normalized = normalizeBookStructure(book);
  recomputeBookWordCache(normalized);

  const safeId = String(normalized.bookId).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
  const fileName = `novel_studio_sync_${safeId}.txt`;
  const payloadJson = JSON.stringify(normalized);
  const base64Data = encodeUtf8ToBase64(payloadJson);

  const timeoutMs = Math.max(4000, Number(options.timeoutMs) || 20000);
  const resp = await fetchJsonWithTimeout(
    '/api/files/upload',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: fileName, data: base64Data }),
    },
    timeoutMs
  );
  if (!resp?.ok) {
    throw new Error(`上传至酒馆服务端失败（HTTP ${resp?.status || '未知'}）`);
  }
  const res = typeof resp.json === 'function' ? await resp.json() : resp;

  const serverPath = String(res?.path || res?.url || '').trim();
  if (!serverPath) {
    throw new Error('酒馆服务端未返回有效文件路径（请确认 SillyTavern 版本支持 /api/files/upload）');
  }

  const settings = getSettings();
  if (!settings.cloudSyncIndex || typeof settings.cloudSyncIndex !== 'object') {
    settings.cloudSyncIndex = {};
  }
  const meta = {
    bookId: normalized.bookId,
    bookTitle: normalized.bookTitle || '未命名小说',
    chapterCount: normalized.chapters.length,
    totalWords: getBookTotalWordsFast(normalized),
    updatedAt: Date.now(),
    serverPath,
  };
  settings.cloudSyncIndex[normalized.bookId] = meta;
  saveSettings();
  return meta;
}

export async function downloadBookFromTavernServer(bookIdOrMeta, options = {}) {
  const settings = getSettings();
  const meta =
    typeof bookIdOrMeta === 'string'
      ? settings.cloudSyncIndex?.[bookIdOrMeta]
      : bookIdOrMeta;
  if (!meta?.serverPath) {
    throw new Error('未找到对应的酒馆服务端同步记录');
  }

  const ctx = getSTContext();
  const headers = typeof ctx?.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutMs = Math.max(4000, Number(options.timeoutMs) || 20000);
  const timerId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let rawText = '';
  try {
    const cacheBust = `${meta.serverPath}${meta.serverPath.includes('?') ? '&' : '?'}t=${Date.now()}`;
    const resp = await fetch(cacheBust, {
      method: 'GET',
      headers,
      signal: controller?.signal,
    });
    if (!resp.ok) {
      throw new Error(`拉取云端书籍失败（HTTP ${resp.status}）`);
    }
    rawText = await resp.text();
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }

  let parsed = null;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('云端同步文件解析失败，数据格式损坏');
  }
  if (!parsed || !Array.isArray(parsed.chapters)) {
    throw new Error('云端同步文件不是有效的 Novel Studio 书籍工程');
  }

  const book = normalizeBookStructure(parsed);
  recomputeBookWordCache(book);

  // 若本地已有同名 bookId，覆盖前先留一张保护快照防误覆盖
  const existingLocal = await dbGetBook(book.bookId);
  if (existingLocal) {
    await dbCreateSnapshot(existingLocal, '云端拉取覆盖前保护快照', settings.maxSnapshotsPerBook);
  }
  await dbSaveBook(book);
  return book;
}

