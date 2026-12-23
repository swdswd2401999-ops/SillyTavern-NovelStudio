/**
 * SillyTavern - Novel Studio 智能提取、单一文风组装与容错解析模块 (extractors.js v2.1.0)
 * 1. 容错 JSON 解析与思考链剥离（兼容预设 Prefill 半开闭 </think> / </thinking> / </thought> 及 <content> 包裹解包）；
 * 2. 单一文风源与语调标本（Unified Style & Cadence Anchor）提炼与组装，彻底消除基础文风与样章文风双轨重复注入；
 * 3. 未回收伏笔 / 活跃剧情线追踪账本（Plot Threads Ledger）自动盘点、合并与时间线防剧透注入。
 */

export const DEFAULT_BOILERPLATE_STYLE = '第三人称叙事，细节扎实，人物言行符合逻辑，避免总结性套话。';

export function stripReasoningAndFences(rawText) {
  let out = String(rawText ?? '');
  out = out
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<thought>[\s\S]*?<\/thought>/gi, '');

  if (/<\/(?:think|thinking|thought)>/i.test(out)) {
    out = out.replace(/^[\s\S]*?<\/(?:think|thinking|thought)>/i, '');
  }

  out = out.trim();

  const contentMatch = out.match(/^<content>\s*([\s\S]*?)\s*<\/content>$/i);
  if (contentMatch) {
    out = contentMatch[1].trim();
  } else if (/^[\s\S]+<\/content>\s*$/i.test(out) && !/<content>/i.test(out)) {
    out = out.replace(/<\/content>\s*$/i, '').trim();
  }

  out = out.replace(/^```(?:json|markdown|txt|text)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
  return out.trim();
}

export function parseRobustLLMJson(rawText, expectedType = 'any') {
  const cleaned = stripReasoningAndFences(rawText);
  if (!cleaned) {
    throw new Error('模型返回内容为空');
  }

  let openChar = '{';
  let closeChar = '}';
  if (expectedType === 'array') {
    openChar = '[';
    closeChar = ']';
  } else if (expectedType === 'any') {
    const firstArr = cleaned.indexOf('[');
    const firstObj = cleaned.indexOf('{');
    if (firstArr !== -1 && (firstObj === -1 || firstArr < firstObj)) {
      openChar = '[';
      closeChar = ']';
    }
  }

  const startIdx = cleaned.indexOf(openChar);
  const endIdx = cleaned.lastIndexOf(closeChar);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error(`未能在模型输出中找到有效的 JSON ${openChar}...${closeChar} 结构`);
  }

  let candidate = cleaned.slice(startIdx, endIdx + 1);
  candidate = candidate.replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(candidate);
  } catch {
    let inStr = false;
    let escaped = false;
    let repaired = '';
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (escaped) {
        repaired += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        repaired += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
        repaired += ch;
        continue;
      }
      if (inStr && ch === '\n') {
        repaired += '\\n';
        continue;
      }
      if (inStr && ch === '\r') {
        continue;
      }
      if (inStr && ch === '\t') {
        repaired += '\\t';
        continue;
      }
      repaired += ch;
    }
    return JSON.parse(repaired);
  }
}

/* ---------------- 1. 单一文风规范与原句节奏标本（彻底消除双轨重复注入） ---------------- */

export function buildVoiceExtractionRequest(sampleText, bookTitle = '') {
  const cleanSample = String(sampleText || '').trim().slice(0, 12000);

  const systemPrompt = [
    '你是一位顶尖的文学文体学分析专家与小说文风克隆教练。',
    '你的任务是深度剖析给定小说样章的语言指纹，生成可直接用于指导大模型模仿该作者笔触的「文风锚点规范」，并从原样章中截取一段最具代表性的原句标本。',
    '必须只输出纯 JSON 对象，严禁输出任何多余解释或寒暄。',
  ].join('\n');

  const prompt = [
    bookTitle ? `关联作品：《${bookTitle}》` : '',
    `<source_style_sample>\n${cleanSample}\n</source_style_sample>`,
    `<analysis_task>`,
    `请仔细分析 <source_style_sample> 的文字质感，严格按以下 JSON 对象格式输出：`,
    `{`,
    `  "summaryTag": "用 8~16 个字高度概括该文风标签（如：冷硬派武侠·短句快切·重感官留白）",`,
    `  "styleAnalysis": "分5条列出具体可执行的写作指令（共 220~380 字）：\\n1. 叙事视角与心理距离：...\\n2. 句式长短节奏与段落呼吸感：...\\n3. 环境与感官细节偏好（视觉/听觉/动作质感）：...\\n4. 对话口吻、潜台词与动作神态穿插比例：...\\n5. 严禁出现的违和词汇与反AI腔戒律：...",`,
    `  "representativeExcerpt": "从样章原文中一字不改地摘录最具该作者句式节奏与文笔质感的连续段落（200~360 字），优先选择动作、环境与人物反应交织的典型段落"`,
    `}`,
    `</analysis_task>`,
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, prompt };
}

export function parseVoiceExtractionResult(rawOutput, fallbackSample = '') {
  const data = parseRobustLLMJson(rawOutput, 'object');
  const summaryTag = String(data.summaryTag || '').trim();
  const bodyAnalysis = String(data.styleAnalysis || '').trim();
  const fullAnalysis =
    summaryTag && !bodyAnalysis.includes(summaryTag)
      ? `【文风基调：${summaryTag}】\n${bodyAnalysis}`
      : bodyAnalysis;

  let excerpt = String(data.representativeExcerpt || '').trim();
  if (!excerpt && fallbackSample) {
    excerpt = String(fallbackSample).trim().slice(0, 320);
  }

  return {
    summaryTag,
    styleAnalysis: fullAnalysis,
    representativeExcerpt: excerpt,
  };
}

/**
 * 合并历史遗留的 styleGuide 与 voiceProfile.styleAnalysis 为单一无重复文风源文本
 */
export function resolveUnifiedStyleText(book) {
  const guide = String(book?.styleGuide || '').trim();
  const vpAnalysis = String(book?.voiceProfile?.styleAnalysis || '').trim();

  if (!vpAnalysis) return guide;
  if (!guide || guide === DEFAULT_BOILERPLATE_STYLE) return vpAnalysis;
  if (vpAnalysis.includes(guide)) return vpAnalysis;
  if (guide.includes(vpAnalysis)) return guide;
  // 若旧版书同时手写了互不包含的补充视角说明与五维分析，无损合并为一段唯一文本
  return `${guide}\n${vpAnalysis}`;
}

/**
 * 输出单一系统文风块与可选原句节奏标本块（无论旧数据如何同步，绝不在 System Prompt 中重复输出两遍文风）
 */
export function collectVoiceAnchorBlocks(book, options = {}) {
  const { suppressDefaultBoilerplate = false } = options;
  const unifiedStyle = resolveUnifiedStyleText(book);
  const vp = book?.voiceProfile;
  const voiceEnabled = !vp || vp.enabled !== false;
  const excerpt = voiceEnabled ? String(vp?.representativeExcerpt || '').trim() : '';

  let activeStyle = voiceEnabled
    ? unifiedStyle
    : String(book?.styleGuide || '').trim() !== String(vp?.styleAnalysis || '').trim()
    ? String(book?.styleGuide || '').trim()
    : '';

  if (suppressDefaultBoilerplate && activeStyle === DEFAULT_BOILERPLATE_STYLE) {
    activeStyle = '';
  }

  const systemVoiceBlock = activeStyle
    ? `\n【本书叙事视角与文风笔触规范】\n${activeStyle}`
    : '';

  const promptVoiceSampleBlock = excerpt
    ? [
        `<voice_cadence_reference>`,
        `以下选段仅作为【句式长短、段落呼吸感、用词质感与动作对话穿插节奏】的笔触参照标本。请用完全一致的文字质感行文，但严禁照搬标本中的具体人名、地点或无关剧情：`,
        excerpt,
        `</voice_cadence_reference>`,
      ].join('\n')
    : '';

  const hasCustomVoice = Boolean(
    excerpt || (activeStyle && activeStyle !== DEFAULT_BOILERPLATE_STYLE)
  );

  return {
    unifiedStyleText: activeStyle,
    systemVoiceBlock,
    promptVoiceSampleBlock,
    isActive: hasCustomVoice,
  };
}

/* ---------------- 2. 未回收伏笔与活跃剧情线追踪账本（Plot Threads Ledger） ---------------- */

export function buildThreadsAuditRequest(book, chapter) {
  const activeThreads = (book.plotThreads || []).filter(
    (t) => t.status === 'active' || t.status === 'progressed'
  );

  const existingLedgerText = activeThreads.length
    ? activeThreads
        .map(
          (t) =>
            `- ID: "${t.id}" | 类型: ${t.type === 'subplot' ? '剧情支线' : '伏笔悬念'} | 标题: ${t.title}（初埋于：${t.plantedChapterTitle || '前文'}）| 当前进展: ${t.latestNote || '待推进'}`
        )
        .join('\n')
    : '（当前账本尚无活跃伏笔或支线）';

  const rawContent = String(chapter.content || '').trim();
  const safeContent =
    rawContent.length > 22000
      ? `${rawContent.slice(0, 13000)}\n\n……[中间节选省略]……\n\n${rawContent.slice(-9000)}`
      : rawContent;

  const systemPrompt = [
    '你是一位严谨的长篇小说剧本统筹与伏笔追踪编辑。',
    '请对照【现有活跃伏笔与剧情线账本】阅读【本章正文】，精准盘点本章新埋下的伏笔/支线、已有线索的最新实质进展，以及在本章已经彻底揭晓或完结回收的旧伏笔。',
    '只输出纯 JSON 对象，不要输出任何额外解释或寒暄。',
  ].join('\n');

  const prompt = [
    `<book_info>书名：《${book.bookTitle || '未命名小说'}》 · 盘点章节：${chapter.title}</book_info>`,
    `<existing_active_threads>\n${existingLedgerText}\n</existing_active_threads>`,
    `<chapter_prose>\n${safeContent}\n</chapter_prose>`,
    `<audit_rules>`,
    `请严格按以下原则输出 JSON 对象（宁缺毋滥，只记录对后续章节有持续影响的真正伏笔、悬念、关键道具去向、人物约定或重要支线，不要把一次性琐事当伏笔）：`,
    `{`,
    `  "newThreads": [`,
    `    {`,
    `      "type": "foreshadow 或 subplot",`,
    `      "title": "简明线索标题（6~16字，如：沈青舟隐瞒的玄铁令暗纹）",`,
    `      "note": "客观简述当前埋设的悬念、状态或未兑现约定（40~100字）"`,
    `    }`,
    `  ],`,
    `  "progressedThreads": [`,
    `    {`,
    `      "id": "必须严格匹配 existing_active_threads 中的原 ID",`,
    `      "note": "结合本章剧情更新该线索的最新进展状态（40~100字）"`,
    `    }`,
    `  ],`,
    `  "resolvedThreads": [`,
    `    {`,
    `      "id": "必须严格匹配 existing_active_threads 中已在本章彻底揭晓、填坑或完结的原 ID",`,
    `      "resolutionNote": "简述该伏笔/支线是如何揭晓或收束的（30~80字）"`,
    `    }`,
    `  ]`,
    `}`,
    `</audit_rules>`,
  ].join('\n\n');

  return { systemPrompt, prompt };
}

export function applyParsedThreadsAuditIntoBook(book, chapter, parsed, uidFn) {
  if (!parsed || typeof parsed !== 'object') {
    return { added: 0, progressed: 0, resolved: 0 };
  }
  if (!Array.isArray(book.plotThreads)) {
    book.plotThreads = [];
  }

  let added = 0;
  let progressed = 0;
  let resolved = 0;

  const newList = Array.isArray(parsed.newThreads) ? parsed.newThreads : [];
  const progList = Array.isArray(parsed.progressedThreads) ? parsed.progressedThreads : [];
  const resList = Array.isArray(parsed.resolvedThreads) ? parsed.resolvedThreads : [];

  for (const item of progList) {
    if (!item?.id) continue;
    const target = book.plotThreads.find((t) => t.id === item.id);
    if (target && item.note?.trim()) {
      target.status = 'progressed';
      target.latestNote = `【${chapter.title}进展】${String(item.note).trim()}`;
      target.updatedAt = Date.now();
      progressed++;
    }
  }

  for (const item of resList) {
    if (!item?.id) continue;
    const target = book.plotThreads.find((t) => t.id === item.id);
    if (target) {
      target.status = 'resolved';
      target.injectMode = 'guard';
      target.resolvedChapterTitle = chapter.title;
      if (item.resolutionNote?.trim()) {
        target.latestNote = `【${chapter.title}已回收】${String(item.resolutionNote).trim()}`;
      }
      target.updatedAt = Date.now();
      resolved++;
    }
  }

  const existingTitlesLower = new Set(book.plotThreads.map((t) => t.title.trim().toLowerCase()));
  for (const item of newList) {
    const cleanTitle = String(item?.title || '').trim();
    const cleanNote = String(item?.note || '').trim();
    if (!cleanTitle || !cleanNote) continue;
    if (existingTitlesLower.has(cleanTitle.toLowerCase())) continue;

    existingTitlesLower.add(cleanTitle.toLowerCase());
    book.plotThreads.unshift({
      id: uidFn('thr'),
      type: item.type === 'subplot' ? 'subplot' : 'foreshadow',
      title: cleanTitle,
      status: 'active',
      injectMode: 'guard',
      plantedChapterId: chapter.id,
      plantedChapterTitle: chapter.title,
      resolvedChapterTitle: '',
      latestNote: cleanNote,
      updatedAt: Date.now(),
    });
    added++;
  }

  return { added, progressed, resolved };
}

export function mergeThreadsAuditIntoBook(book, chapter, rawOutput, uidFn) {
  const parsed = parseRobustLLMJson(rawOutput, 'object');
  return applyParsedThreadsAuditIntoBook(book, chapter, parsed, uidFn);
}

/**
 * 3. 单次合并「章节收尾」请求（一次发送本章正文，同时完成记忆摘要提炼 + 伏笔账本盘点，输入 Token 与耗时直接减半）
 */
export function buildChapterSettleRequest(book, chapter, summaryGuidance = '') {
  const chIndex = (book.chapters || []).findIndex((c) => c.id === chapter.id);
  let prevRef = '';
  for (let i = chIndex - 1; i >= 0; i--) {
    if (book.chapters[i]?.summary?.trim()) {
      prevRef = `上一章（${book.chapters[i].title}）前情参考：${book.chapters[i].summary.trim()}`;
      break;
    }
  }

  const activeThreads = (book.plotThreads || []).filter(
    (t) => t.status === 'active' || t.status === 'progressed'
  );
  const existingLedgerText = activeThreads.length
    ? activeThreads
        .map(
          (t) =>
            `- ID: "${t.id}" | 类型: ${t.type === 'subplot' ? '剧情支线' : '伏笔悬念'} | 标题: ${t.title}（初埋于：${t.plantedChapterTitle || '前文'}）| 当前进展: ${t.latestNote || '待推进'}`
        )
        .join('\n')
    : '（当前账本尚无活跃伏笔或支线）';

  const rawContent = String(chapter.content || '').trim();
  const safeContent =
    rawContent.length > 22000
      ? `${rawContent.slice(0, 13000)}\n\n……[中间节选省略]……\n\n${rawContent.slice(-9000)}`
      : rawContent;

  const systemPrompt = [
    '你是一位严谨的长篇小说连载档案管理员与剧本伏笔统筹编辑。',
    '请仅凭一次通读本章正文，同步产出：1) 高密度事实性前情记忆摘要；2) 对照现有账本盘点的新增、推进与已回收伏笔/支线。',
    '必须只输出纯 JSON 对象，严禁输出任何多余寒暄、解释或代码块外文本。',
  ].join('\n');

  const prompt = [
    `<book_background>\n书名：《${book.bookTitle || '未命名小说'}》 · 收尾章节：${chapter.title}`,
    book.globalSynopsis?.trim() ? `全书核心设定参考：${book.globalSynopsis.trim().slice(0, 900)}` : '',
    prevRef,
    `</book_background>`,
    `<existing_active_threads>\n${existingLedgerText}\n</existing_active_threads>`,
    `<chapter_prose>\n${safeContent}\n</chapter_prose>`,
    [
      `<settle_rules>`,
      summaryGuidance ? `摘要要求补充：\n${summaryGuidance.trim()}` : '',
      `请严格输出以下结构的纯 JSON 对象：`,
      `{`,
      `  "summary": "150~260字客观陈述性记忆摘要，涵盖核心剧情冲突、人物状态/关系/情报变化与新埋线索（无文学抒情）",`,
      `  "newThreads": [`,
      `    { "type": "foreshadow 或 subplot", "title": "6~16字线索标题", "note": "40~100字悬念或未兑现约定" }`,
      `  ],`,
      `  "progressedThreads": [`,
      `    { "id": "严格匹配 existing_active_threads 中的原 ID", "note": "40~100字最新实质进展" }`,
      `  ],`,
      `  "resolvedThreads": [`,
      `    { "id": "严格匹配已在本章彻底揭晓或完结的原 ID", "resolutionNote": "30~80字收束结果" }`,
      `  ]`,
      `}`,
      `</settle_rules>`,
    ]
      .filter(Boolean)
      .join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, prompt };
}

export function parseChapterSettleResult(rawOutput) {
  const parsed = parseRobustLLMJson(rawOutput, 'object');
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('章节收尾返回结构无效');
  }
  const summary = String(parsed.summary || '').trim();
  if (summary.length < 10) {
    throw new Error('章节收尾返回摘要缺失或过短');
  }
  return {
    summary,
    newThreads: Array.isArray(parsed.newThreads) ? parsed.newThreads : [],
    progressedThreads: Array.isArray(parsed.progressedThreads) ? parsed.progressedThreads : [],
    resolvedThreads: Array.isArray(parsed.resolvedThreads) ? parsed.resolvedThreads : [],
  };
}

export function collectPlotThreadsPromptBlock(book, targetChapterId, enabled = true) {
  const allThreads = Array.isArray(book?.plotThreads) ? book.plotThreads : [];
  if (!enabled || !allThreads.length) {
    return {
      threadsPromptBlock: '',
      activeCount: 0,
      advanceCount: 0,
      visibleThreads: [],
    };
  }

  const targetIdx = book.chapters.findIndex((c) => c.id === targetChapterId);

  const visibleThreads = allThreads.filter((t) => {
    if (t.status !== 'active' && t.status !== 'progressed') return false;
    if (t.plantedChapterId && targetIdx !== -1) {
      const plantedIdx = book.chapters.findIndex((c) => c.id === t.plantedChapterId);
      if (plantedIdx !== -1 && plantedIdx > targetIdx) {
        return false;
      }
    }
    return true;
  });

  if (!visibleThreads.length) {
    return {
      threadsPromptBlock: '',
      activeCount: 0,
      advanceCount: 0,
      visibleThreads: [],
    };
  }

  const advanceList = visibleThreads.filter((t) => t.injectMode === 'advance');
  const guardList = visibleThreads.filter((t) => t.injectMode !== 'advance');

  const formatLine = (t) => {
    const tag = t.type === 'subplot' ? '支线' : '伏笔';
    const origin = t.plantedChapterTitle ? `（源自${t.plantedChapterTitle}）` : '';
    return `- [${tag}] ${t.title}${origin}：${t.latestNote || '待推进'}`;
  };

  const blocks = [];
  if (advanceList.length) {
    blocks.push(
      `【本章重点推进或回收的线索（请结合本章细纲在行文中主动展开、推进或填坑）】\n${advanceList.map(formatLine).join('\n')}`
    );
  }
  if (guardList.length) {
    blocks.push(
      `【挂起铺垫中的未回收伏笔（行文须与这些事实保持逻辑自洽，可自然侧面呼应，但在细纲未要求揭晓前严禁仓促填坑或提前泄底）】\n${guardList.slice(0, 20).map(formatLine).join('\n')}`
    );
  }

  return {
    threadsPromptBlock: `<active_plot_threads_and_foreshadowing>\n${blocks.join('\n\n')}\n</active_plot_threads_and_foreshadowing>`,
    activeCount: visibleThreads.length,
    advanceCount: advanceList.length,
    visibleThreads,
  };
}
