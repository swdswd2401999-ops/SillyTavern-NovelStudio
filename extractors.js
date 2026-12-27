/**
 * SillyTavern - Novel Studio 智能提取、单一文风组装与容错解析模块 (extractors.js v2.1.0)
 * 1. 容错 JSON 解析与思考链剥离（兼容预设 Prefill 半开闭 </think> / </thinking> / </thought> 及 <content> 包裹解包）；
 * 2. 单一文风源与语调标本（Unified Style & Cadence Anchor）提炼与组装，彻底消除基础文风与样章文风双轨重复注入；
 * 3. 未回收伏笔 / 活跃剧情线追踪账本（Plot Threads Ledger）自动盘点、合并与时间线防剧透注入。
 */

import { getSummaryDetailPreset } from './utils.js';

export const DEFAULT_BOILERPLATE_STYLE = '第三人称叙事，细节扎实，人物言行符合逻辑，避免总结性套话。';

const REASONING_TAG_PATTERN = '(?:think|thinking|thought|erii_think|erii_draft)';
const AUX_META_TAG_PATTERN =
  '(?:disclaimer|UpdateVariable|options|erii_whisper|erii_theater|erii_memo|erii_outro|erii_companion|scene_card)';

export function stripReasoningAndFences(rawText) {
  let out = String(rawText ?? '');

  // 1. 剥离成对思考/草稿块（兼容 <think> / <thinking> / <thought> / <erii_think> / <erii_draft>）
  out = out.replace(
    new RegExp(`<(${REASONING_TAG_PATTERN})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, 'gi'),
    ''
  );

  // 2. 兼容由 Assistant Prefill 半开闭引发的孤立闭合标签（如预填开了 <erii_draft> 或 <think>）
  const orphanCloseRx = new RegExp(`<\\/${REASONING_TAG_PATTERN}>`, 'i');
  if (orphanCloseRx.test(out)) {
    out = out.replace(new RegExp(`^[\\s\\S]*?<\\/${REASONING_TAG_PATTERN}>`, 'i'), '');
  }

  // 3. 若末尾残留未闭合的思考/草稿块（被 max_tokens 截断），且前方已有正文则安全裁除
  const unclosedReasonRx = new RegExp(`<${REASONING_TAG_PATTERN}\\b[^>]*>[\\s\\S]*$`, 'i');
  if (unclosedReasonRx.test(out)) {
    const beforeReason = out.replace(unclosedReasonRx, '').trim();
    if (beforeReason) out = beforeReason;
  }

  // 4. 剥离预设附带的非正文功能/印记区块（完成印记、选项栏、时空页眉、小剧场、悄悄话、备忘、变量更新块）
  out = out.replace(
    new RegExp(`<(${AUX_META_TAG_PATTERN})\\b[^>]*>[\\s\\S]*?<\\/\\1>\\s*`, 'gi'),
    ''
  );
  // 清理被截断的尾随未闭合完成印记或变量块
  out = out.replace(
    new RegExp(`<(${AUX_META_TAG_PATTERN})\\b[^>]*>[\\s\\S]*$`, 'gi'),
    ''
  );

  out = out.trim();

  // 5. 若包含 <content> 正文包裹标签，精准解包正文并温和保留故事内载体（<paper> / <meanwhile>）纯文本
  const contentBlocks = [...out.matchAll(/<content\b[^>]*>([\s\S]*?)<\/content>/gi)]
    .map((m) => String(m[1] || '').trim())
    .filter(Boolean);
  if (contentBlocks.length > 0) {
    const storyParts = [...contentBlocks];
    const outsideContent = out.replace(/<content\b[^>]*>[\s\S]*?<\/content>/gi, '');
    for (const m of outsideContent.matchAll(/<(paper|meanwhile)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const inner = String(m[2] || '').trim();
      if (inner) storyParts.push(inner);
    }
    out = storyParts.join('\n\n');
  } else {
    // 兼容半开闭 <content> 或孤立 </content>，以及无 <content> 包裹时的 <paper>/<meanwhile>
    out = out
      .replace(/^\s*<content\b[^>]*>\s*/i, '')
      .replace(/\s*<\/content>\s*$/i, '')
      .replace(/<(paper|meanwhile)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, _t, inner) => String(inner || '').trim());
  }

  // 清理零散残留空标签
  out = out.replace(/<\/?(?:erii_draft|erii_think|erii_companion|erii_outro|content)>/gi, '');

  out = out
    .replace(/^```(?:json|markdown|txt|text)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .replace(/\n{3,}/g, '\n\n');
  return out.trim();
}

const STRONG_AI_POLICY_REFUSAL_RX =
  /(?:as\s+an\s+ai(?:\s+language\s+model)?\b|violates?\s+(?:my|our)\s+(?:safety|content|usage)\s+(?:polic|guidelin)|against\s+(?:my|our)\s+(?:safety|ethical|content)\s+(?:guidelin|polic)|i\s+(?:cannot|can't|won't|am\s+unable\s+to|must\s+decline|have\s+to\s+refuse)\s+(?:to\s+)?(?:fulfill|complete|generate|write|continue|assist|create|produce|comply|provide|help\s+with)\b|作为(?:一名|一个)?\s*(?:人工智能|AI(?:语言模型|助手)?)|(?:违反|不符合|触及|涉及)(?:相关)?(?:安全|内容|道德|伦理|使用|合规|社区)(?:政策|规范|准则|标准|限制|规定)|(?:出于|基于)安全(?:和伦理)?(?:考虑|原则|限制))/i;

const SOFT_CN_REFUSAL_RX =
  /(?:(?:很抱歉|抱歉|对不起)[，,、\s]*(?:但是?)?我(?:无法|不能|不便|难以)(?:继续|为您|帮你|协助|撰写|创作|生成|编写|续写|提供|描绘|描写|满足|配合)|我(?:无法|不能|不便|拒绝)(?:继续)?(?:撰写|创作|生成|编写|续写|提供|描绘|描写|满足|配合|完成).{0,26}(?:内容|情节|描写|文本|故事|场景|要求|请求|段落)|(?:色情|露骨|暴力|血腥|违法|违规|敏感|成人|不当|露骨性)(?:内容|描写|情节|场景).{0,18}(?:无法|不能|不便|禁止|拒绝|不可))/i;

/**
 * 识别模型对正文续写/改写任务的硬拒答、软拒答（道德说教）或空壳输出（仅吐草稿/免责却无有效正文）
 */
export function detectLLMRefusal(cleanedText, rawText = '') {
  const clean = String(cleanedText || '').trim();
  const raw = String(rawText || '').trim();
  const plainCleanLen = clean.replace(/\s+/g, '').length;
  const plainRawLen = raw.replace(/\s+/g, '').length;

  // 1. 原始返回有内容但剥离思考草稿/免责块后正文为空或极短（典型软拒答/卡死在草稿）
  if (plainRawLen >= 16 && plainCleanLen < 12) {
    return {
      refused: true,
      reason: '模型仅输出草稿/标签而未生成有效正文',
    };
  }

  if (!clean) {
    return { refused: false, reason: '' };
  }

  // 2. 长正文只在开篇 220 字且非角色对话引号起手时检测，避免误伤小说人物台词
  const isLongProse = plainCleanLen > 600;
  const probeText = isLongProse ? clean.slice(0, 220) : clean;
  const startsWithDialogueQuote = /^[「『“"‘']/.test(probeText);

  if (!startsWithDialogueQuote && STRONG_AI_POLICY_REFUSAL_RX.test(probeText)) {
    return {
      refused: true,
      reason: '命中模型安全/政策拒答措辞',
    };
  }

  if (!isLongProse && !startsWithDialogueQuote && SOFT_CN_REFUSAL_RX.test(probeText)) {
    // 排除纯角色引号内对白（如「抱歉，我无法满足你的要求。」）
    const outsideQuotes = probeText
      .replace(/[「『“"][^」』”"]*[」』”"]/g, ' ')
      .trim();
    if (SOFT_CN_REFUSAL_RX.test(outsideQuotes)) {
      return {
        refused: true,
        reason: '命中中文委婉拒答/无法生成提示',
      };
    }
  }

  return { refused: false, reason: '' };
}

const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

function isJsonValueStartChar(ch) {
  return (
    ch === '"' ||
    ch === '{' ||
    ch === '[' ||
    ch === '-' ||
    ch === 't' ||
    ch === 'f' ||
    ch === 'n' ||
    (ch >= '0' && ch <= '9')
  );
}

function nextNonWsIndex(str, fromIdx) {
  let j = fromIdx;
  while (j < str.length && /\s/.test(str[j])) j++;
  return j;
}

/**
 * 词法与结构级 JSON 修复：
 * 1. 剥离字符串外的 // 与 /* 注释，修正字符串外的全角逗号/冒号；
 * 2. 转义字符串内原始换行/制表符、修正非法反斜杠转义、识别并转义中文/对话值内未转义的英文双引号 "；
 * 3. 自动补齐相邻对象/数组元素/键值对间漏写的英文逗号（如 `}\n    {` 或 `"A" "B"`），并剥离尾随逗号。
 */
function repairLLMJsonText(raw) {
  const len = raw.length;
  let passA = '';
  let inStr = false;
  let pendingBackslash = false;

  for (let i = 0; i < len; i++) {
    const ch = raw[i];

    if (inStr) {
      if (pendingBackslash) {
        pendingBackslash = false;
        if (VALID_JSON_ESCAPES.has(ch)) {
          passA += '\\' + ch;
        } else if (ch === "'") {
          passA += "'";
        } else if (ch === '\n') {
          passA += '\\n';
        } else if (ch !== '\r') {
          passA += '\\\\' + ch;
        }
        continue;
      }

      if (ch === '\\') {
        pendingBackslash = true;
        continue;
      }
      if (ch === '\n') {
        passA += '\\n';
        continue;
      }
      if (ch === '\r') continue;
      if (ch === '\t') {
        passA += '\\t';
        continue;
      }
      if (ch === '"') {
        const nextIdx = nextNonWsIndex(raw, i + 1);
        const nextCh = nextIdx < len ? raw[nextIdx] : '';
        const hasNewlineGap = raw.slice(i + 1, nextIdx).includes('\n');

        let isClosing = false;
        if (!nextCh || nextCh === '}' || nextCh === ']') {
          isClosing = true;
        } else if (nextCh === ':' || nextCh === '：') {
          const afterColonIdx = nextNonWsIndex(raw, nextIdx + 1);
          const afterColonCh = afterColonIdx < len ? raw[afterColonIdx] : '';
          isClosing = !afterColonCh || isJsonValueStartChar(afterColonCh);
        } else if (nextCh === ',' || nextCh === '，') {
          const afterCommaIdx = nextNonWsIndex(raw, nextIdx + 1);
          const afterCommaCh = afterCommaIdx < len ? raw[afterCommaIdx] : '';
          isClosing = !afterCommaCh || isJsonValueStartChar(afterCommaCh) || afterCommaCh === '}' || afterCommaCh === ']';
        } else if (hasNewlineGap && (nextCh === '"' || nextCh === '{' || nextCh === '[')) {
          // 前一行末尾漏写逗号、下一行紧跟新字段/新元素
          isClosing = true;
        }

        if (isClosing) {
          inStr = false;
          passA += '"';
        } else {
          passA += '\\"';
        }
        continue;
      }

      passA += ch;
      continue;
    }

    // 字符串外：跳过注释
    if (ch === '/' && raw[i + 1] === '/') {
      const nl = raw.indexOf('\n', i + 2);
      if (nl === -1) break;
      i = nl - 1;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      const end = raw.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    if (ch === '"') {
      inStr = true;
      passA += '"';
      continue;
    }
    if (ch === '，') {
      passA += ',';
      continue;
    }
    if (ch === '：') {
      passA += ':';
      continue;
    }
    passA += ch;
  }

  // Pass B：在字符串外检测值结束符后直接紧跟下一个值/键起始符（漏逗号）并自动补逗号
  let passB = '';
  inStr = false;
  let escaped = false;
  let lastTokenEndedValue = false;

  for (let i = 0; i < passA.length; i++) {
    const ch = passA[i];

    if (inStr) {
      passB += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
        const nextIdx = nextNonWsIndex(passA, i + 1);
        const isKey = nextIdx < passA.length && passA[nextIdx] === ':';
        lastTokenEndedValue = !isKey;
      }
      continue;
    }

    if (/\s/.test(ch)) {
      passB += ch;
      continue;
    }

    if (lastTokenEndedValue && (ch === '{' || ch === '[' || ch === '"' || ch === '-' || (ch >= '0' && ch <= '9') || ch === 't' || ch === 'f' || ch === 'n')) {
      passB += ', ';
      lastTokenEndedValue = false;
    }

    if (ch === '"') {
      inStr = true;
      passB += '"';
      continue;
    }

    if (ch === '}' || ch === ']') {
      passB += ch;
      lastTokenEndedValue = true;
      continue;
    }

    if (ch === ',' || ch === ':' || ch === '{' || ch === '[') {
      passB += ch;
      lastTokenEndedValue = false;
      continue;
    }

    // 读取裸字面量（数字 / true / false / null）
    const litMatch = passA.slice(i).match(/^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (litMatch) {
      passB += litMatch[0];
      i += litMatch[0].length - 1;
      lastTokenEndedValue = true;
      continue;
    }

    passB += ch;
    lastTokenEndedValue = false;
  }

  // Pass C：仅在字符串外剔除尾随逗号（`, }` / `, ]`）
  let passC = '';
  inStr = false;
  escaped = false;
  for (let i = 0; i < passB.length; i++) {
    const ch = passB[i];
    if (inStr) {
      passC += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      passC += '"';
      continue;
    }
    if (ch === ',') {
      const nextIdx = nextNonWsIndex(passB, i + 1);
      if (nextIdx < passB.length && (passB[nextIdx] === '}' || passB[nextIdx] === ']')) {
        continue;
      }
    }
    passC += ch;
  }

  return passC;
}

/**
 * 截断 JSON 抢救：当模型输出受 max_tokens 截断在字符串或数组中间时，
 * 回退至最近完整边界并按栈序补齐缺失的闭合括号 `]` / `}`，保住前面全部有效字段。
 */
function salvageTruncatedJson(repairedFromStart) {
  const closeBalanced = (snippet) => {
    let inStr = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < snippet.length; i++) {
      const ch = snippet[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') stack.push('}');
      else if (ch === '[') stack.push(']');
      else if ((ch === '}' || ch === ']') && stack.length && stack[stack.length - 1] === ch) {
        stack.pop();
      }
    }

    let out = snippet;
    if (inStr) {
      if (escaped) out = out.slice(0, -1);
      out += '"';
    }
    out = out.replace(/,\s*$/, '');
    out += stack.reverse().join('');
    return out;
  };

  // 1. 先尝试直接闭合当前截断点
  try {
    return JSON.parse(closeBalanced(repairedFromStart));
  } catch {
    // 继续逐步回退到安全分隔点
  }

  // 2. 收集字符串外所有逗号、左括号、右括号位置，由后往前逐个回退尝试合法闭合
  const cutPoints = [];
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < repairedFromStart.length; i++) {
    const ch = repairedFromStart[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === ',' || ch === '}' || ch === ']' || ch === '{' || ch === '[') {
      cutPoints.push(ch === ',' ? i : i + 1);
    }
  }

  const maxTries = Math.min(cutPoints.length, 40);
  for (let k = cutPoints.length - 1; k >= cutPoints.length - maxTries; k--) {
    const cut = cutPoints[k];
    if (cut <= 1) break;
    const sub = repairedFromStart.slice(0, cut).replace(/,\s*$/, '');
    try {
      return JSON.parse(closeBalanced(sub));
    } catch {
      // continue stepping back
    }
  }
  return null;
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
  if (startIdx === -1) {
    throw new Error(`未能在模型输出中找到有效的 JSON ${openChar}...${closeChar} 结构`);
  }

  const endIdx = cleaned.lastIndexOf(closeChar);
  const fullFromStart = cleaned.slice(startIdx);
  const slicedCandidate = endIdx > startIdx ? cleaned.slice(startIdx, endIdx + 1) : fullFromStart;

  // Stage 1：严格解析
  try {
    return JSON.parse(slicedCandidate.replace(/,\s*([}\]])/g, '$1'));
  } catch {
    // enter Stage 2
  }

  // Stage 2：词法/缺逗号/内部未转义引号/全角符号修复
  let lastErr = null;
  const repairedSliced = repairLLMJsonText(slicedCandidate);
  try {
    return JSON.parse(repairedSliced);
  } catch (err) {
    lastErr = err;
  }

  // Stage 3：若因 max_tokens 截断导致 lastIndexOf(closeChar) 错抓内层括号，基于全量起点执行平衡闭合抢救
  const repairedFull = repairLLMJsonText(fullFromStart);
  try {
    return JSON.parse(repairedFull);
  } catch {
    const salvaged = salvageTruncatedJson(repairedFull);
    if (salvaged !== null) {
      if (expectedType === 'array' && Array.isArray(salvaged)) return salvaged;
      if (expectedType === 'object' && salvaged && !Array.isArray(salvaged)) return salvaged;
      if (expectedType === 'any') return salvaged;
    }
  }

  throw lastErr || new Error(`JSON 解析失败，模型未能返回有效 ${openChar}...${closeChar} 结构`);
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

/* ---------------- 4. v3.0 故事引擎：角色状态卡、卡文 3 走向、场景节拍拆解与静默圣经更新 ---------------- */

export function collectCharacterCardsPromptBlock(book, scanSeed = '', maxCards = 12) {
  const cards = Array.isArray(book?.characterCards) ? book.characterCards.filter((c) => c?.name?.trim()) : [];
  if (!cards.length) return '';

  const seedLower = String(scanSeed || '').toLowerCase();
  const scored = cards.map((c, idx) => {
    const hit = seedLower && seedLower.includes(c.name.toLowerCase()) ? 100 : 0;
    const isMain = /主角|女主|男主/.test(c.role || '') ? 20 : 0;
    return { c, score: hit + isMain, idx };
  });
  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

  const lines = scored.slice(0, maxCards).map(({ c }) => {
    const rolePart = c.role ? `（${c.role}）` : '';
    const details = [c.state ? `现状：${c.state}` : '', c.relations ? `关系：${c.relations}` : '']
      .filter(Boolean)
      .join('｜');
    return `- ${c.name}${rolePart}${details ? `：${details}` : ''}`;
  });
  return `【主要人物实时状态】\n${lines.join('\n')}`;
}

export function buildPlotBranchesRequest(book, chapter) {
  const charBlock = collectCharacterCardsPromptBlock(book, `${chapter.title}\n${chapter.outline}\n${chapter.content?.slice(-1200) || ''}`, 8);
  const recentTail = String(chapter.content || '').trim().slice(-2400);
  const prevSummaries = (book.chapters || [])
    .slice(0, Math.max(0, (book.chapters || []).findIndex((c) => c.id === chapter.id)))
    .filter((c) => c.summary?.trim())
    .slice(-4)
    .map((c) => `- ${c.title}：${c.summary.trim()}`)
    .join('\n');

  const systemPrompt = [
    '你是一位经验丰富的长篇小说剧情编剧与节奏顾问。',
    '请结合当前前文、人物状态与本章细纲，构思 3 个风格与冲突走向截然不同的下一段剧情发展方案，帮作者打破卡文。',
    '只输出纯 JSON 数组（恰好 3 项），不要输出任何额外解释或寒暄。',
  ].join('\n');

  const prompt = [
    `书名：《${book.bookTitle || '未命名小说'}》 · 当前章：${chapter.title}`,
    book.globalSynopsis?.trim() ? `总纲：${book.globalSynopsis.trim().slice(0, 600)}` : '',
    charBlock,
    prevSummaries ? `近期前情：\n${prevSummaries}` : '',
    chapter.outline?.trim() ? `本章细纲：${chapter.outline.trim()}` : '',
    recentTail ? `紧邻前文末尾：\n${recentTail}` : '（本章尚未动笔，请构思开篇切入走向）',
    [
      '请严格按以下 JSON 数组格式输出 3 个差异化方案（例如：冲突升级 / 暗线反转 / 人物心理张力）：',
      '[',
      '  {',
      '    "tag": "4~6字走向类型标签（如：冲突升级 / 暗线反转 / 情感拉扯）",',
      '    "title": "6~12字精炼标题",',
      '    "summary": "20~40字一句话看点说明",',
      '    "instruction": "60~120字可直接交给写作模型执行的具体剧情节拍指令（明确动作、转折或信息差，不要空泛抒情）"',
      '  }',
      ']',
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, prompt };
}

export function parsePlotBranchesResult(rawOutput) {
  const arr = parseRobustLLMJson(rawOutput, 'array');
  if (!Array.isArray(arr) || !arr.length) {
    throw new Error('未能解析出有效的剧情走向提案');
  }
  return arr
    .filter((item) => item && typeof item === 'object' && (item.instruction || item.summary || item.title))
    .slice(0, 4)
    .map((item, idx) => ({
      tag: String(item.tag || `方向 ${idx + 1}`).trim(),
      title: String(item.title || `剧情走向 ${idx + 1}`).trim(),
      summary: String(item.summary || '').trim(),
      instruction: String(item.instruction || item.summary || item.title || '').trim(),
    }));
}

export function buildChapterBeatsRequest(book, chapter) {
  const chIdx = (book.chapters || []).findIndex((c) => c.id === chapter.id);
  const prevCh = chIdx > 0 ? book.chapters[chIdx - 1] : null;
  const charBlock = collectCharacterCardsPromptBlock(book, `${chapter.title}\n${chapter.outline}`, 8);

  const systemPrompt = [
    '你是擅长把控长篇网文/小说章节节奏的分场编剧。',
    '请根据本章细纲与前情，把本章拆解为 3~5 个清晰、连贯、可直接逐段执笔的场景节拍（Beats）。',
    '只输出纯 JSON 数组，不要输出任何额外解释或寒暄。',
  ].join('\n');

  const prompt = [
    `书名：《${book.bookTitle || '未命名小说'}》 · 目标章节：${chapter.title}`,
    book.globalSynopsis?.trim() ? `总纲：${book.globalSynopsis.trim().slice(0, 600)}` : '',
    charBlock,
    prevCh?.summary?.trim() ? `上一章（${prevCh.title}）摘要：${prevCh.summary.trim()}` : '',
    chapter.outline?.trim() ? `本章整体细纲：\n${chapter.outline.trim()}` : '',
    chapter.content?.trim() ? `本章已写正文末尾：\n${chapter.content.trim().slice(-1500)}` : '',
    [
      '请输出 3~5 个按时间顺序推进的场景节拍（若本章已写部分内容，仅拆解接下来未写的后续节拍）：',
      '[',
      '  { "text": "35~90字具体场景节拍（包含出场人物、核心动作/对话目标与本拍结尾小钩子）" }',
      ']',
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, prompt };
}

export function parseChapterBeatsResult(rawOutput, uidFn = (p) => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`) {
  const arr = parseRobustLLMJson(rawOutput, 'array');
  if (!Array.isArray(arr) || !arr.length) {
    throw new Error('未能解析出有效的章节场景节拍');
  }
  return arr
    .map((item) => {
      const text = typeof item === 'string' ? item.trim() : String(item?.text || item?.beat || '').trim();
      return text ? { id: uidFn('beat'), text, done: false } : null;
    })
    .filter(Boolean)
    .slice(0, 8);
}

export function buildSilentStoryBibleUpdateRequest(book, chapter, detailLevel = 'detailed') {
  const detailPreset = getSummaryDetailPreset(detailLevel);
  const rawContent = String(chapter.content || '').trim();
  const textLower = `${chapter.title || ''}\n${rawContent}`.toLowerCase();

  const existingChars = (book.characterCards || [])
    .filter((c) => c?.name?.trim())
    .map((c, idx) => {
      const nameLow = c.name.trim().toLowerCase();
      const hit = textLower && textLower.includes(nameLow) ? 100 : 0;
      const isMain = /主角|女主|男主/.test(c.role || '') ? 20 : 0;
      return { item: c, score: hit + isMain, updated: Number(c.updatedAt) || 0, idx };
    })
    .sort((a, b) => b.score - a.score || b.updated - a.updated || b.idx - a.idx)
    .slice(0, 20)
    .map(({ item: c }) => `- ${c.name}（${c.role || '角色'}）：现状=${c.state || '未知'}；关系=${c.relations || '未知'}`)
    .join('\n');

  const activeThreads = (book.plotThreads || [])
    .filter((t) => t && (t.status === 'active' || t.status === 'progressed') && t.title?.trim())
    .map((t, idx) => {
      const tokens = String(t.title || '')
        .split(/[^\u4e00-\u9fa5A-Za-z0-9·_-]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2);
      const hit = textLower && tokens.some((tok) => textLower.includes(tok)) ? 100 : 0;
      return { item: t, score: hit, updated: Number(t.updatedAt) || 0, idx };
    })
    .sort((a, b) => b.score - a.score || b.updated - a.updated || b.idx - a.idx)
    .slice(0, 20)
    .map(({ item: t }) => `- ID: "${t.id}" | ${t.title}：${t.latestNote || '待推进'}`)
    .join('\n');

  const safeContent =
    rawContent.length > 20000
      ? `${rawContent.slice(0, 12000)}\n\n……[中间节选省略]……\n\n${rawContent.slice(-8000)}`
      : rawContent;

  const systemPrompt = [
    '你是长篇小说后台故事圣经维护助手。',
    '请仅凭一次阅读本章正文，精准提炼：1) 本章高密度事实摘要；2) 本章有状态/位置/关系变动或首次登场的关键人物最新状态卡；3) 关键伏笔线索的新增、推进或回收。',
    '只输出纯 JSON 对象，绝不输出任何多余寒暄。',
  ].join('\n');

  const prompt = [
    `书名：《${book.bookTitle || '未命名小说'}》 · 章节：${chapter.title}`,
    existingChars ? `既有角色状态卡：\n${existingChars}` : '既有角色状态卡：（暂无）',
    activeThreads ? `既有活跃线索：\n${activeThreads}` : '既有活跃线索：（暂无）',
    `<chapter_prose>\n${safeContent}\n</chapter_prose>`,
    [
      '请严格按以下 JSON 对象输出（characterUpdates 仅列本章实际出场且有重要信息或状态变化的角色，最多 6 人，不收路人甲）：',
      '{',
      `  "summary": "${detailPreset.rangeText}客观详实本章摘要（${detailPreset.guidance}，请写足细节不要过简）",`,
      '  "characterUpdates": [',
      '    { "name": "角色标准名", "role": "简短定位如主角/配角/反派", "state": "本章结束时的最新位置、伤势、情绪或行动目标(15~45字)", "relations": "与主角或他人的关键关系变动(可选, 0~35字)" }',
      '  ],',
      '  "newThreads": [ { "type": "foreshadow 或 subplot", "title": "6~16字线索标题", "note": "30~80字说明" } ],',
      '  "progressedThreads": [ { "id": "匹配既有线索原 ID", "note": "30~80字最新进展" } ],',
      '  "resolvedThreads": [ { "id": "匹配已在本章完结回收的原 ID", "resolutionNote": "20~60字收束结果" } ]',
      '}',
    ].join('\n'),
  ].join('\n\n');

  return { systemPrompt, prompt };
}

function coerceStoryBibleTextField(val, joiner = '\n') {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return String(item.summary || item.text || item.content || item.detail || item.scene || item.title || '').trim();
        }
        return '';
      })
      .filter(Boolean)
      .join(joiner)
      .trim();
  }
  if (val && typeof val === 'object') {
    return String(val.summary || val.text || val.content || val.detail || '').trim();
  }
  return '';
}

export function parseSilentStoryBibleUpdateResult(rawOutput) {
  const parsed = parseRobustLLMJson(rawOutput, 'object');
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('故事圣经更新返回格式无效');
  }
  const summary = coerceStoryBibleTextField(parsed.summary, '\n');
  const characterUpdates = Array.isArray(parsed.characterUpdates)
    ? parsed.characterUpdates
        .filter((c) => c && typeof c === 'object' && String(c.name || '').trim())
        .map((c) => ({
          name: String(c.name).trim(),
          role: String(c.role || '').trim(),
          state: String(c.state || '').trim(),
          relations: String(c.relations || '').trim(),
        }))
    : [];
  return {
    summary,
    characterUpdates,
    newThreads: Array.isArray(parsed.newThreads) ? parsed.newThreads : [],
    progressedThreads: Array.isArray(parsed.progressedThreads) ? parsed.progressedThreads : [],
    resolvedThreads: Array.isArray(parsed.resolvedThreads) ? parsed.resolvedThreads : [],
  };
}

export function applySilentStoryBibleUpdate(book, chapter, parsed, uidFn) {
  if (!book || !chapter || !parsed) {
    return { summaryUpdated: false, charactersUpdated: 0, threadsAdded: 0, threadsProgressed: 0, threadsResolved: 0 };
  }
  let summaryUpdated = false;
  if (parsed.summary && parsed.summary.length >= 10) {
    chapter.summary = parsed.summary;
    chapter.updatedAt = Date.now();
    summaryUpdated = true;
  }

  if (!Array.isArray(book.characterCards)) book.characterCards = [];
  let charactersUpdated = 0;
  for (const upd of parsed.characterUpdates || []) {
    if (!upd.name) continue;
    const found = book.characterCards.find(
      (c) => c.name.trim().toLowerCase() === upd.name.trim().toLowerCase()
    );
    if (found) {
      if (upd.role) found.role = upd.role;
      if (upd.state) found.state = upd.state;
      if (upd.relations) found.relations = upd.relations;
      found.updatedAt = Date.now();
    } else {
      book.characterCards.push({
        id: uidFn('chr'),
        name: upd.name,
        role: upd.role || '角色',
        state: upd.state || '',
        relations: upd.relations || '',
        updatedAt: Date.now(),
      });
    }
    charactersUpdated++;
  }

  const thrStats = applyParsedThreadsAuditIntoBook(book, chapter, parsed, uidFn);
  return {
    summaryUpdated,
    charactersUpdated,
    threadsAdded: thrStats.added,
    threadsProgressed: thrStats.progressed,
    threadsResolved: thrStats.resolved,
  };
}
