/**
 * SillyTavern - Novel Studio (v2.1.0)
 * 提示词分层组装、单遍世界书扫描、单轨无重复文风注入与干跑透视核算引擎
 */

import {
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_SUMMARY_PROMPT,
  DEFAULT_VOLUME_SUMMARY_PROMPT,
  DEFAULT_WI_EXTRACT_PROMPT,
  getSummaryDetailPreset,
  getSTContext,
  notify,
} from './utils.js';

import {
  runtimeState,
  getSettings,
  getCurrentBook,
  getActiveChapter,
  getChapterVolume,
  loadAllAvailableWorldEntryBuckets,
} from './state.js';

import {
  collectVoiceAnchorBlocks,
  collectPlotThreadsPromptBlock,
  collectCharacterCardsPromptBlock,
} from './extractors.js';

import { collectBorrowedPresetPayload } from './preset-bridge.js';
import { collectGlossaryPromptBlock } from './consistency.js';

import {
  buildSmartMemoryAndRecall,
  evaluateWorldInfoEntriesWithOverrides,
  buildContextInspectorReport,
} from './context-engine.js';

import {
  describeTaskRoute,
  buildFinalMessagesAndRawPayload,
  executeRoutedLLMRequest,
  resolveMainChatCompletionModel,
  getLastTransportDiagnostics,
} from './llm-router.js';

/* ---------------- 「分卷 + 跨卷唤醒 + 近期章节」记忆检索 ---------------- */

export function collectTwoTierMemory(book, targetChapterId, extraOpts = {}) {
  const settings = getSettings();
  return buildSmartMemoryAndRecall(book, targetChapterId, {
    injectMemorySummaries: settings.injectMemorySummaries,
    enableEpisodicRecall: settings.enableEpisodicRecall !== false,
    maxSummaryChapters: settings.maxSummaryChapters,
    maxSummaryCharsBudget: settings.maxSummaryCharsBudget,
    maxRecallChapters: settings.maxRecallChapters ?? 3,
    ...extraOpts,
  });
}

/* ---------------- 后台提炼任务提示词（与预设/正则严格隔离） ---------------- */

export function buildChapterSummaryRequest(book, chapter) {
  const settings = getSettings();
  const chIndex = book.chapters.findIndex((c) => c.id === chapter.id);

  let prevRef = '';
  for (let i = chIndex - 1; i >= 0; i--) {
    if (book.chapters[i].summary?.trim()) {
      prevRef = `上一章（${book.chapters[i].title}）前情参考：${book.chapters[i].summary.trim()}`;
      break;
    }
  }

  const rawContent = String(chapter.content || '').trim();
  const safeContent =
    rawContent.length > 24000
      ? `${rawContent.slice(0, 14000)}\n\n……[中间过长段落节选省略]……\n\n${rawContent.slice(-10000)}`
      : rawContent;

  const systemPrompt = [
    '你是一位严谨的长篇小说剧情梳理助手与连载档案管理员。',
    '你的任务是从给定小说章节正文中提取准确的事实性记忆摘要，供后续章节续写时作为长期记忆检索使用。',
  ].join('\n');

  const detailPreset = getSummaryDetailPreset(settings.summaryDetailLevel);
  const promptParts = [
    `<book_background>\n书名：《${book.bookTitle || '未命名小说'}》`,
    book.globalSynopsis?.trim() ? `全书核心设定参考：${book.globalSynopsis.trim().slice(0, 1000)}` : '',
    prevRef,
    `</book_background>`,
    `<chapter_to_summarize title="${chapter.title}">\n${safeContent}\n</chapter_to_summarize>`,
    `<summarization_instructions>\n${(settings.summaryPromptTemplate || DEFAULT_SUMMARY_PROMPT).trim()}\n本次目标摘要篇幅：${detailPreset.rangeText}（${detailPreset.guidance}）。\n</summarization_instructions>`,
  ].filter(Boolean);

  return { systemPrompt, prompt: promptParts.join('\n\n') };
}

export function buildVolumeSummaryRequest(book, volume) {
  const settings = getSettings();
  const volChapters = book.chapters.filter((c) => c.volumeId === volume.id);

  const chapterDigests = volChapters
    .map((ch, idx) => {
      if (ch.summary?.trim()) return `${idx + 1}. 【${ch.title}】摘要：${ch.summary.trim()}`;
      if (ch.outline?.trim()) return `${idx + 1}. 【${ch.title}】细纲：${ch.outline.trim()}`;
      const snippet = String(ch.content || '').trim();
      if (!snippet) return '';
      return `${idx + 1}. 【${ch.title}】正文节选：${snippet.slice(0, 350)}${
        snippet.length > 700 ? ' … ' + snippet.slice(-300) : ''
      }`;
    })
    .filter(Boolean)
    .join('\n\n');

  const systemPrompt = [
    '你是一位精通百万字长篇小说结构管理的文学统筹编辑。',
    '你的任务是将一整卷的章节记录浓缩为高信息密度的「分卷宏观归档记忆」，供后续新卷创作时长期挂载。',
  ].join('\n');

  const promptParts = [
    `<book_context>\n书名：《${book.bookTitle || '未命名小说'}》\n目标归档分卷：${volume.title}（共 ${volChapters.length} 章）`,
    book.globalSynopsis?.trim() ? `全书总纲参考：${book.globalSynopsis.trim().slice(0, 900)}` : '',
    `</book_context>`,
    `<volume_chapter_records>\n${chapterDigests.slice(0, 26000)}\n</volume_chapter_records>`,
    `<archival_instructions>\n${(settings.volumeSummaryPromptTemplate || DEFAULT_VOLUME_SUMMARY_PROMPT).trim()}\n</archival_instructions>`,
  ].filter(Boolean);

  return { systemPrompt, prompt: promptParts.join('\n\n') };
}

export function buildWIExtractionRequest(book, chapter, existingEntriesList, selectedCategories) {
  const settings = getSettings();
  const catText = selectedCategories.join('、') || '角色、地点、物品/功法、势力/设定';

  const existingDigest = existingEntriesList
    .slice(0, 120)
    .map((e) => {
      const k = Array.isArray(e.key) ? e.key.slice(0, 3).join('/') : '';
      return `- ${e.comment || '未命名条目'}${k ? ` (关键词: ${k})` : ''}`;
    })
    .join('\n');

  const rawContent = String(chapter.content || '').trim();
  const safeContent =
    rawContent.length > 22000
      ? `${rawContent.slice(0, 13000)}\n\n……[中间过长节选省略]……\n\n${rawContent.slice(-9000)}`
      : rawContent;

  const systemPrompt = [
    '你是一位专业的长篇小说世界观设定集（World Info / Lorebook）架构师。',
    '你的任务是从给定小说章节正文中提取首次登场（或揭露了全新关键设定）的实体，生成可直接写入 SillyTavern 世界书的 JSON 数组。',
    '你必须只输出纯 JSON 数组，严禁输出任何额外的解释文字或 Markdown 寒暄。',
  ].join('\n');

  const promptParts = [
    `<book_context>\n书名：《${book.bookTitle || '未命名小说'}》`,
    book.globalSynopsis?.trim() ? `全书总纲背景：${book.globalSynopsis.trim().slice(0, 800)}` : '',
    `来源章节：${chapter.title}\n</book_context>`,
    existingDigest
      ? `<existing_worldinfo_entries>\n以下是当前世界书中已经存在的条目清单：\n${existingDigest}\n（对于已存在的实体：如果本章没有揭露实质性的全新核心身份、重大转折或新设定，请直接跳过不要重复输出；仅当确有重大新设定补充时才输出并标注 "isUpdate": true）\n</existing_worldinfo_entries>`
      : '',
    `<chapter_prose>\n${safeContent}\n</chapter_prose>`,
    [
      `<extraction_rules>`,
      `本次需要提取的类别范围：【${catText}】。`,
      (settings.wiExtractPromptTemplate || DEFAULT_WI_EXTRACT_PROMPT).trim(),
      `请严格按以下 JSON 数组结构输出（最多提取本章最重要的 1～10 个条目；若无符合条件的新设定则返回空数组 []）：`,
      `[`,
      `  {`,
      `    "category": "角色 | 地点 | 物品 | 设定",`,
      `    "name": "实体标准名称（不含书名号或分类前缀）",`,
      `    "keys": ["主名称", "常用简称或别称"],`,
      `    "constant": false,`,
      `    "isUpdate": false,`,
      `    "content": "独立完整的世界书设定正文（客观第三人称陈述，方便后续出现该关键词时注入给 AI 参考）"`,
      `  }`,
      `]`,
      `</extraction_rules>`,
    ].join('\n'),
  ].filter(Boolean);

  return { systemPrompt, prompt: promptParts.join('\n\n') };
}

/* ---------------- 角色卡与单遍世界书采集 ---------------- */

export function collectCharacterContext() {
  const settings = getSettings();
  if (!settings.includeCharCard) return '';
  const ctx = getSTContext();
  if (!ctx || ctx.characterId === undefined) return '';
  const char = ctx.characters?.[ctx.characterId];
  if (!char) return '';

  const parts = [];
  if (char.name) parts.push(`名称：${char.name}`);
  const desc = char.description || char.data?.description;
  const personality = char.personality || char.data?.personality;
  const scenario = char.scenario || char.data?.scenario;
  if (desc) parts.push(`设定描述：\n${desc.trim()}`);
  if (personality) parts.push(`性格特征：${personality.trim()}`);
  if (scenario) parts.push(`背景情境：${scenario.trim()}`);
  return parts.join('\n');
}

/**
 * 支持传入 preloadedBuckets，避免同一次续写/改写/透视请求对酒馆世界书执行双倍 I/O 读取
 */
export async function collectWorldInfoWithDiagnostics(
  scanText,
  maxBudget = 3600,
  preloadedBuckets = null,
  targetBook = null
) {
  const settings = getSettings();
  const book = targetBook || getCurrentBook();
  const { buckets, flatEntries } = preloadedBuckets || (await loadAllAvailableWorldEntryBuckets(book));

  const wiReport = evaluateWorldInfoEntriesWithOverrides({
    entryBuckets: buckets,
    scanText,
    wiOverrides: book.wiOverrides,
    includeWorldInfo: Boolean(settings.includeWorldInfo),
    maxBudget,
  });

  return {
    wiContext: wiReport.wiContext,
    wiReport,
    flatEntries,
  };
}

/* ---------------- 统一模型路由调用封装 ---------------- */

export async function callTavernLLM(
  { systemPrompt, prompt, promptSegments = null, presetPayload = null },
  taskType = 'continue',
  onStreamChunk = null
) {
  const ctx = getSTContext();
  const settings = getSettings();
  const book = getCurrentBook();

  const toggleAbortBtn = (abortable) => {
    if (typeof document === 'undefined') return;
    const abortBtn = document.getElementById('ns-abort-req-btn');
    if (abortBtn) abortBtn.classList.toggle('ns-hidden', !abortable);
  };

  const effectivePresetPayload =
    presetPayload !== null && presetPayload !== undefined
      ? presetPayload
      : collectBorrowedPresetPayload({
          ctx,
          settings,
          book,
          taskType,
          taskInput: String(promptSegments?.taskBlock || prompt || '').slice(0, 1200),
          lastProse: String(promptSegments?.storyAssistantBlock || '').slice(-1200),
        });

  try {
    return await executeRoutedLLMRequest({
      ctx,
      settings,
      book,
      taskType,
      systemPrompt,
      prompt,
      promptSegments,
      presetPayload: effectivePresetPayload,
      onStreamChunk,
      onFallbackWarn: (warnMsg) => notify('warning', warnMsg),
      onAbortableChange: toggleAbortBtn,
    });
  } finally {
    toggleAbortBtn(false);
  }
}

/* ---------------- 段落与句子边界安全截断工具 ---------------- */

/**
 * 从文本末尾截取最多 maxChars 字符，并在开头窗口内优先对齐到段落换行或句末标点，
 * 避免上下文开头从半句话或半个引号中间生硬腰斩。
 */
export function sliceTailAtBoundary(text, maxChars) {
  const src = String(text ?? '');
  const limit = Number(maxChars) || 0;
  if (!src || limit <= 0) return '';
  if (src.length <= limit) return src;

  const raw = src.slice(-limit);
  const searchLimit = Math.min(Math.floor(raw.length * 0.25), 240);
  if (searchLimit < 8) return raw;

  const lead = raw.slice(0, searchLimit);
  // 1. 优先对齐到段落换行符
  const nlIdx = lead.indexOf('\n');
  if (nlIdx !== -1) {
    const trimmed = raw.slice(nlIdx + 1).replace(/^\s+/, '');
    if (trimmed.length >= raw.length * 0.5) return trimmed;
  }

  // 2. 退而对齐到首个句末标点（兼容紧随其后的中文/英文右引号或右括号）
  const sentMatch = lead.match(/[。！？!?…][”’」』"'）\]]*/);
  if (sentMatch && sentMatch.index !== undefined) {
    const cutPos = sentMatch.index + sentMatch[0].length;
    const trimmed = raw.slice(cutPos).replace(/^\s+/, '');
    if (trimmed.length >= raw.length * 0.5) return trimmed;
  }

  return raw;
}

/**
 * 从文本开头截取最多 maxChars 字符，并在末尾窗口内优先对齐到段落换行或句末标点。
 */
export function sliceHeadAtBoundary(text, maxChars) {
  const src = String(text ?? '');
  const limit = Number(maxChars) || 0;
  if (!src || limit <= 0) return '';
  if (src.length <= limit) return src;

  const raw = src.slice(0, limit);
  const tailWindow = Math.min(Math.floor(raw.length * 0.25), 180);
  if (tailWindow < 8) return raw;

  const minCut = raw.length - tailWindow;
  const nlIdx = raw.lastIndexOf('\n');
  if (nlIdx >= minCut) {
    const trimmed = raw.slice(0, nlIdx).trimEnd();
    if (trimmed.length >= raw.length * 0.5) return trimmed;
  }

  const tail = raw.slice(minCut);
  let lastEnd = -1;
  for (const m of tail.matchAll(/[。！？!?…][”’」』"'）\]]*/g)) {
    if (m.index !== undefined) lastEnd = minCut + m.index + m[0].length;
  }
  if (lastEnd >= minCut && lastEnd >= raw.length * 0.5) {
    return raw.slice(0, lastEnd).trimEnd();
  }

  return raw;
}

/* ---------------- 续写与改写请求构建（单轨文风 + 单遍世界书） ---------------- */

function buildImmersiveContentTurns(cleanProse) {
  const src = String(cleanProse || '').trim();
  if (!src) return null;
  if (src.length < 600) return null;

  let paragraphs = src
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length < 4) {
    paragraphs = src
      .split(/\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
  }
  if (paragraphs.length < 4) return null;

  const targetMid = Math.floor(src.length * 0.5);
  let acc = 0;
  let splitIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < paragraphs.length - 1; i++) {
    acc += paragraphs[i].length + 2;
    const diff = Math.abs(acc - targetMid);
    if (diff < bestDiff) {
      bestDiff = diff;
      splitIdx = i + 1;
    }
  }
  if (splitIdx <= 0 || splitIdx >= paragraphs.length) return null;

  const part1 = paragraphs.slice(0, splitIdx).join('\n\n').trim();
  const part2 = paragraphs.slice(splitIdx).join('\n\n').trim();
  if (part1.length < 180 || part2.length < 180) return null;

  return [
    { role: 'assistant', content: `<content>\n${part1}\n</content>` },
    { role: 'user', content: '（继续）' },
    { role: 'assistant', content: `<content>\n${part2}\n</content>` },
  ];
}

export async function buildContinuationRequest(book, chapter, targetWords, maxContextChars, options = {}) {
  const ctx = getSTContext();
  const settings = getSettings();
  const chIndex = book.chapters.findIndex((c) => c.id === chapter.id);
  const currentVol = getChapterVolume(book, chapter);
  const directorCtx = options?.directorContext || runtimeState.sceneDirector || { selectedCharacterIds: [], toneTags: [] };
  const selectedIds = new Set(Array.isArray(directorCtx.selectedCharacterIds) ? directorCtx.selectedCharacterIds : []);
  const selectedCastCards = (book.characterCards || []).filter((c) => selectedIds.has(c.id));
  const selectedCastNames = selectedCastCards.map((c) => c.name).filter(Boolean);
  const selectedToneTags = Array.isArray(directorCtx.toneTags)
    ? directorCtx.toneTags.map((t) => String(t || '').trim()).filter(Boolean)
    : [];

  let remainingBudget = maxContextChars;
  const recentSegments = [];
  const cleanRecentSegments = [];
  let budgetExhaustedByCurrent = false;
  if (chapter.content?.trim()) {
    const rawCur = chapter.content;
    budgetExhaustedByCurrent = rawCur.length >= remainingBudget;
    const curSlice = sliceTailAtBoundary(rawCur, remainingBudget);
    recentSegments.unshift(`【${chapter.title}（当前已写正文）】\n${curSlice}`);
    cleanRecentSegments.unshift(curSlice.trim());
    remainingBudget -= curSlice.length;
  }
  if (!budgetExhaustedByCurrent) {
    for (let i = chIndex - 1; i >= 0 && remainingBudget > 400; i--) {
      const prevContent = book.chapters[i].content?.trim();
      if (prevContent) {
        const exhausted = prevContent.length >= remainingBudget;
        const slice = sliceTailAtBoundary(prevContent, remainingBudget);
        recentSegments.unshift(`【${book.chapters[i].title}（前章末尾衔接）】\n${slice}`);
        cleanRecentSegments.unshift(slice.trim());
        remainingBudget -= slice.length;
        if (exhausted) break;
      }
    }
  }
  const recentTextJoined = recentSegments.join('\n\n');
  const cleanRecentProseJoined = cleanRecentSegments.filter(Boolean).join('\n\n');

  // v2.1.0：单遍加载所有关联世界书，同时服务跨卷唤醒与关键词/强挂匹配
  const preloadedWI = await loadAllAvailableWorldEntryBuckets(book);
  const recallSeed = [chapter.title, chapter.outline, chapter.nextBeat, recentTextJoined.slice(-900)]
    .filter(Boolean)
    .join('\n');

  const memResult = collectTwoTierMemory(book, chapter.id, {
    recallQueryText: recallSeed,
    worldEntries: preloadedWI.flatEntries,
  });
  const { combinedMemoryBlock, recalledChapters } = memResult;

  const { threadsPromptBlock } = collectPlotThreadsPromptBlock(book, chapter.id, settings.injectPlotThreads);
  const activeBeatsEarly = Array.isArray(chapter.beats) ? chapter.beats.filter((b) => !b.done) : [];
  const turnDirectiveForMacro = [
    chapter.nextBeat?.trim() || activeBeatsEarly[0]?.text || '',
    chapter.outline?.trim() ? `本章细纲：${chapter.outline.trim()}` : '',
    String(options?.retryFeedback || '').trim()
      ? `额外修正：${String(options.retryFeedback).trim()}`
      : '',
  ]
    .filter(Boolean)
    .join('\n') || `续写《${book.bookTitle || '当前小说'}》${chapter.title || ''}`;
  const presetPayload = collectBorrowedPresetPayload({
    ctx,
    settings,
    book,
    taskType: 'continue',
    taskInput: turnDirectiveForMacro,
    lastProse: cleanRecentProseJoined || recentTextJoined,
    forceStrictEscalation: Boolean(options?.forceStrictEscalation),
  });
  const presetTakingOver = Boolean(presetPayload.active && presetPayload.replaceBaseSystem);
  // v2.1.1：预设接管时不仅隐去内置 DEFAULT_SYSTEM_PROMPT，若本书文风未做自定义修改也一并隐去默认套话，仅保留用户手写/提炼的专属文风
  const { systemVoiceBlock, promptVoiceSampleBlock } = collectVoiceAnchorBlocks(book, {
    suppressDefaultBoilerplate: presetTakingOver,
  });

  const scanSeed = [
    book.globalSynopsis,
    book.forkOrigin?.divergencePremise || '',
    selectedCastNames.join(' '),
    combinedMemoryBlock.slice(-1800),
    threadsPromptBlock,
    currentVol?.title,
    chapter.title,
    chapter.outline,
    chapter.nextBeat,
    recentTextJoined.slice(-2000),
  ].join('\n');

  const charContext = collectCharacterContext();
  const wiBudget = Math.max(1200, Number(settings.maxWorldInfoChars) || 6000);
  const { wiContext, wiReport } = await collectWorldInfoWithDiagnostics(scanSeed, wiBudget, preloadedWI, book);
  const { glossaryPromptBlock } = collectGlossaryPromptBlock(book, scanSeed, settings.injectGlossary);
  const characterCardsBlock = collectCharacterCardsPromptBlock(book, scanSeed, 10);

  const baseSys = presetTakingOver ? '' : settings.defaultSystemPrompt || DEFAULT_SYSTEM_PROMPT;

  const systemPrompt = [baseSys, systemVoiceBlock].filter(Boolean).join('\n').trim();

  const forkBlock = book.forkOrigin?.divergencePremise?.trim()
    ? `<storyline_divergence>\n本作品为从原著《${book.forkOrigin.sourceBookTitle || '原书'}》第${book.forkOrigin.forkChapterIndex || 1}章开始的魔改分叉世界线，必须严格遵循以下分叉设定推进，切勿退回原著原有剧情：\n${book.forkOrigin.divergencePremise.trim()}\n</storyline_divergence>`
    : '';

  const bookInfoBlock = [
    `<book_info>\n书名：《${book.bookTitle || '未命名小说'}》 · 当前所属分卷：${currentVol?.title || '正文卷'}`,
    book.globalSynopsis?.trim() ? `全书总纲与核心设定：\n${book.globalSynopsis.trim()}` : '',
    `</book_info>`,
    forkBlock,
  ]
    .filter(Boolean)
    .join('\n');

  const stableWorldParts = [charContext, wiReport.stableWiContext].filter(Boolean);
  const stableWorldCharBlock = stableWorldParts.length
    ? `<world_and_characters>\n${stableWorldParts.join('\n\n')}\n</world_and_characters>`
    : '';

  const dynamicWiBlock = wiReport.dynamicWiContext
    ? `<scene_triggered_world_info>\n${wiReport.dynamicWiContext}\n</scene_triggered_world_info>`
    : '';

  const archivedVolumeWrapBlock = memResult.volumeMemoryBlock
    ? `<archived_volume_memory>\n${memResult.volumeMemoryBlock}\n</archived_volume_memory>`
    : '';

  const dynamicMemoryParts = [];
  if (memResult.recalledMemoryBlock) {
    dynamicMemoryParts.push(`[跨卷关联前情]\n${memResult.recalledMemoryBlock}`);
  }
  if (memResult.chapterMemoryBlock) {
    dynamicMemoryParts.push(`[近期章节前情]\n${memResult.chapterMemoryBlock}`);
  }
  const dynamicMemoryWrapBlock = dynamicMemoryParts.length
    ? `<recent_and_recalled_memory>\n${dynamicMemoryParts.join('\n\n')}\n</recent_and_recalled_memory>`
    : '';

  const useAssistantStory = settings.assistantContinuationMode !== false && Boolean(recentTextJoined);
  const storySoFarBlock = !useAssistantStory && recentTextJoined ? `<story_so_far>\n${recentTextJoined}\n</story_so_far>` : '';

  const activeBeats = Array.isArray(chapter.beats) ? chapter.beats.filter((b) => !b.done) : [];
  const wordRule = targetWords > 0 ? `约 ${targetWords} 字` : '';
  const retryFeedback = String(options?.retryFeedback || '').trim();

  const castDirectiveLine = selectedCastNames.length
    ? `本段重点出场角色：${selectedCastNames.join('、')}（请自然调度其言行并紧扣各自当前状态）`
    : '';
  const toneDirectiveLine = selectedToneTags.length ? `本段场景基调与节奏：${selectedToneTags.join(' / ')}` : '';
  const feedbackDirectiveLine = retryFeedback ? `本轮额外修正要求（请务必落实）：${retryFeedback}` : '';

  const pSet = presetPayload.presetSettings || {};
  // v4.3.0：当预设自带篇幅契约（如 length_contract）时，不再塞入冲突的「约 XXXX 字」；
  // 当预设启用「场外指令优先：括号说明」协议时，以（）包裹导演指令，零冲突对齐预设心理模型。
  const effectivePresetWordRule = pSet.hasLengthContract ? '' : wordRule;

  // v3.0 / v4.0：当用户酒馆预设接管时，指令层保持极简、零说教，完全把文笔与叙事主导权交给用户的酒馆预设
  let currentPlanAndTaskBlock = '';
  if (presetTakingOver) {
    const dirLines = [`当前章节：${chapter.title}`];
    if (chapter.outline?.trim()) dirLines.push(`本章细纲：${chapter.outline.trim()}`);
    if (chapter.nextBeat?.trim()) {
      dirLines.push(`接下来要写的情节节拍：${chapter.nextBeat.trim()}`);
    } else if (activeBeats.length > 0) {
      dirLines.push(`接下来要写的情节节拍：${activeBeats[0].text}`);
    }
    if (castDirectiveLine) dirLines.push(castDirectiveLine);
    if (toneDirectiveLine) dirLines.push(toneDirectiveLine);
    if (feedbackDirectiveLine) dirLines.push(feedbackDirectiveLine);
    dirLines.push(
      useAssistantStory
        ? `请直接紧接上文末尾继续写小说正文${effectivePresetWordRule ? `（${effectivePresetWordRule}）` : ''}，不要重复前文最后一句。`
        : `请直接开始撰写本章正文${effectivePresetWordRule ? `（${effectivePresetWordRule}）` : ''}。`
    );
    const joinedDir = dirLines.join('\n');
    currentPlanAndTaskBlock = pSet.hasOocBracketProtocol ? `（${joinedDir}）` : joinedDir;
  } else {
    const planParts = [`<current_chapter_plan>\n当前章节：${chapter.title}`];
    if (chapter.outline?.trim()) planParts.push(`本章整体细纲：\n${chapter.outline.trim()}`);
    if (chapter.nextBeat?.trim()) planParts.push(`本段具体剧情走向指令：\n${chapter.nextBeat.trim()}`);
    else if (activeBeats.length > 0) planParts.push(`当前推进节拍：\n${activeBeats[0].text}`);
    if (castDirectiveLine) planParts.push(castDirectiveLine);
    if (toneDirectiveLine) planParts.push(toneDirectiveLine);
    if (feedbackDirectiveLine) planParts.push(feedbackDirectiveLine);
    planParts.push(`</current_chapter_plan>`);
    const taskBlock = `<writing_task>\n请紧接前文自然推进续写小说正文${wordRule ? `（目标篇幅${wordRule}）` : ''}。不要重复前文最后一句，直接输出正文。\n</writing_task>`;
    currentPlanAndTaskBlock = `${planParts.join('\n')}\n\n${taskBlock}`;
  }

  // Prompt Caching 友好分层：全书静态稳定前缀在前，每轮动态命中的设定/人物状态/唤醒/词表/伏笔在后
  const stablePrefixParts = [
    bookInfoBlock,
    stableWorldCharBlock,
    archivedVolumeWrapBlock,
    promptVoiceSampleBlock,
  ].filter(Boolean);

  const dynamicContextParts = [
    characterCardsBlock,
    dynamicWiBlock,
    dynamicMemoryWrapBlock,
    glossaryPromptBlock,
    threadsPromptBlock,
  ].filter(Boolean);

  const backgroundParts = [...stablePrefixParts, ...dynamicContextParts];

  // v4.3.0：当预设使用 <content> 正文协议时，剥离工程章节抬头并按 <content> 范式包裹历史正文，
  // 长上文拆分为自然 2 轮已合规历史示范，让 depth_deep (D2) 精准落位在倒数第 2 条消息边界。
  const useImmersiveContentFormat = Boolean(
    presetTakingOver && useAssistantStory && pSet.usesContentTags && cleanRecentProseJoined
  );
  const storyAssistantBlock = useAssistantStory
    ? useImmersiveContentFormat
      ? `<content>\n${cleanRecentProseJoined}\n</content>`
      : recentTextJoined
    : '';
  const storyHistoryTurns = useImmersiveContentFormat
    ? buildImmersiveContentTurns(cleanRecentProseJoined)
    : null;

  const promptSegments = {
    backgroundBlock: backgroundParts.join('\n\n'),
    recentProseBlock: storySoFarBlock,
    storyAssistantBlock,
    storyHistoryTurns,
    taskBlock: currentPlanAndTaskBlock,
  };

  const promptBlocks = [
    ...backgroundParts,
    recentTextJoined ? `<story_so_far>\n${recentTextJoined}\n</story_so_far>` : '',
    currentPlanAndTaskBlock,
  ].filter(Boolean);

  const presetJoinedText = presetPayload.active
    ? [
        ...presetPayload.beforeMessages.map((m) => m.content),
        ...(presetPayload.preHistoryMessages || []).map((m) => m.content),
        ...(presetPayload.depthDeepMessages || []).map((m) => m.content),
        ...(presetPayload.depthNearMessages || []).map((m) => m.content),
        ...presetPayload.afterMessages.map((m) => m.content),
        presetPayload.prefillText,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const inspectorMeta = {
    layerSpecs: [
      { key: 'sys_voice', label: '系统与文风指令', text: `${systemPrompt}\n${promptVoiceSampleBlock}` },
      { key: 'preset', label: '借用酒馆预设与预填充', text: presetJoinedText },
      { key: 'world_char', label: '角色卡与世界书设定', text: `${bookInfoBlock}\n${stableWorldCharBlock}\n${characterCardsBlock}\n${dynamicWiBlock}` },
      { key: 'memory_recall', label: '双层记忆与跨卷唤醒', text: `${archivedVolumeWrapBlock}\n${dynamicMemoryWrapBlock}` },
      { key: 'threads_glossary', label: '伏笔账本与标准词表', text: `${glossaryPromptBlock}\n${threadsPromptBlock}` },
      { key: 'recent_prose', label: '紧邻上文衔接', text: useAssistantStory ? storyAssistantBlock : storySoFarBlock },
      { key: 'plan_task', label: '本章细纲与续写指令', text: currentPlanAndTaskBlock },
    ],
    recalledChapters,
    wiReport,
  };

  return { systemPrompt, prompt: promptBlocks.join('\n\n'), promptSegments, presetPayload, inspectorMeta };
}

export async function buildRewriteRequest(book, chapter, rangeStart, rangeEnd, instruction, options = {}) {
  const ctx = getSTContext();
  const settings = getSettings();
  const fullText = chapter.content || '';
  const targetText = fullText.slice(rangeStart, rangeEnd);
  const beforeContext = sliceTailAtBoundary(fullText.slice(0, rangeStart), 450);
  const afterContext = sliceHeadAtBoundary(fullText.slice(rangeEnd), 450);

  // v2.1.0：单遍加载所有关联世界书
  const preloadedWI = await loadAllAvailableWorldEntryBuckets(book);
  const recallSeed = [chapter.title, chapter.outline, targetText.slice(0, 1200), instruction]
    .filter(Boolean)
    .join('\n');

  const memResult = collectTwoTierMemory(book, chapter.id, {
    recallQueryText: recallSeed,
    worldEntries: preloadedWI.flatEntries,
  });
  const { combinedMemoryBlock, recalledChapters } = memResult;

  const { threadsPromptBlock } = collectPlotThreadsPromptBlock(book, chapter.id, settings.injectPlotThreads);
  const presetPayload = collectBorrowedPresetPayload({
    ctx,
    settings,
    book,
    taskType: 'rewrite',
    taskInput: instruction?.trim() || '润色改写选中段落正文，保持剧情连贯与文风一致。',
    lastProse: targetText || beforeContext,
    forceStrictEscalation: Boolean(options?.forceStrictEscalation),
  });
  const presetTakingOver = Boolean(presetPayload.active && presetPayload.replaceBaseSystem);
  const { systemVoiceBlock, promptVoiceSampleBlock } = collectVoiceAnchorBlocks(book, {
    suppressDefaultBoilerplate: presetTakingOver,
  });

  const scanSeed = [
    book.globalSynopsis,
    combinedMemoryBlock.slice(-1400),
    threadsPromptBlock,
    chapter.outline,
    beforeContext,
    targetText,
    afterContext,
    instruction,
  ].join('\n');

  const charContext = collectCharacterContext();
  const wiBudgetRewrite = Math.max(2000, Math.round((Number(settings.maxWorldInfoChars) || 6000) * 0.75));
  const { wiContext, wiReport } = await collectWorldInfoWithDiagnostics(scanSeed, wiBudgetRewrite, preloadedWI, book);
  const { glossaryPromptBlock } = collectGlossaryPromptBlock(book, scanSeed, settings.injectGlossary);
  const characterCardsBlock = collectCharacterCardsPromptBlock(book, scanSeed, 8);

  const baseSys = presetTakingOver ? '' : settings.defaultSystemPrompt || DEFAULT_SYSTEM_PROMPT;

  const systemPrompt = [baseSys, systemVoiceBlock].filter(Boolean).join('\n').trim();

  const bookCtxBlock = [
    `<book_context>\n书名：《${book.bookTitle || '未命名小说'}》 · 当前章节：${chapter.title}`,
    book.globalSynopsis?.trim() ? `总纲背景：${book.globalSynopsis.trim()}` : '',
    chapter.outline?.trim() ? `本章细纲：${chapter.outline.trim()}` : '',
    `</book_context>`,
  ]
    .filter(Boolean)
    .join('\n');

  const stableWorldParts = [charContext, wiReport.stableWiContext].filter(Boolean);
  const stableWorldCharBlock = stableWorldParts.length
    ? `<world_and_characters>\n${stableWorldParts.join('\n\n')}\n</world_and_characters>`
    : '';

  const dynamicWiBlock = wiReport.dynamicWiContext
    ? `<scene_triggered_world_info>\n${wiReport.dynamicWiContext}\n</scene_triggered_world_info>`
    : '';

  const archivedVolumeWrapBlock = memResult.volumeMemoryBlock
    ? `<archived_volume_memory>\n前序分卷宏观归档记忆（改写时请勿违背既定事实）：\n${memResult.volumeMemoryBlock}\n</archived_volume_memory>`
    : '';

  const dynamicMemoryParts = [];
  if (memResult.recalledMemoryBlock) {
    dynamicMemoryParts.push(`[关联前情闪回：跨卷/早期高相关旧章明细唤醒]\n${memResult.recalledMemoryBlock}`);
  }
  if (memResult.chapterMemoryBlock) {
    dynamicMemoryParts.push(`[近期章节连载明细记忆]\n${memResult.chapterMemoryBlock}`);
  }
  const dynamicMemoryWrapBlock = dynamicMemoryParts.length
    ? `<recent_and_recalled_memory>\n${dynamicMemoryParts.join('\n\n')}\n</recent_and_recalled_memory>`
    : '';

  const surroundingBlock = [
    beforeContext.trim() ? `<context_before_do_not_repeat>\n${beforeContext}\n</context_before_do_not_repeat>` : '',
    afterContext.trim() ? `<context_after_do_not_repeat>\n${afterContext}\n</context_after_do_not_repeat>` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const targetAndTaskBlock = [
    `<target_segment_to_rewrite>\n${targetText}\n</target_segment_to_rewrite>`,
    `<rewrite_task>\n改写要求：${instruction || '润色文笔，提升画面感与叙事流畅度，保持核心剧情一致。'}\n请仅针对 <target_segment_to_rewrite> 中的内容进行重写，确保改写后的片段与前后上下文无缝衔接，并贴合原作文风锚点与术语规范。严禁重复输出 <context_before_do_not_repeat> 和 <context_after_do_not_repeat> 的内容，直接输出替换后的小说正文。\n</rewrite_task>`,
  ].join('\n\n');

  const backgroundParts = [
    bookCtxBlock,
    stableWorldCharBlock,
    archivedVolumeWrapBlock,
    promptVoiceSampleBlock,
    characterCardsBlock,
    dynamicWiBlock,
    dynamicMemoryWrapBlock,
    glossaryPromptBlock,
    threadsPromptBlock,
  ].filter(Boolean);

  const recentRewriteSegmentParts = [
    beforeContext.trim() ? `<context_before_do_not_repeat>\n${beforeContext}\n</context_before_do_not_repeat>` : '',
    `<target_segment_to_rewrite>\n${targetText}\n</target_segment_to_rewrite>`,
    afterContext.trim() ? `<context_after_do_not_repeat>\n${afterContext}\n</context_after_do_not_repeat>` : '',
  ].filter(Boolean);

  const rewriteOnlyTaskBlock = `<rewrite_task>\n改写要求：${instruction || '润色文笔，提升画面感与叙事流畅度，保持核心剧情一致。'}\n请仅针对 <target_segment_to_rewrite> 中的内容进行重写，确保改写后的片段与前后上下文无缝衔接，并贴合原作文风锚点与术语规范。严禁重复输出 <context_before_do_not_repeat> 和 <context_after_do_not_repeat> 的内容，直接输出替换后的小说正文，绝不输出任何寒暄、解释、小结或代码块标记。\n</rewrite_task>`;

  const promptSegments = {
    backgroundBlock: backgroundParts.join('\n\n'),
    recentProseBlock: recentRewriteSegmentParts.join('\n\n'),
    taskBlock: rewriteOnlyTaskBlock,
  };

  const promptBlocks = [
    ...backgroundParts,
    ...recentRewriteSegmentParts,
    rewriteOnlyTaskBlock,
  ].filter(Boolean);

  const presetJoinedText = presetPayload.active
    ? [
        ...presetPayload.beforeMessages.map((m) => m.content),
        ...(presetPayload.preHistoryMessages || []).map((m) => m.content),
        ...(presetPayload.depthDeepMessages || []).map((m) => m.content),
        ...(presetPayload.depthNearMessages || []).map((m) => m.content),
        ...presetPayload.afterMessages.map((m) => m.content),
        presetPayload.prefillText,
      ]
        .filter(Boolean)
        .join('\n')
    : '';

  const inspectorMeta = {
    layerSpecs: [
      { key: 'sys_voice', label: '系统与文风指令', text: `${systemPrompt}\n${promptVoiceSampleBlock}` },
      { key: 'preset', label: '借用酒馆预设与预填充', text: presetJoinedText },
      { key: 'world_char', label: '角色卡与世界书设定', text: `${bookCtxBlock}\n${stableWorldCharBlock}\n${characterCardsBlock}\n${dynamicWiBlock}` },
      { key: 'memory_recall', label: '双层记忆与跨卷唤醒', text: `${archivedVolumeWrapBlock}\n${dynamicMemoryWrapBlock}` },
      { key: 'threads_glossary', label: '伏笔账本与标准词表', text: `${glossaryPromptBlock}\n${threadsPromptBlock}` },
      { key: 'recent_prose', label: '选段前后衔接语境', text: surroundingBlock },
      { key: 'plan_task', label: '待改写选段与改写要求', text: targetAndTaskBlock },
    ],
    recalledChapters,
    wiReport,
  };

  return { systemPrompt, prompt: promptBlocks.join('\n\n'), promptSegments, presetPayload, inspectorMeta };
}

/**
 * v3.0 光标处原地插写请求：携带光标前后上下文，精准生成夹在两段之间的过渡或扩写正文
 */
export async function buildInlineInsertRequest(
  book,
  chapter,
  cursorPos,
  instruction = '',
  targetWords = 350,
  options = {}
) {
  const ctx = getSTContext();
  const settings = getSettings();
  const fullText = String(chapter.content || '');
  const safePos = Math.max(0, Math.min(Number(cursorPos) || 0, fullText.length));
  const beforeCursor = sliceTailAtBoundary(fullText.slice(0, safePos), 1400);
  const afterCursor = sliceHeadAtBoundary(fullText.slice(safePos), 700);

  const preloadedWI = await loadAllAvailableWorldEntryBuckets(book);
  const presetPayload = collectBorrowedPresetPayload({
    ctx,
    settings,
    book,
    taskType: 'continue',
    taskInput: instruction?.trim() || '在光标处自然插入过渡或细节描写正文。',
    lastProse: beforeCursor,
    forceStrictEscalation: Boolean(options?.forceStrictEscalation),
  });
  const presetTakingOver = Boolean(presetPayload.active && presetPayload.replaceBaseSystem);
  const { systemVoiceBlock, promptVoiceSampleBlock } = collectVoiceAnchorBlocks(book, {
    suppressDefaultBoilerplate: presetTakingOver,
  });

  const scanSeed = [book.globalSynopsis, chapter.title, chapter.outline, beforeCursor.slice(-800), afterCursor.slice(0, 400), instruction].join('\n');
  const charContext = collectCharacterContext();
  const wiBudgetInsert = Math.max(1600, Math.round((Number(settings.maxWorldInfoChars) || 6000) * 0.6));
  const { wiReport } = await collectWorldInfoWithDiagnostics(scanSeed, wiBudgetInsert, preloadedWI, book);
  const { glossaryPromptBlock } = collectGlossaryPromptBlock(book, scanSeed, settings.injectGlossary);
  const characterCardsBlock = collectCharacterCardsPromptBlock(book, scanSeed, 8);

  const baseSys = presetTakingOver ? '' : settings.defaultSystemPrompt || DEFAULT_SYSTEM_PROMPT;
  const systemPrompt = [baseSys, systemVoiceBlock].filter(Boolean).join('\n').trim();

  const backgroundParts = [
    `<book_context>\n书名：《${book.bookTitle || '未命名小说'}》 · 当前章节：${chapter.title}${book.globalSynopsis?.trim() ? `\n总纲：${book.globalSynopsis.trim().slice(0, 600)}` : ''}\n</book_context>`,
    charContext || wiReport.stableWiContext ? `<world_and_characters>\n${[charContext, wiReport.stableWiContext].filter(Boolean).join('\n\n')}\n</world_and_characters>` : '',
    promptVoiceSampleBlock,
    characterCardsBlock,
    wiReport.dynamicWiContext ? `<scene_triggered_world_info>\n${wiReport.dynamicWiContext}\n</scene_triggered_world_info>` : '',
    glossaryPromptBlock,
  ].filter(Boolean);

  const recentParts = [
    beforeCursor.trim() ? `<before_cursor>\n${beforeCursor}\n</before_cursor>` : '',
    afterCursor.trim() ? `<after_cursor>\n${afterCursor}\n</after_cursor>` : '',
  ].filter(Boolean);

  const wordHint = Number(targetWords) > 0 ? `约 ${Number(targetWords)} 字，` : '';
  const taskBlock = `<inline_insert_task>\n请在 <before_cursor> 与 <after_cursor> 之间的光标处插入一段自然衔接的新正文（${wordHint}要求：${
    instruction?.trim() || '自然补充细节、环境氛围或人物心理过渡，承前启后'
  }）。\n严禁重复输出 <before_cursor> 或 <after_cursor> 的已有内容，直接输出插入的新增正文。\n</inline_insert_task>`;

  const promptSegments = {
    backgroundBlock: backgroundParts.join('\n\n'),
    recentProseBlock: recentParts.join('\n\n'),
    taskBlock,
  };
  const prompt = [...backgroundParts, ...recentParts, taskBlock].filter(Boolean).join('\n\n');

  return { systemPrompt, prompt, promptSegments, presetPayload };
}

export async function computeCurrentInspectorReport() {
  const ctx = getSTContext();
  const settings = getSettings();
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const fullText = chapter.content || '';

  const hasSel =
    runtimeState.selection.chapterId === chapter.id &&
    runtimeState.selection.end > runtimeState.selection.start &&
    runtimeState.selection.text.trim().length > 0;
  const isRewriteMode = (hasSel || runtimeState.forceFullRewriteMode) && fullText.trim().length > 0;

  let taskType = 'continue';
  let builtReq;
  const doc = typeof document !== 'undefined' ? document : null;

  if (isRewriteMode) {
    taskType = 'rewrite';
    const rStart = hasSel ? runtimeState.selection.start : 0;
    const rEnd = hasSel ? runtimeState.selection.end : fullText.length;
    const instr = (doc?.getElementById('ns-rewrite-instruction')?.value ?? '').trim();
    builtReq = await buildRewriteRequest(book, chapter, rStart, rEnd, instr);
  } else {
    const targetWords = Number(doc?.getElementById('ns-continue-words-select')?.value ?? settings.targetContinueWords);
    const maxContextChars = Number(doc?.getElementById('ns-context-chars-select')?.value ?? settings.maxContextChars);
    builtReq = await buildContinuationRequest(book, chapter, targetWords, maxContextChars);
  }

  const routeInfo = describeTaskRoute(ctx, settings, taskType);
  const { messages } = buildFinalMessagesAndRawPayload({
    taskType,
    systemPrompt: builtReq.systemPrompt,
    prompt: builtReq.prompt,
    promptSegments: builtReq.promptSegments || null,
    presetPayload: builtReq.presetPayload,
  });

  const report = buildContextInspectorReport({
    taskType,
    routeLabel: routeInfo.badgeText,
    messages,
    layerSpecs: builtReq.inspectorMeta?.layerSpecs || [],
    recalledChapters: builtReq.inspectorMeta?.recalledChapters || [],
    wiReport: builtReq.inspectorMeta?.wiReport || null,
  });

  const oai = ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
    ? ctx.chatCompletionSettings
    : {};
  const pSet = builtReq.presetPayload?.presetSettings || null;
  const hasOverride = Boolean(pSet?.hasPostProcessingOverride);
  report.transportPreview = {
    source: routeInfo.mode === 'profile' ? routeInfo.profile?.api || '' : String(oai.chat_completion_source || 'openai'),
    model: routeInfo.mode === 'profile' ? routeInfo.profile?.model || '' : resolveMainChatCompletionModel(ctx, oai),
    postProcessing: hasOverride
      ? String(pSet?.customPromptPostProcessing || '').trim()
      : routeInfo.mode === 'profile'
      ? routeInfo.profile?.promptPostProcessing || pSet?.customPromptPostProcessing || ''
      : pSet?.customPromptPostProcessing || String(oai.custom_prompt_post_processing || '').trim(),
    useSysprompt:
      typeof pSet?.useSysprompt === 'boolean'
        ? pSet.useSysprompt
        : typeof oai.use_sysprompt === 'boolean'
        ? oai.use_sysprompt
        : undefined,
    squashSystemMessages: Boolean(pSet?.squashSystemMessages),
    activeTailName: String(pSet?.activeTailName || ''),
    autoMatchedTailName: String(pSet?.autoMatchedTailName || ''),
    lastActual: getLastTransportDiagnostics(),
  };

  runtimeState.lastInspectorReport = report;
  return report;
}
