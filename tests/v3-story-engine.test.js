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
import { buildContinuationRequest, buildInlineInsertRequest, sliceTailAtBoundary, sliceHeadAtBoundary } from '../prompt-builder.js';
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

test('透视镜统计修正（inspectorMeta）：默认 Assistant 续接模式下准确计入紧邻上文与角色卡，且超长上下文按段落/句子边界截断不腰斩', async () => {
  // 1. 直接校验段落与句子边界安全截断工具
  const multiPara = '第一段很长很长的前情铺垫内容。\n\n第二段才是关键对峙场景：寒风吹过屋檐，剑意骤起。\n\n第三段收尾落笔，众人屏息以待。';
  const tailPara = sliceTailAtBoundary(multiPara, 52);
  assert.ok(tailPara.startsWith('第二段才是关键对峙场景'), `应优先对齐到段落换行起始，实际: ${tailPara}`);
  assert.ok(!tailPara.includes('前情铺垫'), '不应残留第一段半截残句');

  const singleLongPara = '这是一句很长很长的前置描写用来测试句末标点对齐能力。「别回头！」他猛地拉住对方衣袖，转身跃入暗巷之中，身后火光瞬间冲天而起。';
  const tailKeepQuote = sliceTailAtBoundary(singleLongPara, 48);
  assert.ok(tailKeepQuote.startsWith('「别回头！」他猛地拉住对方衣袖'), `切点落在句号前时应完整保留后续引号句，实际: ${tailKeepQuote}`);
  const tailSkipHalfQuote = sliceTailAtBoundary(singleLongPara, 34);
  assert.ok(tailSkipHalfQuote.startsWith('他猛地拉住对方衣袖'), `切点落在引号内时应跳过闭合引号对齐下一句，实际: ${tailSkipHalfQuote}`);

  const headPara = sliceHeadAtBoundary(multiPara, 42);
  assert.ok(headPara.endsWith('第一段很长很长的前情铺垫内容。') || headPara.endsWith('剑意骤起。'), `头部截断应对齐段落或句末，实际: ${headPara}`);

  // 2. 校验默认 Assistant 续接模式下 inspectorMeta.layerSpecs 的 recent_prose 与 world_char 不再漏计
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {
        novel_studio: {
          assistantContinuationMode: true,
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
      bookTitle: '透视镜精度测试',
      characterCards: [{ id: 'c1', name: '沈青舟', role: '主角', state: '重伤潜伏客栈', relations: '被追杀' }],
      chapters: [
        { id: 'c1', title: '第1章', content: '上一章末尾内容不应混入。' },
        { id: 'c2', title: '第2章', content: multiPara, nextBeat: '拔剑破局' },
      ],
    });

    const req = await buildContinuationRequest(book, book.chapters[1], 800, 52);
    const recentLayer = req.inspectorMeta.layerSpecs.find((l) => l.key === 'recent_prose');
    const worldCharLayer = req.inspectorMeta.layerSpecs.find((l) => l.key === 'world_char');

    assert.ok(recentLayer && recentLayer.text.includes('第二段才是关键对峙场景'), 'Assistant 续接模式下透视镜 recent_prose 必须包含实际注入的紧邻上文');
    assert.ok(!recentLayer.text.includes('上一章末尾内容'), '当前章已占满上下文预算时，边界微调不应误拉入上一章残段');
    assert.ok(worldCharLayer && worldCharLayer.text.includes('沈青舟'), '透视镜 world_char 应计入角色实时状态卡占用');
  } finally {
    delete globalThis.SillyTavern;
  }
});

test('故事圣经优先命中本章出场角色与线索，且容错解析数组/对象形态 summary（绝不输出 [object Object]）', () => {
  const book = normalizeBookStructure({
    bookTitle: '长篇圣经测试',
    characterCards: Array.from({ length: 28 }, (_, i) => ({
      id: `c_${i}`,
      name: i === 27 ? '白衣剑圣' : `旧配角${i}`,
      role: '配角',
      state: `状态${i}`,
      updatedAt: 1000 + i,
    })),
    plotThreads: Array.from({ length: 25 }, (_, i) => ({
      id: `t_${i}`,
      title: i === 24 ? '青铜残剑认主之谜' : `旧支线${i}`,
      status: 'active',
      latestNote: `进展${i}`,
      updatedAt: 1000 + i,
    })),
    chapters: [
      { id: 'ch99', title: '第99章 剑冢异变', content: '白衣剑圣踏步而出，腰间青铜残剑嗡鸣不止，直指殿中石碑。' },
    ],
  });

  const req = buildSilentStoryBibleUpdateRequest(book, book.chapters[0], 'detailed');
  assert.match(req.prompt, /白衣剑圣/, '第 28 号后期角色在本章出现时必须进入故事圣经提示词');
  assert.match(req.prompt, /青铜残剑认主之谜/, '第 25 号活跃伏笔在本章命中时必须进入故事圣经提示词');

  const parsedArr = parseSilentStoryBibleUpdateResult(
    JSON.stringify({ summary: ['白衣剑圣现身剑冢。', '青铜残剑突然产生共鸣。'], characterUpdates: [] })
  );
  assert.equal(parsedArr.summary, '白衣剑圣现身剑冢。\n青铜残剑突然产生共鸣。');

  const parsedObj = parseSilentStoryBibleUpdateResult(
    JSON.stringify({ summary: { text: '对象包装的摘要正文内容。' }, characterUpdates: [] })
  );
  assert.equal(parsedObj.summary, '对象包装的摘要正文内容。');
  assert.ok(!parsedObj.summary.includes('[object Object]'));
});

test('续写请求支持带修正意见重抽（retryFeedback）与自定义世界书字数预算（maxWorldInfoChars）', async () => {
  const bigLoreA = '设定甲：' + '剑气纵横三万里。'.repeat(280);
  const bigLoreB = '设定乙：' + '寒渊秘境禁制重重。'.repeat(280);
  globalThis.SillyTavern = {
    getContext: () => ({
      extensionSettings: {
        novel_studio: {
          includeCharCard: false,
          includeWorldInfo: true,
          maxWorldInfoChars: 10000,
          injectMemorySummaries: false,
          injectPlotThreads: false,
          injectGlossary: false,
          presetBridge: { enabled: false },
          defaultSystemPrompt: '默认系统提示',
        },
      },
      chatMetadata: {},
      characters: [],
      worldInfo: {
        '大设定集': {
          entries: {
            0: { uid: 0, comment: '设定甲', key: ['沈青舟'], content: bigLoreA, constant: true, disable: false },
            1: { uid: 1, comment: '设定乙', key: ['寒渊'], content: bigLoreB, constant: false, disable: false },
          },
        },
      },
      loadWorldInfo: async () => ({
        entries: {
          0: { uid: 0, comment: '设定甲', key: ['沈青舟'], content: bigLoreA, constant: true, disable: false },
          1: { uid: 1, comment: '设定乙', key: ['寒渊'], content: bigLoreB, constant: false, disable: false },
        },
      }),
    }),
  };

  try {
    const book = normalizeBookStructure({
      bookTitle: '大世界观测试',
      linkedWorldBook: '大设定集',
      chapters: [{ id: 'c1', title: '第1章', content: '沈青舟站在寒渊崖边，久久无言。', nextBeat: '踏入寒渊' }],
    });
    const req = await buildContinuationRequest(book, book.chapters[0], 1000, 4000, {
      retryFeedback: '语气再冷峻克制一些，减少旁白解释',
    });
    assert.match(req.promptSegments.taskBlock, /语气再冷峻克制一些/, 'retryFeedback 必须注入本轮续写任务指令');
    assert.match(req.promptSegments.backgroundBlock, /设定甲/, '扩大世界书预算后应包含第一条长设定');
    assert.match(req.promptSegments.backgroundBlock, /设定乙/, '扩大世界书预算至 10000 后两条超长设定均应保留，不再被 3600 截断');
  } finally {
    delete globalThis.SillyTavern;
  }
});
