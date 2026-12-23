import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseRobustLLMJson,
  collectVoiceAnchorBlocks,
  collectPlotThreadsPromptBlock,
  buildChapterSettleRequest,
  parseChapterSettleResult,
  DEFAULT_BOILERPLATE_STYLE,
} from '../extractors.js';

import {
  buildFinalMessagesAndRawPayload,
  executeRoutedLLMRequest,
  isTrailingAssistantIncompatibleError,
} from '../llm-router.js';

import { buildContinuationRequest } from '../prompt-builder.js';

test('容错 JSON 修复、单轨文风去重与伏笔防剧透时间线', () => {
  const repaired = parseRobustLLMJson('<think>推理</think>\n```json\n{"a": "第一行\n第二行", "b": [1, 2,],}\n```', 'object');
  assert.equal(repaired.a, '第一行\n第二行');
  assert.deepEqual(repaired.b, [1, 2]);

  const book = {
    styleGuide: DEFAULT_BOILERPLATE_STYLE,
    voiceProfile: { enabled: true, styleAnalysis: DEFAULT_BOILERPLATE_STYLE, representativeExcerpt: '' },
    chapters: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }],
    plotThreads: [
      { id: 't1', type: 'foreshadow', title: '早期伏笔', status: 'active', injectMode: 'advance', plantedChapterId: 'c1', latestNote: '埋下' },
      { id: 't2', type: 'foreshadow', title: '未来伏笔', status: 'active', injectMode: 'guard', plantedChapterId: 'c3', latestNote: '尚未发生' },
    ],
  };

  // 预设接管时自动隐去默认套话文风
  const voice = collectVoiceAnchorBlocks(book, { suppressDefaultBoilerplate: true });
  assert.equal(voice.systemVoiceBlock, '');

  // 回改 c2 时自动隐藏 c3 埋下的未来伏笔
  const thr = collectPlotThreadsPromptBlock(book, 'c2', true);
  assert.equal(thr.activeCount, 1);
  assert.equal(thr.advanceCount, 1);
  assert.match(thr.threadsPromptBlock, /早期伏笔/);
  assert.doesNotMatch(thr.threadsPromptBlock, /未来伏笔/);
});

test('单次合并「章节收尾」请求与解析（摘要 + 伏笔一次完成）', () => {
  const book = {
    bookTitle: '雪中剑',
    globalSynopsis: '乱世江湖。',
    chapters: [
      { id: 'c1', title: '第1章', summary: '主角出山。', content: '出山正文。' },
      { id: 'c2', title: '第2章', summary: '', content: '沈青舟在黑石城击退刺客，发现刺客腰间佩着残缺玄铁令。'.repeat(5) },
    ],
    plotThreads: [
      { id: 'thr_1', type: 'foreshadow', title: '刺客幕后指使', status: 'active', plantedChapterTitle: '第1章', latestNote: '未知' },
    ],
  };

  const req = buildChapterSettleRequest(book, book.chapters[1]);
  assert.match(req.prompt, /summary/);
  assert.match(req.prompt, /newThreads/);
  assert.match(req.prompt, /thr_1/);

  const parsed = parseChapterSettleResult(
    JSON.stringify({
      summary: '沈青舟在黑石城击退刺客并缴获残缺玄铁令。',
      newThreads: [{ type: 'foreshadow', title: '残缺玄铁令来历', note: '刺客遗落，背后刻有暗纹。' }],
      progressedThreads: [{ id: 'thr_1', note: '刺客持有玄铁令，指向镇北军旧部。' }],
      resolvedThreads: [],
    })
  );
  assert.equal(parsed.summary, '沈青舟在黑石城击退刺客并缴获残缺玄铁令。');
  assert.equal(parsed.newThreads.length, 1);
  assert.equal(parsed.progressedThreads.length, 1);
});

test('路由器 Prefill 400 自动剥离重试 + 确定性 onAbortableChange 回调', async () => {
  assert.equal(isTrailingAssistantIncompatibleError(new Error('400 Bad Request: conversation cannot end with an assistant message')), true);

  const abortStates = [];
  const sentAttempts = [];

  const mockCtx = {
    extensionSettings: {
      connectionManager: {
        profiles: [{ id: 'prof_1', name: '主力模型', api: 'openai', model: 'gpt-x', preset: '' }],
      },
    },
    ConnectionManagerRequestService: {
      async sendRequest(_profileId, messages) {
        sentAttempts.push(messages.map((m) => m.role));
        if (messages[messages.length - 1].role === 'assistant') {
          throw new Error('400 Bad Request: prefill is not supported');
        }
        return { content: '风雪之中，他收剑归鞘。' };
      },
    },
  };

  const out = await executeRoutedLLMRequest({
    ctx: mockCtx,
    settings: { proseProfileId: 'prof_1', enableStreaming: false, stripThinkTags: true },
    taskType: 'continue',
    systemPrompt: '系统指令',
    prompt: '请续写下一段',
    presetPayload: {
      active: true,
      beforeMessages: [],
      depthDeepMessages: [],
      depthNearMessages: [],
      afterMessages: [],
      prefillText: '续写开头：',
    },
    onAbortableChange: (flag) => abortStates.push(flag),
  });

  assert.equal(out, '风雪之中，他收剑归鞘。');
  assert.equal(sentAttempts.length, 2, '末尾 assistant 报 Prefill 不兼容后应自动剥离重试一次');
  assert.equal(sentAttempts[0].at(-1), 'assistant');
  assert.equal(sentAttempts[1].at(-1), 'user');
  assert.deepEqual(abortStates, [true, false], 'onAbortableChange 应按 [true, false] 确定性触发，不依赖 setTimeout');
});

test('Prompt Caching 静态前缀优先排序：静态全书设定与已归档卷在动态世界书和唤醒前', async () => {
  // 构造最小 SillyTavern 上下文测试 buildContinuationRequest 载荷分段顺序
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {
        novel_studio: {
          includeCharCard: false,
          includeWorldInfo: true,
          injectMemorySummaries: true,
          enableEpisodicRecall: true,
          maxSummaryChapters: 10,
          maxSummaryCharsBudget: 6000,
          maxRecallChapters: 2,
          injectPlotThreads: true,
          injectGlossary: true,
          presetBridge: { enabled: false },
          defaultSystemPrompt: '默认系统提示',
        },
      },
      chatMetadata: {},
      characters: [{
        name: '主角',
        data: {
          character_book: {
            entries: [
              { uid: 1, comment: '常驻世界法则', constant: true, key: [], content: '天地灵气复苏。' },
              { uid: 2, comment: '动态青铜剑', constant: false, key: ['青铜剑'], content: '青铜剑重九斤。' },
            ],
          },
        },
      }],
      characterId: 0,
    }),
  };

  const book = {
    bookId: 'b_cache',
    bookTitle: '缓存排序测试',
    globalSynopsis: '这是全书静态总纲。',
    styleGuide: '冷峻简练。',
    voiceProfile: { enabled: true, styleAnalysis: '冷峻简练。', representativeExcerpt: '风过竹林，杀机暗藏。' },
    wiOverrides: { pinnedIds: [], mutedIds: [] },
    glossary: [{ id: 'g1', category: 'item', canonical: '青铜剑', variants: ['清铜剑'], aliasesAllowed: [], enabled: true }],
    plotThreads: [{ id: 't1', type: 'foreshadow', title: '断剑之谜', status: 'active', injectMode: 'guard', plantedChapterId: 'c1', latestNote: '未揭晓' }],
    volumes: [
      { id: 'v1', title: '第一卷', volumeSummary: '第一卷宏观归档记忆。', archivedInPrompt: true },
      { id: 'v2', title: '第二卷', volumeSummary: '', archivedInPrompt: false },
    ],
    chapters: [
      { id: 'c1', volumeId: 'v1', title: '第1章', summary: '青铜剑首次出土。', content: '第一章正文。' },
      { id: 'c2', volumeId: 'v2', title: '第2章', outline: '取出青铜剑迎敌。', nextBeat: '拔剑对峙', content: '夜色如墨，他握紧青铜剑。' },
    ],
  };

  const req = await buildContinuationRequest(book, book.chapters[1], 800, 3000);
  const bg = req.promptSegments.backgroundBlock;
  const idxBookInfo = bg.indexOf('<book_info>');
  const idxStaticWi = bg.indexOf('常驻世界法则');
  const idxVolArch = bg.indexOf('第一卷宏观归档记忆');
  const idxVoiceRef = bg.indexOf('<voice_cadence_reference>');
  const idxDynWi = bg.indexOf('动态青铜剑');
  const idxThreads = bg.indexOf('<active_plot_threads_and_foreshadowing>');

  assert.ok(idxBookInfo >= 0 && idxStaticWi > idxBookInfo, '静态常驻世界书应在书讯之后');
  assert.ok(idxVolArch > idxBookInfo, '已归档卷应在静态前缀区');
  assert.ok(idxVoiceRef < idxDynWi, '静态原句标本应在动态关键词世界书之前以提升前缀缓存命中');
  assert.ok(idxStaticWi < idxDynWi, '常驻世界书应在动态触发世界书之前');
  assert.ok(idxVolArch < idxThreads, '已归档卷摘要应在动态伏笔约束之前');

  delete globalThis.SillyTavern;
});
