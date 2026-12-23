import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatStreamingPreview,
  buildSmartMemoryAndRecall,
  evaluateWorldInfoEntriesWithOverrides,
  searchAcrossBook,
  computeInlineProseDiff,
} from '../context-engine.js';

test('流式思考链预览净化支持完整标签、Prefill 半开闭与 <content> 解包', () => {
  const r1 = formatStreamingPreview('还在推演人物动机和伏笔细节', true, '<thinking>');
  assert.equal(r1.reasoningActive, true);
  assert.equal(r1.previewText, '');
  assert.ok(r1.thinkingChars > 5);

  const r2 = formatStreamingPreview('推演结束</thinking>\n<content>风雪骤停，铁门洞开。', true, '<thinking>');
  assert.equal(r2.reasoningActive, false);
  assert.equal(r2.previewText, '风雪骤停，铁门洞开。');
});

test('跨卷 TF-IDF 唤醒：压制高频主角名噪声 + 英文专名提取 + 同词条别称实体组召回', () => {
  const book = {
    volumes: [
      { id: 'v1', title: '第一卷', volumeSummary: '第一卷归档总览。', archivedInPrompt: true },
      { id: 'v2', title: '第二卷', volumeSummary: '', archivedInPrompt: false },
    ],
    glossary: [
      {
        id: 'g_protag',
        category: 'character',
        canonical: '沈青舟',
        aliasesAllowed: [],
        variants: [],
        enabled: true,
      },
      {
        id: 'g_hermit',
        category: 'character',
        canonical: '林玄机',
        aliasesAllowed: ['瘸腿老道'],
        variants: [],
        enabled: true,
      },
    ],
    plotThreads: [],
    chapters: [
      { id: 'c1', volumeId: 'v1', title: '第1章', summary: '沈青舟在破庙初遇瘸腿老道，获赠一枚刻着 Project-X7 编号的青铜符。' },
      { id: 'c2', volumeId: 'v1', title: '第2章', summary: '沈青舟离开破庙，在官道遭遇匪徒伏击。' },
      { id: 'c3', volumeId: 'v1', title: '第3章', summary: '沈青舟抵达青州城，住进客栈休整。' },
      { id: 'c4', volumeId: 'v1', title: '第4章', summary: '沈青舟在茶楼听闻北境战事吃紧。' },
      { id: 'c5', volumeId: 'v1', title: '第5章', summary: '沈青舟连夜启程赶往雁门关，第一卷收尾。' },
      { id: 'c6', volumeId: 'v2', title: '第6章', summary: '沈青舟入关后开始整顿守军。' },
      { id: 'c7', volumeId: 'v2', title: '第7章', outline: '沈青舟再度听闻林玄机与 Project-X7 的下落。', summary: '' },
    ],
  };

  // 第 1 章不在近期窗口（因为 v1 已归档且只保留末 2 章 c4/c5 桥接），应被精准唤醒
  const res = buildSmartMemoryAndRecall(book, 'c7', {
    injectMemorySummaries: true,
    enableEpisodicRecall: true,
    maxSummaryChapters: 5,
    maxRecallChapters: 2,
    recallQueryText: '沈青舟追查林玄机留下的 Project-X7 线索',
  });

  assert.equal(res.archivedVolCount, 1);
  assert.equal(res.recalledChCount, 1, '应仅精准唤醒第1章，而不被高频主角名沈青舟拖出 c2/c3');
  assert.equal(res.recalledChapters[0].id, 'c1');
  assert.ok(
    res.recalledChapters[0].matchedTerms.some((t) => /林玄机|瘸腿老道|Project-X7/i.test(t)),
    `应命中实体组别称或英文专名，实际: ${res.recalledChapters[0].matchedTerms.join(',')}`
  );
});

test('世界书强挂/屏蔽诊断并拆分静态常驻块与动态命中块（Prompt Caching 友好）', () => {
  const wiRes = evaluateWorldInfoEntriesWithOverrides({
    entryBuckets: [
      {
        sourceName: '主世界书',
        entries: [
          { uid: 1, comment: '天道法则', constant: true, key: [], content: '灵气潮汐每十年一轮回。' },
          { uid: 2, comment: '玄铁令', constant: false, key: ['玄铁令'], content: '镇北王府秘传信物。' },
          { uid: 3, comment: '被强挂的隐藏设定', constant: false, key: ['冷门词'], content: '幕后黑手真身乃前朝太监。' },
          { uid: 4, comment: '被屏蔽的常驻设定', constant: true, key: [], content: '本章暂时不需要的设定。' },
        ],
      },
    ],
    scanText: '他从怀中取出玄铁令。',
    wiOverrides: {
      pinnedIds: ['主世界书::uid_3'],
      mutedIds: ['主世界书::uid_4'],
    },
    includeWorldInfo: true,
  });

  assert.equal(wiRes.includedCount, 3);
  assert.equal(wiRes.pinnedCount, 1);
  assert.equal(wiRes.mutedCount, 1);
  assert.match(wiRes.stableWiContext, /天道法则/);
  assert.match(wiRes.stableWiContext, /被强挂的隐藏设定/);
  assert.doesNotMatch(wiRes.stableWiContext, /玄铁令/);
  assert.match(wiRes.dynamicWiContext, /玄铁令/);
  assert.doesNotMatch(wiRes.wiContext, /被屏蔽的常驻设定/);
});

test('改写行内 Diff 引擎（computeInlineProseDiff）准确标出增删且可无损还原原文与新稿', () => {
  const original = '夜风吹过窗棂。他缓缓起身，目光冷漠地望向门外。\n远处传来犬吠。';
  const revised = '夜风吹过窗棂。他猛地掀桌起身，眼中寒芒一闪，死死盯住门外。\n远处传来犬吠。';

  const diff = computeInlineProseDiff(original, revised);
  assert.ok(Array.isArray(diff.tokens) && diff.tokens.length > 0);
  assert.ok(diff.deletedChars > 0, '应检出删改字数');
  assert.ok(diff.insertedChars > 0, '应检出新增字数');

  // 核心不变量：equal + del 拼回原稿，equal + ins 拼回新稿
  const rebuiltOrig = diff.tokens
    .filter((t) => t.type !== 'ins')
    .map((t) => t.text)
    .join('');
  const rebuiltRev = diff.tokens
    .filter((t) => t.type !== 'del')
    .map((t) => t.text)
    .join('');
  assert.equal(rebuiltOrig, original);
  assert.equal(rebuiltRev, revised);
  assert.ok(diff.tokens.some((t) => t.type === 'equal' && t.text.includes('夜风吹过窗棂')));
});

test('全书全文检索返回精确字符偏移量', () => {
  const book = {
    volumes: [{ id: 'v1', title: '第一卷' }],
    chapters: [{ id: 'c1', volumeId: 'v1', title: '第1章', content: '青冥剑出鞘，寒光映照青冥剑穗。' }],
  };
  const res = searchAcrossBook(book, '青冥剑');
  assert.equal(res.totalHits, 2);
  assert.equal(res.results[0].matches[0].offset, 0);
  assert.equal(res.results[0].matches[1].offset, 10);
});
