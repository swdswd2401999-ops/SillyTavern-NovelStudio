import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPlotBranchesRequest,
  parsePlotBranchesResult,
  buildChapterBeatsRequest,
  parseChapterBeatsResult,
  buildSilentStoryBibleUpdateRequest,
  parseSilentStoryBibleUpdateResult,
  applySilentStoryBibleUpdate,
} from '../extractors.js';

import { buildFinalMessagesAndRawPayload } from '../llm-router.js';
import { buildContinuationRequest, buildInlineInsertRequest } from '../prompt-builder.js';
import { normalizeBookStructure } from '../state.js';

test('卡文 3 走向提案：生成请求并容错解析 3 张差异化剧情分支卡', () => {
  const book = normalizeBookStructure({
    bookTitle: '雪中剑',
    globalSynopsis: '北境暗流涌动。',
    characterCards: [{ id: 'c1', name: '沈青舟', role: '主角', state: '在黑石城客栈养伤', relations: '与掌柜互相试探' }],
    chapters: [{ id: 'ch1', title: '第1章 雨夜客栈', outline: '察觉杀机', content: '窗外暴雨倾盆，掌柜端来一壶热茶。' }],
  });

  const req = buildPlotBranchesRequest(book, book.chapters[0]);
  assert.match(req.prompt, /3/);
  assert.match(req.prompt, /沈青舟/);

  const branches = parsePlotBranchesResult(
    '```json\n[{"tag":"冲突升级","title":"掀桌试探","summary":"借烫手泼茶逼出暗器","instruction":"沈青舟故意失手打翻茶盏，借机试探掌柜身手。"},{"tag":"暗线反转","title":"旧识暗号","summary":"茶杯底刻有镇北军旧印","instruction":"茶水未饮，杯底露出一枚镇北军密印。"},{"tag":"人物张力","title":"不动声色","summary":"顺水推舟套话","instruction":"沈青舟假意饮茶，言语间步步紧逼试探掌柜来历。"}]\n```'
  );
  assert.equal(branches.length, 3);
  assert.equal(branches[0].tag, '冲突升级');
  assert.ok(branches[1].instruction.includes('密印'));
});

test('场景节拍（Beats）一键拆解：生成请求并解析 3~5 个推进节拍', () => {
  const book = normalizeBookStructure({
    bookTitle: '雪中剑',
    chapters: [{ id: 'ch1', title: '第1章', outline: '客栈遇袭、识破内鬼、趁夜突围', content: '' }],
  });
  const req = buildChapterBeatsRequest(book, book.chapters[0]);
  assert.match(req.prompt, /客栈遇袭/);

  const beats = parseChapterBeatsResult('[{"text":"掌柜借奉茶试探，沈青舟察觉茶水异味"},{"text":"后院伏兵发动，客栈陷入混战"},{"text":"借密道脱身并擒获活口"}]');
  assert.equal(beats.length, 3);
  assert.equal(beats[0].done, false);
  assert.ok(beats[0].text.includes('掌柜'));
});

test('静默故事圣经单次更新：同步刷新章节摘要、角色状态卡与线索账本', () => {
  const book = normalizeBookStructure({
    bookTitle: '雪中剑',
    characterCards: [
      { id: 'cc1', name: '沈青舟', role: '主角', state: '刚入城，完好无损', relations: '孤身一人' },
    ],
    plotThreads: [
      { id: 't1', type: 'foreshadow', title: '玄铁令秘密', status: 'active', injectMode: 'guard', plantedChapterTitle: '第1章', latestNote: '尚不知用途' },
    ],
    chapters: [{ id: 'ch2', title: '第2章 突围', content: '沈青舟左肩中箭，在林玄机掩护下逃入寒潭古洞，得知玄铁令可开启北境军库。'.repeat(4) }],
  });

  const req = buildSilentStoryBibleUpdateRequest(book, book.chapters[0]);
  assert.match(req.prompt, /沈青舟/);
  assert.match(req.prompt, /t1/);

  const parsed = parseSilentStoryBibleUpdateResult(
    JSON.stringify({
      summary: '沈青舟突围时左肩中箭，得林玄机相助躲入寒潭古洞，并得知玄铁令是北境军库钥匙。',
      characterUpdates: [
        { name: '沈青舟', role: '主角', state: '左肩中箭，藏身寒潭古洞', relations: '受林玄机掩护' },
        { name: '林玄机', role: '隐士高人', state: '现身寒潭古洞接应沈青舟', relations: '暗中庇护沈青舟' },
      ],
      newThreads: [{ type: 'foreshadow', title: '北境军库下落', note: '需凭玄铁令开启，地点尚未明朗。' }],
      progressedThreads: [{ id: 't1', note: '已知玄铁令乃北境军库钥匙。' }],
      resolvedThreads: [],
    })
  );

  const stats = applySilentStoryBibleUpdate(book, book.chapters[0], parsed, (p) => `${p}_new`);
  assert.equal(book.chapters[0].summary, parsed.summary);
  assert.equal(book.characterCards.length, 2, '应更新既有主角并新增林玄机状态卡');
  assert.equal(book.characterCards.find((c) => c.name === '沈青舟').state, '左肩中箭，藏身寒潭古洞');
  assert.equal(stats.charactersUpdated, 2);
  assert.equal(stats.threadsAdded, 1);
  assert.equal(stats.threadsProgressed, 1);
});

test('预设优先沉浸续接模式：紧邻上文作为 assistant 角色自然续接，且不注入冗余文风说教', async () => {
  const presetData = {
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'my_style', enabled: true },
          { identifier: 'chatHistory', enabled: true },
          { identifier: 'my_jb', enabled: true },
        ],
      },
    ],
    prompts: [
      { identifier: 'my_style', name: '我的专属文风', role: 'system', content: '用户自己的文风预设。' },
      { identifier: 'my_jb', name: '我的破限', role: 'system', content: '用户自己的后置破限。' },
    ],
  };

  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {
        novel_studio: {
          includeCharCard: false,
          includeWorldInfo: false,
          injectMemorySummaries: true,
          enableEpisodicRecall: false,
          maxSummaryChapters: 10,
          maxSummaryCharsBudget: 6000,
          injectPlotThreads: true,
          injectGlossary: true,
          assistantContinuationMode: true,
          presetBridge: {
            enabled: true,
            sourcePresetName: '__ACTIVE_LIVE__',
            systemPromptMode: 'replace_base',
          },
          defaultSystemPrompt: '你是一位经验丰富的小说作家',
        },
      },
      chatMetadata: {},
      chatCompletionSettings: presetData,
      characters: [],
    }),
  };

  try {
    const book = normalizeBookStructure({
      bookTitle: '雪中剑',
      globalSynopsis: '乱世江湖。',
      characterCards: [{ id: 'cc1', name: '沈青舟', role: '主角', state: '负伤潜逃', relations: '' }],
      chapters: [
        { id: 'c1', title: '第1章', outline: '', nextBeat: '推门撞见追兵', content: '雪落无声，他缓缓按住剑柄。' },
      ],
    });

    const req = await buildContinuationRequest(book, book.chapters[0], 1000, 4000);
    // 预设接管时不应再注入内置重复作家系统提示词
    assert.equal(req.systemPrompt, '');
    assert.ok(req.promptSegments.storyAssistantBlock.includes('雪落无声'), '沉浸模式下紧邻正文应进入 storyAssistantBlock');
    assert.ok(req.promptSegments.backgroundBlock.includes('沈青舟'), '角色状态卡应注入故事圣经背景');
    assert.doesNotMatch(req.promptSegments.taskBlock, /严格贴合既定文风锚点、术语规范/, '预设模式下任务指令应保持极简聚焦，不做重复说教');

    const built = buildFinalMessagesAndRawPayload({
      taskType: 'continue',
      systemPrompt: req.systemPrompt,
      prompt: req.prompt,
      promptSegments: req.promptSegments,
      presetPayload: req.presetPayload,
    });

    const assistantProseIdx = built.messages.findIndex(
      (m) => m.role === 'assistant' && m.content.includes('雪落无声')
    );
    const taskUserIdx = built.messages.findIndex(
      (m) => m.role === 'user' && m.content.includes('推门撞见追兵')
    );
    assert.ok(assistantProseIdx >= 0, '紧邻上文应作为 assistant 轮次自然续接');
    assert.ok(taskUserIdx > assistantProseIdx, '导演指令 user 轮次应紧随前文 assistant 之后');
  } finally {
    delete globalThis.SillyTavern;
  }
});

test('光标处原地插写（buildInlineInsertRequest）：精确携带光标前后衔接上下文', async () => {
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {
        novel_studio: {
          includeCharCard: false,
          includeWorldInfo: false,
          injectMemorySummaries: false,
          injectPlotThreads: false,
          injectGlossary: false,
          presetBridge: { enabled: false },
          defaultSystemPrompt: '默认系统提示',
        },
      },
      chatMetadata: {},
      characters: [],
    }),
  };

  try {
    const book = normalizeBookStructure({
      bookTitle: '插写测试',
      chapters: [{ id: 'c1', title: '第1章', content: '第一段：他推开木门。\n\n第二段：屋内已经空无一人。' }],
    });
    const cursorPos = book.chapters[0].content.indexOf('\n\n') + 1;
    const req = await buildInlineInsertRequest(book, book.chapters[0], cursorPos, '补充门轴刺耳声与屋内冷风扑面的感官细节', 300);

    assert.match(req.prompt, /第一段：他推开木门/);
    assert.match(req.prompt, /第二段：屋内已经空无一人/);
    assert.match(req.prompt, /门轴刺耳声/);
    assert.match(req.prompt, /300/);
  } finally {
    delete globalThis.SillyTavern;
  }
});
