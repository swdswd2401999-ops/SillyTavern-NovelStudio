import test from 'node:test';
import assert from 'node:assert/strict';

import {
  replaceVariantsSafely,
  findFirstProtectedVariantOffset,
  detectHeuristicTermDrifts,
  buildConsistencyAuditBatches,
  mergeConsistencyFindings,
} from '../consistency.js';

test('保护罩最长匹配安全替换：绝不产生套娃膨胀并校验英文词边界', () => {
  const rules = [
    {
      id: 'r1',
      canonical: '卡特琳娜',
      variants: ['卡特琳'],
      aliasesAllowed: ['卡特琳夫人'],
    },
    {
      id: 'r2',
      canonical: 'Ark',
      variants: ['Ar'],
      aliasesAllowed: [],
    },
  ];
  const src = '卡特琳娜见到了卡特琳夫人，但账本里误写成了卡特琳。Area 中不应替换，但 Ar 应替换。';
  const res = replaceVariantsSafely(src, rules);

  assert.equal(
    res.text,
    '卡特琳娜见到了卡特琳夫人，但账本里误写成了卡特琳娜。Area 中不应替换，但 Ark 应替换。'
  );
  assert.equal(res.replacedCount, 2);

  // 幂等性验证：二次执行应 0 替换
  const second = replaceVariantsSafely(res.text, rules);
  assert.equal(second.replacedCount, 0);
  assert.equal(second.text, res.text);
});

test('启发式漂移检测：剥离音译姓名黏连动词并排除镇北王/镇南王等对立修饰词误报', () => {
  const book = {
    globalSynopsis: '',
    glossary: [{ id: 'g1', category: 'character', canonical: '镇北王', variants: [], aliasesAllowed: [], enabled: true }],
  };
  const chapters = [
    {
      id: 'c1',
      title: '第1章',
      content:
        '艾莉娅·史塔克推开窗，想起艾莉娅·史塔克昨日的话。守卫记错了艾丽娅·史塔克与艾莉娅•史塔克的名字。镇北王与镇南王隔江对峙。',
    },
  ];

  const drifts = detectHeuristicTermDrifts(book, chapters, []);
  const arya = drifts.find((d) => d.canonical === '艾莉娅·史塔克');
  assert.ok(arya, '应聚类出干净的音译全名 艾莉娅·史塔克');
  assert.ok(arya.variants.includes('艾丽娅·史塔克'));
  assert.ok(arya.variants.includes('艾莉娅•史塔克'));
  assert.equal(
    drifts.some((d) => d.variants.includes('镇南王')),
    false,
    '不应把镇南王误判为镇北王的错别字'
  );
});

test('长篇一致性 AI 巡检分批滚动采样与跨批结果去重合并', () => {
  const chapters = Array.from({ length: 36 }, (_, i) => ({
    id: `ch_${i + 1}`,
    volumeId: i < 18 ? 'v1' : 'v2',
    title: `第${i + 1}章`,
    summary: `第${i + 1}章摘要。`,
    content: `第${i + 1}章正文段落，包含丰富的中段情节与人物对话细节。`.repeat(60),
  }));
  const book = {
    bookTitle: '超长篇测试',
    globalSynopsis: '大主线总纲。',
    volumes: [
      { id: 'v1', title: '第一卷' },
      { id: 'v2', title: '第二卷' },
    ],
    chapters,
    glossary: [],
  };

  const batches = buildConsistencyAuditBatches(book, [], { scope: 'all', maxBatchChars: 16000, maxChaptersPerBatch: 12 });
  assert.ok(batches.length >= 3, `36 章长篇应自动切分为 >=3 批巡检，实际 ${batches.length} 批`);
  const coveredIds = new Set(batches.flatMap((b) => b.chapterIds));
  assert.equal(coveredIds.size, 36, '所有 36 章都应被完整覆盖无遗漏');
  assert.ok(batches[0].request.prompt.includes('第1章'), '第一批应包含第1章采样');

  // 合并跨批检出结果：相同 canonical + issueType 应合并 variants 而不重复堆叠卡片
  const merged = mergeConsistencyFindings(
    [
      {
        findingId: 'f1',
        category: 'character',
        issueType: 'ai_variant',
        canonical: '沈青舟',
        variants: ['沈轻舟'],
        allConfiguredVariants: ['沈轻舟'],
        totalHits: 2,
        chapterHits: [{ chapterId: 'ch_1', chapterTitle: '第1章', selected: true, totalHits: 2, snippets: ['a'] }],
        bookMetaHits: 0,
        bookMetaSnippets: [],
      },
    ],
    [
      {
        findingId: 'f2',
        category: 'character',
        issueType: 'ai_variant',
        canonical: '沈青舟',
        variants: ['沈青洲'],
        allConfiguredVariants: ['沈青洲'],
        totalHits: 1,
        chapterHits: [{ chapterId: 'ch_20', chapterTitle: '第20章', selected: true, totalHits: 1, snippets: ['b'] }],
        bookMetaHits: 0,
        bookMetaSnippets: [],
      },
    ]
  );

  assert.equal(merged.length, 1, '跨批同一标准名应合并为一条 Finding');
  assert.deepEqual(merged[0].variants.sort(), ['沈轻舟', '沈青洲'].sort());
  assert.equal(merged[0].chapterHits.length, 2);
  assert.equal(merged[0].totalHits, 3);
});

test('findFirstProtectedVariantOffset 跳过受保护标准词，精准定位真实误写偏移量', () => {
  const text = '卡特琳娜见到了卡特琳夫人，但账本里却误写成了卡特琳。';
  const hit = findFirstProtectedVariantOffset(text, ['卡特琳'], ['卡特琳娜', '卡特琳夫人']);
  assert.ok(hit, '应定位到真实的误写出现处');
  assert.equal(text.slice(hit.offset, hit.offset + hit.length), '卡特琳');
  assert.equal(hit.offset, text.lastIndexOf('卡特琳'), '必须跳过前两处受保护标准词与别称，定位到末尾真正的误写');
});
