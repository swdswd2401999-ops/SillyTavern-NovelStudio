/**
 * SillyTavern - Novel Studio 全书人物称谓与专有名词一致性扫描及批量统一替换引擎 (consistency.js v1.9.0)
 * 核心职责：
 * 1. 维护每本书独立的「专有名词与人物称谓标准词表」（Glossary：标准名、禁用异译/误写变体、允许别称/尊称、称谓语境备注），支持与酒馆世界书一键互导；
 * 2. 双引擎一致性扫描：
 *    - 毫秒级本地扫描：检测全书（正文 + 可选细纲/摘要/分卷归档/伏笔账本）中已登记误写变体，并基于译名间隔号、编辑距离与世界书锚点自动发现疑似同音近形异译与错别字（排除方向/辈分数字对立词干扰）；
 *    - AI 深度全书巡检（走后台 utility 副通道，物理隔离正文预设与正则）：跨章节排查同人异译、人物辈分/官职/称谓前后矛盾与设定漂移，回填真实章节命中与上下文片段；
 * 3. 保护罩最长匹配批量替换引擎：优先锁定标准名与合法别称（彻底杜绝将「卡特琳娜」中的「卡特琳」二次误替换为「卡特琳娜娜」，英文词条自动校验词边界），支持按章/按条勾选替换及自动沉淀入标准词表；
 * 4. 事前约束 + 事后自愈闭环：续写与改写时按上下文相关性注入标准词表约束，生成后可选自动纠偏残留误写变体。
 */

import { parseRobustLLMJson } from './extractors.js';

export const GLOSSARY_CATEGORIES = Object.freeze({
  character: '人物与称谓',
  location: '地点与疆域',
  faction: '宗门与势力',
  item: '器物与功法',
  term: '译名与概念',
});

// 避免把「镇北王 vs 镇南王」「大长老 vs 二长老」「东山脉 vs 西山脉」误判为错别字的方位/序数/对立修饰字集合
const CONTRASTIVE_MODIFIER_CHARS = new Set(
  '东南西北上下左右前后内外大小多少新旧老幼正副男女真假生死黑白红黄蓝绿紫青金银铜铁天地日月阴阳明暗善恶好坏高低长短远近强弱贵贱一二三四五六七八九十百千万零首末次主客师徒父子母女兄弟姐妹夫妻叔伯姑舅'
);

// 常见中文虚词与高频普通字（避免锚点单字差异匹配时将「沈青的」误判为「沈青舟」的异体）
const GRAMMAR_STOP_CHARS = new Set(
  '的了着过是在有和与或把被让给向从到不没很太更最这那哪谁什么个位名条只件座处时候样种里外上下前后左右中内间边儿头子人们说道看听想知觉走来去回出进起落开合问答喊笑哭叹看望见闻'
);

// 用于在无空格中文句子中剥离音译姓名两侧紧邻介词、助词、常见动作词与标点的切分正则
const CN_CLAUSE_BOUNDARY_RX =
  /[的与和同及或向对把被让给由从到在是了着过说道问看望见听叫唤称骂杀救找等跟朝往至乃即便却又也还只都就才刚正曾已未不没很太更最这那哪谁什么，。！？；：、“”‘’"'（）()《》〈〉【】\[\]\s]+/;

function defaultUid(prefix = 'gls') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * 解析逗号、顿号、斜杠、分号或换行分隔的词条列表
 */
export function parseTermListInput(raw) {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[,，、/;|；\n\r]+/);
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function formatTermListDisplay(list) {
  return parseTermListInput(list).join('、');
}

export function normalizeGlossaryEntry(raw, uidFn = defaultUid) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const category = Object.hasOwn(GLOSSARY_CATEGORIES, obj.category) ? obj.category : 'character';
  const canonical = String(obj.canonical || obj.name || '').trim();
  const variants = parseTermListInput(obj.variants).filter((v) => v !== canonical);
  const variantSet = new Set(variants);
  const aliasesAllowed = parseTermListInput(obj.aliasesAllowed || obj.aliases).filter(
    (a) => a !== canonical && !variantSet.has(a)
  );

  return {
    id: String(obj.id || uidFn('gls')),
    category,
    canonical,
    variants,
    aliasesAllowed,
    note: String(obj.note || '').trim(),
    enabled: obj.enabled !== undefined ? Boolean(obj.enabled) : true,
    updatedAt: obj.updatedAt || Date.now(),
  };
}

export function normalizeBookGlossary(rawList, uidFn = defaultUid) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seenCanonicals = new Set();
  for (const item of rawList) {
    const entry = normalizeGlossaryEntry(item, uidFn);
    if (!entry.canonical) {
      out.push(entry);
      continue;
    }
    const key = `${entry.category}::${entry.canonical.toLowerCase()}`;
    if (seenCanonicals.has(key)) continue;
    seenCanonicals.add(key);
    out.push(entry);
  }
  return out;
}

/* ---------------- 1. 保护罩最长匹配分词与安全替换核心算法 ---------------- */

function isAsciiWordTerm(term) {
  return /^[A-Za-z0-9_]+$/.test(term);
}

function isAsciiWordChar(ch) {
  return Boolean(ch) && /^[A-Za-z0-9_]$/.test(ch);
}

function checkBoundaryValid(text, startIdx, matchLen, isAsciiWord) {
  if (!isAsciiWord) return true;
  const prevChar = startIdx > 0 ? text[startIdx - 1] : '';
  const nextChar = startIdx + matchLen < text.length ? text[startIdx + matchLen] : '';
  return !isAsciiWordChar(prevChar) && !isAsciiWordChar(nextChar);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 构建带保护罩（Protected Canonical & Allowed Aliases）的最长优先单遍扫描器
 * 解决痛点：当 canonical="卡特琳娜"、variant="卡特琳" 或 aliasesAllowed=["卡特琳夫人"] 时，
 * 原文中已正确的「卡特琳娜」「卡特琳夫人」被优先识别为保护词跳过，绝不误报违例，也绝不二次替换为「卡特琳娜娜」。
 */
function buildProtectedMatcher(variantToRuleMap, protectedTermsInput = []) {
  const tokenDefs = [];
  const seenTokens = new Map();

  for (const [variant, rule] of variantToRuleMap.entries()) {
    const cleanVar = String(variant || '').trim();
    if (!cleanVar || cleanVar === rule.canonical) continue;
    seenTokens.set(cleanVar, {
      token: cleanVar,
      type: 'replace',
      canonical: rule.canonical,
      ruleId: rule.ruleId || rule.canonical,
      isAscii: isAsciiWordTerm(cleanVar),
    });
  }

  for (const pTerm of protectedTermsInput) {
    const cleanProt = String(pTerm || '').trim();
    if (!cleanProt) continue;
    if (seenTokens.has(cleanProt)) continue;
    seenTokens.set(cleanProt, {
      token: cleanProt,
      type: 'protect',
      canonical: cleanProt,
      ruleId: '',
      isAscii: isAsciiWordTerm(cleanProt),
    });
  }

  for (const def of seenTokens.values()) {
    tokenDefs.push(def);
  }

  tokenDefs.sort((a, b) => {
    if (b.token.length !== a.token.length) return b.token.length - a.token.length;
    if (a.type !== b.type) return a.type === 'protect' ? -1 : 1;
    return a.token.localeCompare(b.token);
  });

  const replaceTokens = tokenDefs.filter((d) => d.type === 'replace');
  if (replaceTokens.length === 0) {
    return null;
  }

  const effectiveDefs = tokenDefs.filter((d) => {
    if (d.type === 'replace') return true;
    return replaceTokens.some((rt) => d.token.length > rt.token.length && d.token.includes(rt.token));
  });

  const pattern = effectiveDefs.map((d) => escapeRegExp(d.token)).join('|');
  const defMap = new Map(effectiveDefs.map((d) => [d.token, d]));

  return {
    regex: new RegExp(pattern, 'g'),
    defMap,
  };
}

/**
 * 在一段文本中统计受保护罩保护的真实变体命中位置与上下文摘要
 */
export function findProtectedVariantOccurrences(text, variants, protectedTerms = [], maxSnippets = 4) {
  const src = String(text ?? '');
  if (!src) return { hitCount: 0, matchedVariants: [], snippets: [] };

  const variantMap = new Map();
  for (const v of parseTermListInput(variants)) {
    variantMap.set(v, { canonical: '__CHECK__', ruleId: v });
  }
  const matcher = buildProtectedMatcher(variantMap, protectedTerms);
  if (!matcher) return { hitCount: 0, matchedVariants: [], snippets: [] };

  let hitCount = 0;
  const matchedSet = new Set();
  const snippets = [];

  matcher.regex.lastIndex = 0;
  let m;
  while ((m = matcher.regex.exec(src)) !== null) {
    const matchedStr = m[0];
    const def = matcher.defMap.get(matchedStr);
    if (!def || def.type === 'protect') continue;
    if (!checkBoundaryValid(src, m.index, matchedStr.length, def.isAscii)) continue;

    hitCount++;
    matchedSet.add(matchedStr);
    if (snippets.length < maxSnippets) {
      const start = Math.max(0, m.index - 18);
      const end = Math.min(src.length, m.index + matchedStr.length + 18);
      const before = src.slice(start, m.index).replace(/\s+/g, ' ');
      const after = src.slice(m.index + matchedStr.length, end).replace(/\s+/g, ' ');
      const prefix = start > 0 ? '…' : '';
      const suffix = end < src.length ? '…' : '';
      snippets.push(`${prefix}${before}【${matchedStr}】${after}${suffix}`);
    }
  }

  return {
    hitCount,
    matchedVariants: [...matchedSet],
    snippets,
  };
}

/**
 * 跳过所有受保护的标准名与合法别称，定位正文中第一处真正需要修正的误写变体字符偏移量
 */
export function findFirstProtectedVariantOffset(text, variants, protectedTerms = []) {
  const src = String(text ?? '');
  if (!src) return null;

  const variantMap = new Map();
  for (const v of parseTermListInput(variants)) {
    variantMap.set(v, { canonical: '__CHECK__', ruleId: v });
  }
  const matcher = buildProtectedMatcher(variantMap, protectedTerms);
  if (!matcher) return null;

  matcher.regex.lastIndex = 0;
  let m;
  while ((m = matcher.regex.exec(src)) !== null) {
    const matchedStr = m[0];
    const def = matcher.defMap.get(matchedStr);
    if (!def || def.type === 'protect') continue;
    if (!checkBoundaryValid(src, m.index, matchedStr.length, def.isAscii)) continue;
    return { offset: m.index, length: matchedStr.length, matched: matchedStr };
  }
  return null;
}

/**
 * 使用保护罩最长匹配执行单遍安全替换（幂等、防套娃膨胀、防跨规则串联污染）
 */
export function replaceVariantsSafely(text, rules = [], extraProtectedTerms = []) {
  const src = String(text ?? '');
  if (!src || !Array.isArray(rules) || rules.length === 0) {
    return { text: src, replacedCount: 0, hitCanonicals: [] };
  }

  const variantMap = new Map();
  const protectedTerms = [...extraProtectedTerms];

  for (const r of rules) {
    const canonical = String(r?.canonical || '').trim();
    if (!canonical) continue;
    protectedTerms.push(canonical);
    if (Array.isArray(r.aliasesAllowed)) {
      protectedTerms.push(...r.aliasesAllowed);
    }
    for (const v of parseTermListInput(r.variants)) {
      if (v && v !== canonical && !variantMap.has(v)) {
        variantMap.set(v, { canonical, ruleId: r.id || canonical });
      }
    }
  }

  const matcher = buildProtectedMatcher(variantMap, protectedTerms);
  if (!matcher) {
    return { text: src, replacedCount: 0, hitCanonicals: [] };
  }

  let replacedCount = 0;
  const hitCanonicalsSet = new Set();

  const nextText = src.replace(matcher.regex, (matchedStr, offset, whole) => {
    const def = matcher.defMap.get(matchedStr);
    if (!def || def.type === 'protect') return matchedStr;
    if (!checkBoundaryValid(whole, offset, matchedStr.length, def.isAscii)) return matchedStr;
    replacedCount++;
    hitCanonicalsSet.add(def.canonical);
    return def.canonical;
  });

  return {
    text: nextText,
    replacedCount,
    hitCanonicals: [...hitCanonicalsSet],
  };
}

export function countTermFrequency(text, term) {
  const src = String(text ?? '');
  const clean = String(term ?? '').trim();
  if (!src || !clean) return 0;
  const rx = new RegExp(escapeRegExp(clean), 'g');
  const isAscii = isAsciiWordTerm(clean);
  let count = 0;
  let m;
  while ((m = rx.exec(src)) !== null) {
    if (checkBoundaryValid(src, m.index, clean.length, isAscii)) count++;
  }
  return count;
}

/* ---------------- 2. 与酒馆世界书（World Info）一键导入词条 ---------------- */

function inferGlossaryCategoryFromWIComment(comment = '') {
  const str = String(comment || '');
  if (/地点|地域|城市|山脉|建筑|秘境|location|place/i.test(str)) return 'location';
  if (/势力|宗门|组织|家族|皇朝|门派|faction|guild/i.test(str)) return 'faction';
  if (/物品|法宝|武器|功法|技能|丹药|道具|item|skill/i.test(str)) return 'item';
  if (/设定|境界|法则|概念|译名|lore|term/i.test(str)) return 'term';
  return 'character';
}

export function seedGlossaryFromWorldInfoEntries(book, wiEntriesList = [], uidFn = defaultUid) {
  if (!book || typeof book !== 'object') return { addedCount: 0, skippedCount: 0 };
  book.glossary = normalizeBookGlossary(book.glossary, uidFn);

  const existingCanonicals = new Set(book.glossary.map((g) => g.canonical.trim().toLowerCase()).filter(Boolean));
  let addedCount = 0;
  let skippedCount = 0;

  for (const entry of wiEntriesList) {
    if (!entry || entry.disable || entry.disabled) continue;
    const rawComment = String(entry.comment || entry.name || '').trim();
    const strippedComment = rawComment
      .replace(/^(?:\[[^\]]+\]|【[^】]+】)\s*/, '')
      .split(/[—\-｜|：:]/)[0]
      .trim();

    const keys = []
      .concat(entry.key || [])
      .concat(entry.keys || [])
      .flatMap((k) => String(k).split(/[,，]/))
      .map((k) => k.trim())
      .filter(Boolean);

    const canonical = strippedComment || keys[0] || '';
    if (!canonical || canonical.length > 24) {
      skippedCount++;
      continue;
    }

    if (existingCanonicals.has(canonical.toLowerCase())) {
      skippedCount++;
      continue;
    }

    const aliasesAllowed = keys.filter((k) => k !== canonical && k.length <= 20);
    const category = inferGlossaryCategoryFromWIComment(rawComment);
    const firstSentence = String(entry.content || '')
      .trim()
      .split(/[。\n]/)[0]
      .trim()
      .slice(0, 70);

    book.glossary.push(
      normalizeGlossaryEntry(
        {
          category,
          canonical,
          variants: [],
          aliasesAllowed,
          note: firstSentence,
          enabled: true,
        },
        uidFn
      )
    );
    existingCanonicals.add(canonical.toLowerCase());
    addedCount++;
  }

  return { addedCount, skippedCount };
}

/* ---------------- 3. 本地启发式同音近形异译与错字发现引擎 ---------------- */

function normalizeMiddleDots(str) {
  return String(str || '').replace(/[•・．.]/g, '·');
}

function editDistanceAtMostOne(a, b) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return 2;

  if (la === lb) {
    let diff = 0;
    let diffA = '';
    let diffB = '';
    for (let i = 0; i < la; i++) {
      if (a[i] !== b[i]) {
        diff++;
        if (diff > 1) return 2;
        diffA = a[i];
        diffB = b[i];
      }
    }
    if (CONTRASTIVE_MODIFIER_CHARS.has(diffA) && CONTRASTIVE_MODIFIER_CHARS.has(diffB)) {
      return 2;
    }
    if (GRAMMAR_STOP_CHARS.has(diffA) || GRAMMAR_STOP_CHARS.has(diffB)) {
      return 2;
    }
    return diff;
  }

  const longer = la > lb ? a : b;
  const shorter = la > lb ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;
  let extraChar = '';
  while (i < longer.length && j < shorter.length) {
    if (longer[i] === shorter[j]) {
      i++;
      j++;
    } else {
      if (skipped) return 2;
      skipped = true;
      extraChar = longer[i];
      i++;
    }
  }
  if (!skipped) extraChar = longer[longer.length - 1];
  if (GRAMMAR_STOP_CHARS.has(extraChar) || CONTRASTIVE_MODIFIER_CHARS.has(extraChar)) return 2;
  return 1;
}

/**
 * 从无空格中文文本中精准剥离带间隔号的音译姓名（如从「记错了艾丽娅·史塔克与艾莉娅•史塔克的名字」及「艾莉娅·史塔克推开窗」中还原干净全名）
 */
function extractCleanTransliteratedNames(fullCorpus) {
  const clauses = String(fullCorpus || '').split(CN_CLAUSE_BOUNDARY_RX);
  const rawChunks = [];
  const innerDotRx = /[\u4e00-\u9fa5]{2,7}(?:[·•・][\u4e00-\u9fa5]{2,9})+/g;

  for (const cl of clauses) {
    if (!/[·•・]/.test(cl)) continue;
    let m;
    innerDotRx.lastIndex = 0;
    while ((m = innerDotRx.exec(cl)) !== null) {
      rawChunks.push(m[0]);
    }
  }

  if (!rawChunks.length) return new Map();

  // 第一遍：收集短促干净的左名与右姓词干（2~4 字高频出现，无动词黏连）
  const leftStemFreq = new Map();
  const rightStemFreq = new Map();
  for (const chunk of rawChunks) {
    const parts = chunk.split(/[·•・]/);
    const first = parts[0];
    const last = parts[parts.length - 1];
    if (first.length >= 2 && first.length <= 4) {
      leftStemFreq.set(first, (leftStemFreq.get(first) || 0) + 1);
    }
    if (last.length >= 2 && last.length <= 4) {
      rightStemFreq.set(last, (rightStemFreq.get(last) || 0) + 1);
    }
  }

  const cleanLeftStems = [...leftStemFreq.keys()].sort((a, b) => a.length - b.length);
  const cleanRightStems = [...rightStemFreq.keys()].sort((a, b) => a.length - b.length);

  // 第二遍：对齐消除两侧可能黏连的中文动词前后缀（如「史塔克推开窗」对齐到已观测姓氏「史塔克」）
  const counts = new Map();
  for (const chunk of rawChunks) {
    const sepMatch = chunk.match(/[·•・]/);
    const sep = sepMatch ? sepMatch[0] : '·';
    const parts = chunk.split(/[·•・]/);
    let first = parts[0];
    let last = parts[parts.length - 1];

    if (first.length > 3) {
      const snappedLeft = cleanLeftStems.find(
        (st) => first.length > st.length && (first.endsWith(st) || editDistanceAtMostOne(first.slice(-st.length), st) === 1)
      );
      if (snappedLeft) first = first.slice(-snappedLeft.length);
    }

    if (last.length > 3) {
      const snappedRight = cleanRightStems.find(
        (st) => last.length > st.length && (last.startsWith(st) || editDistanceAtMostOne(last.slice(0, st.length), st) === 1)
      );
      if (snappedRight) last = last.slice(0, snappedRight.length);
    }

    const rebuilt = [first, ...parts.slice(1, -1), last].join(sep);
    if (first.length >= 2 && last.length >= 2) {
      counts.set(rebuilt, (counts.get(rebuilt) || 0) + 1);
    }
  }

  return counts;
}

/**
 * 零 API 成本从全书正文中自动聚类发现：
 * 1) 西幻/日轻译名中圆点符号不统一（如「艾莉娅•史塔克」vs「艾莉娅·史塔克」）及音译近形漂移（如「艾丽娅·史塔克」）；
 * 2) 与已知词表标准名或世界书角色/专有名词仅差 1 字的疑似笔误（如「沈青舟」vs「沈轻舟」）；
 * 3) 带典型武侠/仙侠/奇幻专有后缀的四字专名近形漂移（如「青冥神剑」vs「青溟神剑」）。
 */
export function detectHeuristicTermDrifts(book, chaptersToScan = [], worldEntries = []) {
  const fullCorpus = chaptersToScan
    .map((c) => [c.title, c.outline, c.summary, c.content].filter(Boolean).join('\n'))
    .concat([book?.globalSynopsis || ''])
    .join('\n');
  if (fullCorpus.length < 20) return [];

  const glossary = normalizeBookGlossary(book?.glossary);
  const knownVariants = new Set();
  const knownAllowed = new Set();
  const anchorTerms = new Map();

  for (const g of glossary) {
    if (!g.canonical) continue;
    anchorTerms.set(g.canonical, g.category);
    knownAllowed.add(g.canonical);
    g.aliasesAllowed.forEach((a) => knownAllowed.add(a));
    g.variants.forEach((v) => knownVariants.add(v));
  }

  for (const wi of worldEntries) {
    if (!wi || wi.disable || wi.disabled) continue;
    const rawComment = String(wi.comment || wi.name || '').trim();
    const cat = inferGlossaryCategoryFromWIComment(rawComment);
    const cleanName = rawComment
      .replace(/^(?:\[[^\]]+\]|【[^】]+】)\s*/, '')
      .split(/[—\-｜|：:]/)[0]
      .trim();
    if (cleanName.length >= 2 && cleanName.length <= 12 && /^[\u4e00-\u9fa5·•・]+$/.test(cleanName)) {
      if (!anchorTerms.has(cleanName)) anchorTerms.set(cleanName, cat);
      knownAllowed.add(cleanName);
    }
    const keys = []
      .concat(wi.key || [])
      .concat(wi.keys || [])
      .flatMap((k) => String(k).split(/[,，]/))
      .map((k) => k.trim())
      .filter((k) => k.length >= 2 && k.length <= 12 && /^[\u4e00-\u9fa5·•・]+$/.test(k));
    for (const k of keys) {
      knownAllowed.add(k);
      if (!anchorTerms.has(k) && k.length >= 3) anchorTerms.set(k, cat);
    }
  }

  const candidateSuggestions = [];
  const suggestedVariantSet = new Set();

  // A. 扫描所有带间隔号的音译全名（已剥离两侧中文黏连动词/助词）
  const dotNameCounts = extractCleanTransliteratedNames(fullCorpus);
  const dotNamesSorted = [...dotNameCounts.entries()].sort((a, b) => b[1] - a[1]);
  const consumedDotNames = new Set();

  for (let i = 0; i < dotNamesSorted.length; i++) {
    const [primaryRaw, primaryFreq] = dotNamesSorted[i];
    if (consumedDotNames.has(primaryRaw)) continue;
    const primaryNorm = normalizeMiddleDots(primaryRaw);
    const canonical = anchorTerms.has(primaryNorm) ? primaryNorm : primaryRaw.includes('·') ? primaryRaw : primaryNorm;
    consumedDotNames.add(primaryRaw);

    const clusterVariants = [];
    if (primaryRaw !== canonical && !knownVariants.has(primaryRaw)) {
      clusterVariants.push(primaryRaw);
      suggestedVariantSet.add(primaryRaw);
    }

    for (let j = i + 1; j < dotNamesSorted.length; j++) {
      const [otherRaw] = dotNamesSorted[j];
      if (consumedDotNames.has(otherRaw) || otherRaw === canonical) continue;
      if (knownAllowed.has(otherRaw) || knownVariants.has(otherRaw)) continue;

      const otherNorm = normalizeMiddleDots(otherRaw);
      const isSeparatorDiffOnly = otherNorm === primaryNorm && otherRaw !== canonical;
      const isNearTranslit = editDistanceAtMostOne(primaryNorm, otherNorm) === 1;

      if (isSeparatorDiffOnly || isNearTranslit) {
        clusterVariants.push(otherRaw);
        consumedDotNames.add(otherRaw);
        suggestedVariantSet.add(otherRaw);
      }
    }

    if (clusterVariants.length > 0) {
      candidateSuggestions.push({
        category: 'character',
        canonical,
        variants: clusterVariants,
        reason: `检测到音译姓名拼写或间隔号存在 ${clusterVariants.length} 种异形变体（主名称出现 ${primaryFreq} 次）`,
      });
    }

    const firstSeg = primaryNorm.split('·')[0];
    if (firstSeg && firstSeg.length >= 3 && !anchorTerms.has(firstSeg)) {
      anchorTerms.set(firstSeg, 'character');
    }
  }

  // B. 基于已知标准名/世界书锚点（>=3字）检测正文中仅差 1 字的疑似笔误（排除已被全名音译簇覆盖的子串）
  for (const [anchor, category] of anchorTerms.entries()) {
    const cleanAnchor = anchor.trim();
    if (cleanAnchor.length < 3 || cleanAnchor.length > 8 || cleanAnchor.includes('·')) continue;
    if (!/^[\u4e00-\u9fa5]+$/.test(cleanAnchor)) continue;

    const anchorFreq = countTermFrequency(fullCorpus, cleanAnchor);
    if (anchorFreq === 0 && !glossary.some((g) => g.canonical === cleanAnchor)) continue;

    const nearCounts = new Map();
    const len = cleanAnchor.length;
    const patterns = [];
    for (let pos = 0; pos < len; pos++) {
      const pre = escapeRegExp(cleanAnchor.slice(0, pos));
      const post = escapeRegExp(cleanAnchor.slice(pos + 1));
      patterns.push(`${pre}[\\u4e00-\\u9fa5]${post}`);
    }
    const nearRx = new RegExp(patterns.join('|'), 'g');
    let nm;
    while ((nm = nearRx.exec(fullCorpus)) !== null) {
      const cand = nm[0];
      if (cand === cleanAnchor) continue;
      if (knownAllowed.has(cand) || knownVariants.has(cand) || suggestedVariantSet.has(cand)) continue;
      // 若该短名只是前面已检出的音译全名变体（如「艾丽娅·史塔克」）的前半截，跳过重复拆条
      if ([...suggestedVariantSet].some((fullV) => fullV.includes('·') && fullV.startsWith(cand + '·'))) {
        continue;
      }
      if (editDistanceAtMostOne(cleanAnchor, cand) !== 1) continue;
      nearCounts.set(cand, (nearCounts.get(cand) || 0) + 1);
    }

    if (nearCounts.size > 0) {
      const isExplicitGlossary = glossary.some((g) => g.canonical === cleanAnchor);
      const validDrifts = [...nearCounts.entries()]
        .filter(([, freq]) => isExplicitGlossary || anchorFreq >= freq * 2 || (anchorFreq >= 3 && freq === 1))
        .map(([cand]) => cand);

      if (validDrifts.length > 0) {
        validDrifts.forEach((v) => suggestedVariantSet.add(v));
        candidateSuggestions.push({
          category,
          canonical: cleanAnchor,
          variants: validDrifts,
          reason: `与设定锚点「${cleanAnchor}」（出现 ${anchorFreq} 次）仅一字之差，疑似连载笔误或同音异字`,
        });
      }
    }
  }

  // C. 无世界书场景下自动提取四字典型专名（2字专有词干 + 2字世界观后缀，绝不吞入前导动词）并检测同后缀一字漂移
  const suffixRx =
    /[\u4e00-\u9fa5]{2}(?:剑宗|仙宗|魔宗|神宗|圣地|山庄|世家|皇朝|帝国|公国|神剑|仙剑|魔剑|宝剑|神功|心法|剑诀|大阵|峡谷|山脉|秘境)/g;
  const suffixedCounts = new Map();
  let sm;
  while ((sm = suffixRx.exec(fullCorpus)) !== null) {
    const term = sm[0];
    if ([...term.slice(0, 2)].some((ch) => GRAMMAR_STOP_CHARS.has(ch))) continue;
    suffixedCounts.set(term, (suffixedCounts.get(term) || 0) + 1);
  }

  const suffixedList = [...suffixedCounts.entries()].sort((a, b) => b[1] - a[1]);
  const usedSuffixed = new Set();
  for (let i = 0; i < suffixedList.length; i++) {
    const [mainTerm, mainFreq] = suffixedList[i];
    if (mainFreq < 2 || usedSuffixed.has(mainTerm) || anchorTerms.has(mainTerm)) continue;
    const suffix2 = mainTerm.slice(-2);
    const drifts = [];
    for (let j = i + 1; j < suffixedList.length; j++) {
      const [subTerm, subFreq] = suffixedList[j];
      if (usedSuffixed.has(subTerm) || subTerm.slice(-2) !== suffix2) continue;
      if (knownAllowed.has(subTerm) || knownVariants.has(subTerm) || suggestedVariantSet.has(subTerm)) continue;
      if (mainFreq < subFreq * 2) continue;
      if (editDistanceAtMostOne(mainTerm.slice(0, -2), subTerm.slice(0, -2)) === 1) {
        drifts.push(subTerm);
        usedSuffixed.add(subTerm);
        suggestedVariantSet.add(subTerm);
      }
    }
    if (drifts.length > 0) {
      const cat = /剑|功|法|诀|阵/.test(suffix2)
        ? 'item'
        : /谷|脉|境/.test(suffix2)
        ? 'location'
        : 'faction';
      candidateSuggestions.push({
        category: cat,
        canonical: mainTerm,
        variants: drifts,
        reason: `专有名词词干高度近似（「${mainTerm}」出现 ${mainFreq} 次），疑似名称前后不一`,
      });
    }
  }

  return candidateSuggestions;
}

/* ---------------- 4. 全书一致性综合本地扫描器 ---------------- */

function getTargetChaptersByScope(book, options = {}) {
  const chapters = Array.isArray(book?.chapters) ? book.chapters : [];
  const scope = options.scope || 'all';
  if (scope === 'current' && options.activeChapterId) {
    return chapters.filter((c) => c.id === options.activeChapterId);
  }
  if (scope === 'volume' && options.activeVolumeId) {
    return chapters.filter((c) => c.volumeId === options.activeVolumeId);
  }
  return chapters;
}

function collectAllProtectedTermsFromBook(book) {
  const glossary = normalizeBookGlossary(book?.glossary);
  const terms = [];
  for (const g of glossary) {
    if (!g.canonical) continue;
    terms.push(g.canonical);
    if (Array.isArray(g.aliasesAllowed)) terms.push(...g.aliasesAllowed);
  }
  return terms;
}

export function evaluateRuleHitsAcrossBook(book, ruleSpec, options = {}) {
  const targetChapters = getTargetChaptersByScope(book, options);
  const includeMeta = options.includeMetaFields !== false;
  const baseProtected = collectAllProtectedTermsFromBook(book);
  const protectedTerms = [
    ...baseProtected,
    ruleSpec.canonical,
    ...(Array.isArray(ruleSpec.aliasesAllowed) ? ruleSpec.aliasesAllowed : []),
  ].filter(Boolean);

  const variants = parseTermListInput(ruleSpec.variants).filter((v) => v !== ruleSpec.canonical);
  if (!ruleSpec.canonical || variants.length === 0) {
    return null;
  }

  const chapterHits = [];
  const matchedVariantsAll = new Set();
  let totalHits = 0;
  let canonicalCount = 0;

  for (const ch of targetChapters) {
    canonicalCount += countTermFrequency(ch.content || '', ruleSpec.canonical);
    const proseScan = findProtectedVariantOccurrences(ch.content || '', variants, protectedTerms, 3);
    let metaHits = 0;
    const metaSnippets = [];

    if (includeMeta) {
      for (const [fKey, fLabel] of [
        ['title', '章标题'],
        ['outline', '细纲'],
        ['summary', '摘要'],
      ]) {
        const mScan = findProtectedVariantOccurrences(ch[fKey] || '', variants, protectedTerms, 1);
        if (mScan.hitCount > 0) {
          metaHits += mScan.hitCount;
          mScan.matchedVariants.forEach((v) => matchedVariantsAll.add(v));
          if (mScan.snippets[0]) metaSnippets.push(`[${fLabel}] ${mScan.snippets[0]}`);
        }
      }
    }

    proseScan.matchedVariants.forEach((v) => matchedVariantsAll.add(v));
    const chTotal = proseScan.hitCount + metaHits;
    if (chTotal > 0) {
      totalHits += chTotal;
      chapterHits.push({
        chapterId: ch.id,
        chapterTitle: ch.title || '未命名章节',
        selected: true,
        proseHits: proseScan.hitCount,
        metaHits,
        totalHits: chTotal,
        snippets: [...proseScan.snippets, ...metaSnippets].slice(0, 4),
      });
    }
  }

  let bookMetaHits = 0;
  const bookMetaSnippets = [];
  if (includeMeta && (options.scope || 'all') === 'all') {
    const synScan = findProtectedVariantOccurrences(book.globalSynopsis || '', variants, protectedTerms, 1);
    if (synScan.hitCount > 0) {
      bookMetaHits += synScan.hitCount;
      synScan.matchedVariants.forEach((v) => matchedVariantsAll.add(v));
      if (synScan.snippets[0]) bookMetaSnippets.push(`[总纲] ${synScan.snippets[0]}`);
    }
    for (const vol of book.volumes || []) {
      const vScan = findProtectedVariantOccurrences(vol.volumeSummary || '', variants, protectedTerms, 1);
      if (vScan.hitCount > 0) {
        bookMetaHits += vScan.hitCount;
        vScan.matchedVariants.forEach((v) => matchedVariantsAll.add(v));
        if (vScan.snippets[0]) bookMetaSnippets.push(`[${vol.title}归档] ${vScan.snippets[0]}`);
      }
    }
    for (const thr of book.plotThreads || []) {
      const tScan = findProtectedVariantOccurrences(
        `${thr.title || ''} ${thr.latestNote || ''}`,
        variants,
        protectedTerms,
        1
      );
      if (tScan.hitCount > 0) {
        bookMetaHits += tScan.hitCount;
        tScan.matchedVariants.forEach((v) => matchedVariantsAll.add(v));
        if (tScan.snippets[0]) bookMetaSnippets.push(`[伏笔账本] ${tScan.snippets[0]}`);
      }
    }
    totalHits += bookMetaHits;
  }

  if (totalHits === 0 && !options.keepZeroHitIssues) {
    return null;
  }

  const category = Object.hasOwn(GLOSSARY_CATEGORIES, ruleSpec.category) ? ruleSpec.category : 'character';
  return {
    findingId: ruleSpec.findingId || defaultUid('fnd'),
    category,
    categoryLabel: GLOSSARY_CATEGORIES[category],
    issueType: ruleSpec.issueType || 'glossary_violation',
    issueLabel: ruleSpec.issueLabel || '词表违例',
    canonical: ruleSpec.canonical,
    canonicalCount,
    variants: matchedVariantsAll.size > 0 ? [...matchedVariantsAll] : variants,
    allConfiguredVariants: variants,
    aliasesAllowed: parseTermListInput(ruleSpec.aliasesAllowed),
    note: String(ruleSpec.note || ruleSpec.reason || '').trim(),
    autoReplaceSafe: ruleSpec.autoReplaceSafe !== false,
    checked: ruleSpec.autoReplaceSafe !== false && totalHits > 0,
    syncToGlossary: ruleSpec.syncToGlossary !== false,
    totalHits,
    chapterHits,
    bookMetaHits,
    bookMetaSnippets,
  };
}

export function scanBookConsistencyLocal(book, options = {}) {
  if (!book) return [];
  const findings = [];
  const coveredVariants = new Set();

  if (options.customCanonical && options.customVariants) {
    const customHit = evaluateRuleHitsAcrossBook(
      book,
      {
        findingId: 'fnd_custom_quick',
        category: options.customCategory || 'character',
        issueType: 'custom_replace',
        issueLabel: '手动指定统一',
        canonical: String(options.customCanonical).trim(),
        variants: parseTermListInput(options.customVariants),
        note: '手动指定的批量统一替换规则',
        autoReplaceSafe: true,
        syncToGlossary: options.customSyncGlossary !== false,
      },
      options
    );
    if (customHit) {
      findings.push(customHit);
      customHit.variants.forEach((v) => coveredVariants.add(v));
    }
  }

  const glossary = normalizeBookGlossary(book.glossary);
  for (const entry of glossary) {
    if (!entry.enabled || !entry.canonical || entry.variants.length === 0) continue;
    const hit = evaluateRuleHitsAcrossBook(
      book,
      {
        findingId: `fnd_gls_${entry.id}`,
        category: entry.category,
        issueType: 'glossary_violation',
        issueLabel: '标准词表违例',
        canonical: entry.canonical,
        variants: entry.variants,
        aliasesAllowed: entry.aliasesAllowed,
        note: entry.note || '命中标准词表中已登记的禁用误写/旧译名',
        autoReplaceSafe: true,
        syncToGlossary: false,
      },
      options
    );
    if (hit) {
      findings.push(hit);
      hit.variants.forEach((v) => coveredVariants.add(v));
    }
  }

  if (options.includeHeuristics !== false) {
    const targetChapters = getTargetChaptersByScope(book, options);
    const suggestions = detectHeuristicTermDrifts(book, targetChapters, options.worldEntries || []);
    for (const sug of suggestions) {
      const remainingVars = sug.variants.filter((v) => !coveredVariants.has(v));
      if (!remainingVars.length) continue;
      const hit = evaluateRuleHitsAcrossBook(
        book,
        {
          category: sug.category,
          issueType: 'heuristic_drift',
          issueLabel: '疑似异译/笔误',
          canonical: sug.canonical,
          variants: remainingVars,
          note: sug.reason,
          autoReplaceSafe: true,
          syncToGlossary: true,
        },
        options
      );
      if (hit) {
        findings.push(hit);
        hit.variants.forEach((v) => coveredVariants.add(v));
      }
    }
  }

  return findings;
}

/* ---------------- 5. AI 深度全书巡检（走后台 utility 通道） ---------------- */

function buildConsistencyAuditRequestForChapters(book, targetChapters, worldEntries = [], maxTotalBudget = 22000) {
  const glossary = normalizeBookGlossary(book?.glossary);

  const glossaryDigest = glossary.length
    ? glossary
        .slice(0, 80)
        .map(
          (g) =>
            `- [${GLOSSARY_CATEGORIES[g.category]}] 标准名：${g.canonical}${
              g.aliasesAllowed.length ? `（允许别称：${g.aliasesAllowed.join('/')}）` : ''
            }${g.variants.length ? `（已知禁词：${g.variants.join('/')}）` : ''}`
        )
        .join('\n')
    : '（尚无手动登记词表）';

  const wiDigest = worldEntries.length
    ? worldEntries
        .filter((e) => e && !e.disable && !e.disabled)
        .slice(0, 80)
        .map((e) => {
          const keys = []
            .concat(e.key || [])
            .concat(e.keys || [])
            .slice(0, 4)
            .join('/');
          return `- ${e.comment || '条目'}${keys ? ` (关键词: ${keys})` : ''}`;
        })
        .join('\n')
    : '';

  const perChapterBudget = Math.max(
    450,
    Math.min(3200, Math.floor(maxTotalBudget / Math.max(1, targetChapters.length)))
  );
  const chapterSamples = [];
  let usedChars = 0;

  for (let i = 0; i < targetChapters.length && usedChars < maxTotalBudget; i++) {
    const ch = targetChapters[i];
    const sumPart = ch.summary?.trim() ? `摘要：${ch.summary.trim().slice(0, 220)}\n` : '';
    const prose = String(ch.content || '').trim();
    if (!prose && !sumPart) continue;

    const proseQuota = Math.max(200, perChapterBudget - sumPart.length);
    let proseExcerpt = '';
    if (prose.length <= proseQuota) {
      proseExcerpt = prose;
    } else if (proseQuota >= 900) {
      // 头 + 中段 + 尾三段均衡采样，避免长章节中段完全成为盲区
      const seg = Math.floor(proseQuota / 3);
      const midStart = Math.max(seg, Math.floor((prose.length - seg) / 2));
      proseExcerpt = `${prose.slice(0, seg)}\n…\n${prose.slice(midStart, midStart + seg)}\n…\n${prose.slice(-seg)}`;
    } else {
      const half = Math.floor(proseQuota / 2);
      proseExcerpt = `${prose.slice(0, half)}\n…\n${prose.slice(-half)}`;
    }

    const block = `### ${ch.title}\n${sumPart}正文采样：\n${proseExcerpt}`;
    chapterSamples.push(block);
    usedChars += block.length;
  }

  const systemPrompt = [
    '你是一位火眼金睛的长篇小说总编校与设定一致性审计专家。',
    '你的任务是通读全书各章节采样、角色世界书与既有标准词表，精准揪出长篇连载中出现的「同人/同地异译或错别字变体」「人物辈分/头衔/称谓前后矛盾」与「专有名词（宗门/器物/功法/境界）名称前后不一」。',
    '只输出纯 JSON 数组，严禁输出任何寒暄、解释或 Markdown 废话。',
  ].join('\n');

  const prompt = [
    `<book_overview>\n书名：《${book?.bookTitle || '未命名小说'}》`,
    book?.globalSynopsis?.trim() ? `全书总纲：${book.globalSynopsis.trim().slice(0, 900)}` : '',
    `</book_overview>`,
    `<registered_glossary>\n${glossaryDigest}\n</registered_glossary>`,
    wiDigest ? `<world_info_reference>\n${wiDigest}\n</world_info_reference>` : '',
    `<manuscript_cross_chapter_samples>\n${chapterSamples.join('\n\n')}\n</manuscript_cross_chapter_samples>`,
    [
      `<consistency_audit_rules>`,
      `请仔细比对前文与后文的人物姓名、音译名、亲属/师门辈分称呼、官职爵位、地名、宗门与器物功法名称，按以下原则输出 JSON 数组（若全书高度一致无任何冲突，输出空数组 []）：`,
      `1. "variants" 数组中填写必须被修正替换掉的【原书中真实逐字出现过的误写词/异译词/冲突旧称】，严禁编造原文中未出现过的词；`,
      `2. "canonical" 填写建议全书统一的【标准写法】；`,
      `3. 若某别称属于合理的剧情内简称、尊称或昵称（如主角名「沈青舟」，师尊叫他「青舟」），切勿当作错误！若一个词条既存在误写变体（如「沈轻舟」）又有合法简称（如「青舟」），把误写放入 "variants"，合法简称放入 "aliasesAllowed"；`,
      `4. 区分 "autoReplaceSafe"：`,
      `   - 若属于纯粹的姓名错字、同音异译、专有名词写偏（如把「艾莉娅」写成「艾丽娅」，把「青冥剑」写成「青溟剑」），全局直接替换安全无副作用，设 "autoReplaceSafe": true；`,
      `   - 若属于语境相关的称谓/辈分/设定前后矛盾（如前文称某人为「三师兄」后文误写为「二师兄」，而书中可能真有另一位二师兄，盲目全局替换有误伤风险），设 "autoReplaceSafe": false 并在 "reason" 中点明冲突章节与核对建议。`,
      `JSON 输出格式如下：`,
      `[`,
      `  {`,
      `    "category": "character | location | faction | item | term",`,
      `    "issueType": "ai_variant | ai_honorific_conflict",`,
      `    "canonical": "建议统一的标准名称",`,
      `    "variants": ["原文中实际出现的误写或不一致写法1", "不一致写法2"],`,
      `    "aliasesAllowed": ["允许保留的合法简称或尊称（可选）"],`,
      `    "autoReplaceSafe": true,`,
      `    "reason": "简明指出冲突细节（30~80字）"`,
      `  }`,
      `]`,
      `</consistency_audit_rules>`,
    ].join('\n'),
  ]
    .filter(Boolean)
    .join('\n\n');

  return { systemPrompt, prompt };
}

export function buildConsistencyAuditRequest(book, worldEntries = [], options = {}) {
  const targetChapters = getTargetChaptersByScope(book, options);
  return buildConsistencyAuditRequestForChapters(book, targetChapters, worldEntries, 22000);
}

/**
 * 长篇滚动分批一致性巡检构造器：
 * 超过单批舒适采样窗口时自动按章节切分多批，每批保留高密度头/中/尾采样，彻底消除百章长篇中段盲区。
 */
export function buildConsistencyAuditBatches(book, worldEntries = [], options = {}) {
  const targetChapters = getTargetChaptersByScope(book, options).filter(
    (c) => String(c.content || '').trim().length > 0 || String(c.summary || '').trim().length > 0
  );
  if (!targetChapters.length) return [];

  const maxBatchChars = Math.max(6000, Number(options.maxBatchChars) || 18000);
  const maxChaptersPerBatch = Math.max(4, Number(options.maxChaptersPerBatch) || 14);
  const groups = [];
  let curGroup = [];
  let curEstimatedChars = 0;

  for (const ch of targetChapters) {
    const chEst = Math.min(2200, String(ch.content || '').length + String(ch.summary || '').length + 120);
    if (
      curGroup.length > 0 &&
      (curGroup.length >= maxChaptersPerBatch || curEstimatedChars + chEst > maxBatchChars)
    ) {
      groups.push(curGroup);
      curGroup = [];
      curEstimatedChars = 0;
    }
    curGroup.push(ch);
    curEstimatedChars += chEst;
  }
  if (curGroup.length > 0) groups.push(curGroup);

  return groups.map((grp, idx) => ({
    batchIndex: idx + 1,
    totalBatches: groups.length,
    chapterIds: grp.map((c) => c.id),
    chapterTitles: grp.map((c) => c.title || '未命名章节'),
    request: buildConsistencyAuditRequestForChapters(book, grp, worldEntries, maxBatchChars + 4000),
  }));
}

export function mergeConsistencyFindings(existingList = [], incomingList = []) {
  const byKey = new Map();
  const orderedKeys = [];

  const absorb = (item) => {
    if (!item || !item.canonical) return;
    const key = `${item.category || 'character'}::${item.issueType || 'ai_variant'}::${String(item.canonical)
      .trim()
      .toLowerCase()}`;
    const prev = byKey.get(key);
    if (!prev) {
      const cloned = {
        ...item,
        variants: parseTermListInput(item.variants),
        allConfiguredVariants: parseTermListInput(item.allConfiguredVariants || item.variants),
        aliasesAllowed: parseTermListInput(item.aliasesAllowed),
        chapterHits: (item.chapterHits || []).map((c) => ({ ...c, snippets: [...(c.snippets || [])] })),
        bookMetaSnippets: [...(item.bookMetaSnippets || [])],
      };
      byKey.set(key, cloned);
      orderedKeys.push(key);
      return;
    }

    prev.variants = parseTermListInput([...prev.variants, ...(item.variants || [])]);
    prev.allConfiguredVariants = parseTermListInput([
      ...(prev.allConfiguredVariants || []),
      ...(item.allConfiguredVariants || item.variants || []),
    ]);
    prev.aliasesAllowed = parseTermListInput([...(prev.aliasesAllowed || []), ...(item.aliasesAllowed || [])]);

    const chMap = new Map(prev.chapterHits.map((c) => [c.chapterId, c]));
    for (const chHit of item.chapterHits || []) {
      const ex = chMap.get(chHit.chapterId);
      if (!ex) {
        const copy = { ...chHit, snippets: [...(chHit.snippets || [])] };
        prev.chapterHits.push(copy);
        chMap.set(copy.chapterId, copy);
      } else {
        ex.proseHits = Math.max(ex.proseHits || 0, chHit.proseHits || 0);
        ex.metaHits = Math.max(ex.metaHits || 0, chHit.metaHits || 0);
        ex.totalHits = Math.max(ex.totalHits || 0, chHit.totalHits || 0);
        ex.snippets = [...new Set([...(ex.snippets || []), ...(chHit.snippets || [])])].slice(0, 4);
      }
    }

    prev.bookMetaHits = Math.max(prev.bookMetaHits || 0, item.bookMetaHits || 0);
    prev.bookMetaSnippets = [...new Set([...(prev.bookMetaSnippets || []), ...(item.bookMetaSnippets || [])])].slice(0, 4);
    prev.totalHits =
      prev.chapterHits.reduce((sum, c) => sum + (c.totalHits || 0), 0) + (prev.bookMetaHits || 0);
    if (item.note && prev.note && !prev.note.includes(item.note)) {
      prev.note = `${prev.note}；${item.note}`;
    } else if (!prev.note && item.note) {
      prev.note = item.note;
    }
  };

  for (const x of existingList || []) absorb(x);
  for (const x of incomingList || []) absorb(x);
  return orderedKeys.map((k) => byKey.get(k));
}

export function parseConsistencyAuditResult(rawOutput, book, options = {}) {
  const parsed = parseRobustLLMJson(rawOutput, 'array');
  if (!Array.isArray(parsed)) return [];

  const verifiedFindings = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const canonical = String(item.canonical || '').trim();
    const variants = parseTermListInput(item.variants).filter((v) => v && v !== canonical);
    if (!canonical || !variants.length) continue;

    const isConflict = item.issueType === 'ai_honorific_conflict' || item.autoReplaceSafe === false;
    const evaluated = evaluateRuleHitsAcrossBook(
      book,
      {
        category: item.category,
        issueType: isConflict ? 'ai_honorific_conflict' : 'ai_variant',
        issueLabel: isConflict ? '称谓/设定冲突 (需核对)' : 'AI 检出异译/不一致',
        canonical,
        variants,
        aliasesAllowed: item.aliasesAllowed,
        note: String(item.reason || item.note || '').trim(),
        autoReplaceSafe: !isConflict,
        syncToGlossary: !isConflict,
      },
      options
    );

    if (evaluated && evaluated.totalHits > 0) {
      verifiedFindings.push(evaluated);
    }
  }

  return verifiedFindings;
}

/* ---------------- 6. 全书批量统一替换与自动沉淀词表 ---------------- */

export function applyBatchConsistencyReplacements(book, plans = [], options = {}) {
  if (!book || !Array.isArray(plans) || plans.length === 0) {
    return {
      totalReplacements: 0,
      proseReplacements: 0,
      metaReplacements: 0,
      touchedChapterCount: 0,
      touchedChapterIds: [],
      glossaryUpsertedCount: 0,
    };
  }

  const uidFn = options.uidFn || defaultUid;
  const applyToMeta = options.applyToMetaFields !== false;
  book.glossary = normalizeBookGlossary(book.glossary, uidFn);

  let glossaryUpsertedCount = 0;
  for (const plan of plans) {
    const canonical = String(plan?.canonical || '').trim();
    const variants = parseTermListInput(plan?.variants).filter((v) => v && v !== canonical);
    if (!canonical || !variants.length) continue;

    if (plan.syncToGlossary) {
      const existing = book.glossary.find(
        (g) => g.canonical.trim().toLowerCase() === canonical.toLowerCase()
      );
      if (existing) {
        const mergedVars = parseTermListInput([...existing.variants, ...variants]).filter(
          (v) => v !== existing.canonical
        );
        const mergedAliases = parseTermListInput([
          ...existing.aliasesAllowed,
          ...(plan.aliasesAllowed || []),
        ]).filter((a) => a !== existing.canonical && !mergedVars.includes(a));
        existing.variants = mergedVars;
        existing.aliasesAllowed = mergedAliases;
        if (!existing.note && plan.note) existing.note = String(plan.note).trim();
        existing.enabled = true;
        existing.updatedAt = Date.now();
      } else {
        book.glossary.unshift(
          normalizeGlossaryEntry(
            {
              category: plan.category || 'character',
              canonical,
              variants,
              aliasesAllowed: plan.aliasesAllowed || [],
              note: plan.note || '',
              enabled: true,
            },
            uidFn
          )
        );
      }
      glossaryUpsertedCount++;
    }
  }

  const allProtected = collectAllProtectedTermsFromBook(book);
  for (const p of plans) {
    if (p?.canonical) allProtected.push(p.canonical);
    if (Array.isArray(p?.aliasesAllowed)) allProtected.push(...p.aliasesAllowed);
  }

  let proseReplacements = 0;
  let metaReplacements = 0;
  const touchedChapterIds = new Set();

  for (const ch of book.chapters || []) {
    const activeRulesForChapter = plans.filter((p) => {
      if (!p?.canonical || !parseTermListInput(p.variants).length) return false;
      if (!Array.isArray(p.targetChapterIds)) return true;
      return p.targetChapterIds.includes(ch.id);
    });

    if (!activeRulesForChapter.length) continue;

    const proseRes = replaceVariantsSafely(ch.content || '', activeRulesForChapter, allProtected);
    if (proseRes.replacedCount > 0) {
      ch.content = proseRes.text;
      ch.updatedAt = Date.now();
      proseReplacements += proseRes.replacedCount;
      touchedChapterIds.add(ch.id);
    }

    if (applyToMeta) {
      for (const fKey of ['title', 'outline', 'summary']) {
        if (!ch[fKey]) continue;
        const mRes = replaceVariantsSafely(ch[fKey], activeRulesForChapter, allProtected);
        if (mRes.replacedCount > 0) {
          ch[fKey] = mRes.text;
          ch.updatedAt = Date.now();
          metaReplacements += mRes.replacedCount;
          touchedChapterIds.add(ch.id);
        }
      }
    }
  }

  if (applyToMeta) {
    const globalRules = plans.filter((p) => p?.canonical && parseTermListInput(p.variants).length > 0);
    if (globalRules.length > 0) {
      if (book.globalSynopsis) {
        const synRes = replaceVariantsSafely(book.globalSynopsis, globalRules, allProtected);
        if (synRes.replacedCount > 0) {
          book.globalSynopsis = synRes.text;
          metaReplacements += synRes.replacedCount;
        }
      }
      for (const vol of book.volumes || []) {
        if (!vol.volumeSummary) continue;
        const vRes = replaceVariantsSafely(vol.volumeSummary, globalRules, allProtected);
        if (vRes.replacedCount > 0) {
          vol.volumeSummary = vRes.text;
          metaReplacements += vRes.replacedCount;
        }
      }
      for (const thr of book.plotThreads || []) {
        if (thr.title) {
          const t1 = replaceVariantsSafely(thr.title, globalRules, allProtected);
          if (t1.replacedCount > 0) {
            thr.title = t1.text;
            metaReplacements += t1.replacedCount;
          }
        }
        if (thr.latestNote) {
          const t2 = replaceVariantsSafely(thr.latestNote, globalRules, allProtected);
          if (t2.replacedCount > 0) {
            thr.latestNote = t2.text;
            metaReplacements += t2.replacedCount;
          }
        }
      }
    }
  }

  return {
    totalReplacements: proseReplacements + metaReplacements,
    proseReplacements,
    metaReplacements,
    touchedChapterCount: touchedChapterIds.size,
    touchedChapterIds: [...touchedChapterIds],
    glossaryUpsertedCount,
  };
}

/* ---------------- 7. 续写/改写事前词表注入与事后自动纠偏 ---------------- */

export function collectGlossaryPromptBlock(book, scanSeed = '', enabled = true, maxBudget = 2200) {
  const glossary = normalizeBookGlossary(book?.glossary).filter((g) => g.enabled && g.canonical);
  if (!enabled || glossary.length === 0) {
    return { glossaryPromptBlock: '', activeCount: 0, injectedCount: 0 };
  }

  const seedLower = String(scanSeed || '').toLowerCase();

  const scored = glossary.map((g, idx) => {
    let score = 0;
    const allTerms = [g.canonical, ...g.aliasesAllowed, ...g.variants];
    if (seedLower && allTerms.some((t) => t && seedLower.includes(t.toLowerCase()))) {
      score += 100;
    }
    if (g.category === 'character') score += 25;
    if (g.variants.length > 0) score += 15;
    if (g.note) score += 10;
    return { entry: g, score, idx };
  });

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));

  const lines = [];
  let used = 0;
  for (const { entry } of scored) {
    const catLabel = GLOSSARY_CATEGORIES[entry.category] || '专名';
    const parts = [`- [${catLabel}] 标准写法：「${entry.canonical}」`];
    if (entry.aliasesAllowed.length > 0) {
      parts.push(`允许称谓/简称：${entry.aliasesAllowed.join(' / ')}`);
    }
    if (entry.variants.length > 0) {
      parts.push(`严禁误写为：${entry.variants.join('、')}`);
    }
    if (entry.note) {
      parts.push(`规范：${entry.note}`);
    }
    const line = parts.join(' ｜ ');
    if (used + line.length > maxBudget && lines.length > 0) break;
    lines.push(line);
    used += line.length;
  }

  if (!lines.length) {
    return { glossaryPromptBlock: '', activeCount: glossary.length, injectedCount: 0 };
  }

  const block = [
    `<terminology_and_address_consistency>`,
    `以下为本书强制统一的「人物称谓、标准译名与专有名词规范」，行文时必须一字不差地遵循标准写法与辈分称谓逻辑，绝不可出现列出的误写或异译变体：`,
    lines.join('\n'),
    `</terminology_and_address_consistency>`,
  ].join('\n');

  return {
    glossaryPromptBlock: block,
    activeCount: glossary.length,
    injectedCount: lines.length,
  };
}

export function enforceGlossaryOnProseText(text, book, enabled = true) {
  const src = String(text ?? '');
  if (!enabled || !src || !book) {
    return { text: src, fixedHits: 0, fixedTerms: [] };
  }

  const activeRules = normalizeBookGlossary(book.glossary).filter(
    (g) => g.enabled && g.canonical && g.variants.length > 0
  );
  if (activeRules.length === 0) {
    return { text: src, fixedHits: 0, fixedTerms: [] };
  }

  const allProtected = collectAllProtectedTermsFromBook(book);
  const res = replaceVariantsSafely(src, activeRules, allProtected);
  return {
    text: res.text,
    fixedHits: res.replacedCount,
    fixedTerms: res.hitCanonicals,
  };
}
