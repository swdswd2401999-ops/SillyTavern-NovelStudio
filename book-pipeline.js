/**
 * SillyTavern - Novel Studio (v4.0.0)
 * 拆书流水线、跨章世界书聚合去重、后续大纲规划与任意章节魔改分叉引擎（纯逻辑深模块，零 DOM 依赖）
 */

import { countWords, getSummaryDetailPreset } from './utils.js';
import {
  parseRobustLLMJson,
  applySilentStoryBibleUpdate,
  collectPlotThreadsPromptBlock,
  collectCharacterCardsPromptBlock,
} from './extractors.js';

const VALID_WI_CATS = new Set(['角色', '地点', '物品', '设定']);

function normalizeWiCategory(cat) {
  const s = String(cat || '').trim();
  if (VALID_WI_CATS.has(s)) return s;
  if (/人物|角色|主角|配角|反派/.test(s)) return '角色';
  if (/地|城|宗门|势力|国家|门派|组织/.test(s)) return /势力|宗门|门派|组织/.test(s) ? '设定' : '地点';
  if (/物|器|剑|宝|功法|武技|道具|丹/.test(s)) return '物品';
  return '设定';
}

function normalizeEntityNameKey(name) {
  return String(name || '')
    .replace(/^[\[【(（][^\]】)）]{1,10}[\]】)）]\s*/, '')
    .replace(/[\s·•・\-_—–《》「」『』""''()（）【】]/g, '')
    .trim()
    .toLowerCase();
}

function cleanEntityName(name) {
  return String(name || '')
    .replace(/^[\[【][^\]】]{1,8}[\]】]\s*/, '')
    .trim();
}

function normalizeKeysArray(rawKeys, fallbackName = '') {
  const list = Array.isArray(rawKeys)
    ? rawKeys.map((k) => String(k || '').trim())
    : String(rawKeys || '')
        .split(/[,，、;；\n]+/)
        .map((k) => k.trim());
  const out = [];
  const seen = new Set();
  const push = (k) => {
    const clean = cleanEntityName(k);
    if (!clean) return;
    const low = clean.toLowerCase();
    if (seen.has(low)) return;
    seen.add(low);
    out.push(clean);
  };
  if (fallbackName) push(fallbackName);
  for (const k of list) push(k);
  return out.slice(0, 12);
}

/**
 * 合并两段设定文本并按句去重，避免跨章汇总出现大段重复废话
 */
function mergeContentDeduplicatingSentences(existingContent, incomingContent) {
  const prev = String(existingContent || '').trim();
  const next = String(incomingContent || '').trim();
  if (!next) return prev;
  if (!prev) return next;
  if (prev.includes(next)) return prev;
  if (next.includes(prev)) return next;

  const splitSentences = (t) =>
    t
      .split(/(?<=[。！？!?；;\n])/)
      .map((s) => s.trim())
      .filter(Boolean);

  const normSent = (s) => s.replace(/[\s，,。！？!?；;：:""''「」『』]/g, '').toLowerCase();
  const prevSents = splitSentences(prev);
  const seen = new Set(prevSents.map(normSent).filter((x) => x.length >= 4));
  const additions = [];

  for (const sent of splitSentences(next)) {
    const k = normSent(sent);
    if (!k) continue;
    if (k.length >= 4 && seen.has(k)) continue;
    // 子串覆盖检查
    let covered = false;
    if (k.length >= 6) {
      for (const existingKey of seen) {
        if (existingKey.includes(k)) {
          covered = true;
          break;
        }
      }
    }
    if (!covered) {
      additions.push(sent);
      if (k.length >= 4) seen.add(k);
    }
  }

  if (!additions.length) return prev;
  return `${prev}\n${additions.join('')}`.trim();
}

/* ---------------- 1. 单章合并结构化拆书（1-Pass Combined Ingestion） ---------------- */

/**
 * 按「本章正文命中优先 + 核心主角/常驻设定优先 + 最近更新/新近出场优先」筛选已有档案清单，
 * 避免百章长篇拆书到中后期时仅截前 18/45 条而遗漏新卷实体、导致重复建条或名称分裂。
 */
export function prioritizeExistingEntitiesForChapter(book, chapterText = '', options = {}) {
  const maxChars = Math.max(1, Number(options.maxChars) || 20);
  const maxThreads = Math.max(1, Number(options.maxThreads) || 18);
  const maxPool = Math.max(1, Number(options.maxPool) || 50);
  const textLower = String(chapterText || '').toLowerCase();

  const cards = (Array.isArray(book?.characterCards) ? book.characterCards : [])
    .filter((c) => c?.name?.trim())
    .map((c, idx) => {
      const nameLow = c.name.trim().toLowerCase();
      const hit = textLower && nameLow.length >= 1 && textLower.includes(nameLow) ? 100 : 0;
      const isMain = /主角|女主|男主/.test(c.role || '') ? 20 : 0;
      const updated = Number(c.updatedAt) || 0;
      return { item: c, score: hit + isMain, updated, idx };
    })
    .sort((a, b) => b.score - a.score || b.updated - a.updated || b.idx - a.idx)
    .slice(0, maxChars)
    .map((x) => x.item);

  const threads = (Array.isArray(book?.plotThreads) ? book.plotThreads : [])
    .filter((t) => t && (t.status === 'active' || t.status === 'progressed') && t.title?.trim())
    .map((t, idx) => {
      const tokens = String(t.title || '')
        .split(/[^\u4e00-\u9fa5A-Za-z0-9·_-]+/)
        .map((s) => s.trim().toLowerCase())
        .filter((s) => s.length >= 2);
      const hit = textLower && tokens.some((tok) => textLower.includes(tok)) ? 100 : 0;
      const updated = Number(t.updatedAt) || 0;
      return { item: t, score: hit, updated, idx };
    })
    .sort((a, b) => b.score - a.score || b.updated - a.updated || b.idx - a.idx)
    .slice(0, maxThreads)
    .map((x) => x.item);

  const poolEntries = (Array.isArray(book?.ingestPool) ? book.ingestPool : [])
    .filter((e) => e?.name?.trim())
    .map((e, idx) => {
      const nameClean = e.name.trim();
      const terms = [nameClean, ...(Array.isArray(e.keys) ? e.keys : [])]
        .map((k) => String(k || '').trim().toLowerCase())
        .filter((k) => k.length >= 2 || (k.length === 1 && k === nameClean.toLowerCase()));
      const hit = textLower && terms.some((k) => textLower.includes(k)) ? 100 : 0;
      const constantBonus = e.constant ? 15 : 0;
      const updated = Number(e.updatedAt) || 0;
      const freq = Array.isArray(e.sourceChapters) ? e.sourceChapters.length : 0;
      return { item: e, score: hit + constantBonus, updated, freq, idx };
    })
    .sort((a, b) => b.score - a.score || b.updated - a.updated || b.freq - a.freq || b.idx - a.idx)
    .slice(0, maxPool)
    .map((x) => x.item);

  return { cards, threads, poolEntries };
}

/**
 * 构造单章合并提炼请求：根据用户勾选字段动态裁剪 JSON Schema，一次请求完成摘要/细纲/人物/伏笔/世界书提取
 */
export function buildChapterIngestRequest(book, chapter, options = {}) {
  const opts = {
    extractSummary: options.extractSummary !== false,
    extractOutline: options.extractOutline !== false,
    extractCharacters: options.extractCharacters !== false,
    extractThreads: options.extractThreads !== false,
    extractWorldInfo: options.extractWorldInfo !== false,
    summaryDetailLevel: options.summaryDetailLevel || 'detailed',
    wiCategories: Array.isArray(options.wiCategories) && options.wiCategories.length
      ? options.wiCategories
      : ['角色', '地点', '物品', '设定'],
  };
  const detailPreset = getSummaryDetailPreset(opts.summaryDetailLevel);

  const rawChapterText = String(chapter?.content || '').trim();
  const chapterText =
    rawChapterText.length > 20000
      ? `${rawChapterText.slice(0, 12000)}\n\n……[中间节选省略]……\n\n${rawChapterText.slice(-8000)}`
      : rawChapterText;

  const { cards: prioritizedChars, threads: prioritizedThreads, poolEntries: prioritizedPool } =
    prioritizeExistingEntitiesForChapter(book, `${chapter?.title || ''}\n${rawChapterText}`);

  const existingChars = prioritizedChars
    .map((c) => `${c.name}${c.role ? `(${c.role})` : ''}：${c.state || '未知'}`)
    .join('\n');
  const existingThreads = prioritizedThreads
    .map((t) => `- ${t.title}${t.latestNote ? `（${t.latestNote}）` : ''}`)
    .join('\n');
  const existingPoolNames = prioritizedPool
    .map((e) => `[${e.category}]${e.name}`)
    .join('、');

  const schemaLines = [];
  const ruleLines = [];

  if (opts.extractSummary) {
    schemaLines.push(`  "summary": "${detailPreset.rangeText}客观详实前情记忆摘要（${detailPreset.guidance}，请写足字数、切勿草草几句话略过）"`);
  }
  if (opts.extractOutline) {
    schemaLines.push('  "outline": "4~7条按场景顺序推进的详尽细纲（用换行分隔，每条40~80字，写清地点、出场人物、核心冲突动作与结果，例如：1. xxx\\n2. xxx）"');
  }
  if (opts.extractCharacters) {
    schemaLines.push(
      '  "characters": [{ "name": "本章实际出场的角色名", "role": "主角/女主/师父/反派/配角", "state": "本章结束时的位置、伤势、修为、心理目标或关键处境(25~70字)", "relations": "关键关系变化或互动印象(可选，<=50字)" }]'
    );
    ruleLines.push('characters 仅记录本章真正出场或状态有变的重要人物，最多 6 人，绝不收录无名路人。');
  }
  if (opts.extractThreads) {
    schemaLines.push(
      '  "threads": [{ "action": "add 或 progress 或 resolve", "title": "悬念/伏笔简明标题(<=20字)", "note": "本章埋设、推进或回收的具体详情(30~80字)" }]'
    );
    ruleLines.push('threads 仅记录值得跨章追踪的重要悬念、约定或危机，无明显伏笔则输出 []。');
  }
  if (opts.extractWorldInfo) {
    schemaLines.push(
      `  "worldEntries": [{ "category": "${opts.wiCategories.join('/')}", "name": "标准名称", "keys": ["主名", "别名或简称"], "constant": false, "content": "120~300字详实设定档案（含外貌/性格/背景/能力/关系或地点规则，仅收录本章透露的新设定或重要补充）" }]`
    );
    ruleLines.push(
      `worldEntries 仅提取属于 [${opts.wiCategories.join('、')}] 且对后续连载有长期参考价值的重要设定（角色/地点/器物功法/势力规则），每章最多 8 条；若已在下方已建档案中出现但本章补充了重要新信息，仍请沿用同一标准 name 输出增量内容以便合并。`
    );
  }

  ruleLines.push(
    '严格 JSON 语法：字符串值内部如需引号一律使用中文弯引号「」或『』，严禁在值内部出现未转义英文双引号 "；所有数组元素与字段之间务必使用英文逗号 , 分隔。'
  );

  const systemPrompt =
    '你是专业长篇小说拆书编审与世界观档案整理员。请严格按用户要求的字段输出合法 JSON 对象，信息准确客观、不脑补原文未提及的事实，严禁输出任何 JSON 以外的说明文字。';

  const contextParts = [
    `书名：《${book?.bookTitle || '未命名小说'}》`,
    `当前分析章节：${chapter?.title || '未命名章节'}`,
    opts.extractCharacters && existingChars ? `<known_characters>\n${existingChars}\n</known_characters>` : '',
    opts.extractThreads && existingThreads ? `<active_threads>\n${existingThreads}\n</active_threads>` : '',
    opts.extractWorldInfo && existingPoolNames ? `<already_collected_world_entities>\n${existingPoolNames}\n</already_collected_world_entities>` : '',
    `<chapter_content>\n${chapterText}\n</chapter_content>`,
    `<output_schema>\n请只返回一个 JSON 对象，字段如下：\n{\n${schemaLines.join(',\n')}\n}\n${ruleLines.length ? `要求：\n- ${ruleLines.join('\n- ')}` : ''}\n</output_schema>`,
  ].filter(Boolean);

  return {
    systemPrompt,
    prompt: contextParts.join('\n\n'),
  };
}

function coerceTextField(val, joiner = '\n') {
  if (typeof val === 'string') return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          return String(item.scene || item.text || item.content || item.summary || item.detail || item.title || '').trim();
        }
        return '';
      })
      .filter(Boolean)
      .join(joiner)
      .trim();
  }
  if (val && typeof val === 'object') {
    return String(val.text || val.content || val.summary || '').trim();
  }
  return '';
}

export function parseChapterIngestResult(rawText) {
  const parsed = parseRobustLLMJson(rawText, 'object');
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('拆书返回结果无法解析为 JSON 对象');
  }

  const worldEntries = Array.isArray(parsed.worldEntries)
    ? parsed.worldEntries
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const name = cleanEntityName(item.name || item.title || '');
          const content = String(item.content || item.description || '').trim();
          if (!name || !content) return null;
          const category = normalizeWiCategory(item.category);
          const keys = normalizeKeysArray(item.keys, name);
          return {
            category,
            name,
            keys,
            constant: Boolean(item.constant),
            content,
          };
        })
        .filter(Boolean)
    : [];

  const characters = Array.isArray(parsed.characters)
    ? parsed.characters
        .map((c) => ({
          name: cleanEntityName(c?.name || ''),
          role: String(c?.role || '').trim(),
          state: String(c?.state || '').trim(),
          relations: String(c?.relations || '').trim(),
        }))
        .filter((c) => c.name && (c.state || c.relations || c.role))
    : [];

  const threads = Array.isArray(parsed.threads)
    ? parsed.threads
        .map((t) => ({
          action: ['add', 'progress', 'resolve'].includes(t?.action) ? t.action : 'add',
          title: String(t?.title || '').trim(),
          note: String(t?.note || '').trim(),
        }))
        .filter((t) => t.title)
    : [];

  return {
    summary: coerceTextField(parsed.summary, '\n'),
    outline: coerceTextField(parsed.outline, '\n'),
    characters,
    threads,
    worldEntries,
  };
}

/* ---------------- 2. 跨章世界书聚合去重与写入应用 ---------------- */

export function normalizeIngestPool(rawPool, uidFn = (p) => `${p}_${Date.now()}`) {
  if (!Array.isArray(rawPool)) return [];
  const out = [];
  for (const item of rawPool) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanEntityName(item.name || '');
    const content = String(item.content || '').trim();
    if (!name || !content) continue;
    const category = normalizeWiCategory(item.category);
    out.push({
      id: item.id || uidFn('wi_pool'),
      category,
      name,
      keys: normalizeKeysArray(item.keys, name),
      constant: Boolean(item.constant),
      content,
      sourceChapters: Array.isArray(item.sourceChapters)
        ? [...new Set(item.sourceChapters.map((s) => String(s || '').trim()).filter(Boolean))]
        : [],
      checked: item.checked !== false,
    });
  }
  return out;
}

/**
 * 确定性跨章世界书聚合去重：按归一化名称或同类别关键词重叠自动聚类，去重重复句并记录出处章节
 */
export function mergeWorldInfoIntoPool(existingPool, incomingEntries, chapterTitle = '', uidFn = (p) => `${p}_${Date.now()}`) {
  const pool = normalizeIngestPool(existingPool, uidFn).map((e) => ({
    ...e,
    keys: [...e.keys],
    sourceChapters: [...e.sourceChapters],
  }));

  if (!Array.isArray(incomingEntries) || !incomingEntries.length) return pool;

  const findMatch = (entry) => {
    const targetNameKey = normalizeEntityNameKey(entry.name);
    const targetKeys = new Set(entry.keys.map(normalizeEntityNameKey).filter((k) => k.length >= 2));

    // 1. 优先精确名称匹配（忽略括号分类前缀与标点）
    let hit = pool.find((p) => normalizeEntityNameKey(p.name) === targetNameKey);
    if (hit) return hit;

    // 2. 次优：同类别且主名命中对方关键词，或双方有 >=2 字关键词交集
    hit = pool.find((p) => {
      if (p.category !== entry.category) return false;
      const pNameKey = normalizeEntityNameKey(p.name);
      if (targetKeys.has(pNameKey)) return true;
      const pKeys = new Set(p.keys.map(normalizeEntityNameKey).filter((k) => k.length >= 2));
      if (pKeys.has(targetNameKey)) return true;
      for (const k of targetKeys) {
        if (k.length >= 2 && pKeys.has(k)) return true;
      }
      return false;
    });
    return hit || null;
  };

  for (const raw of incomingEntries) {
    if (!raw || typeof raw !== 'object') continue;
    const name = cleanEntityName(raw.name || '');
    const content = String(raw.content || '').trim();
    if (!name || !content) continue;
    const category = normalizeWiCategory(raw.category);
    const keys = normalizeKeysArray(raw.keys, name);

    const existing = findMatch({ category, name, keys });
    if (existing) {
      existing.keys = normalizeKeysArray([...existing.keys, ...keys], existing.name);
      if (raw.constant) existing.constant = true;
      existing.content = mergeContentDeduplicatingSentences(existing.content, content);
      if (chapterTitle && !existing.sourceChapters.includes(chapterTitle)) {
        existing.sourceChapters.push(chapterTitle);
      }
    } else {
      pool.push({
        id: uidFn('wi_pool'),
        category,
        name,
        keys,
        constant: Boolean(raw.constant),
        content,
        sourceChapters: chapterTitle ? [chapterTitle] : [],
        checked: true,
      });
    }
  }

  return pool;
}

/**
 * 将单章拆书解析结果写入书籍对象（摘要 / 细纲 / 人物卡 / 伏笔 / 全书世界书聚合池）
 */
export function applyChapterIngestResult(book, chapter, parsed, options = {}, uidFn = (p) => `${p}_${Date.now()}`) {
  const opts = {
    extractSummary: options.extractSummary !== false,
    extractOutline: options.extractOutline !== false,
    extractCharacters: options.extractCharacters !== false,
    extractThreads: options.extractThreads !== false,
    extractWorldInfo: options.extractWorldInfo !== false,
    overwriteExisting: Boolean(options.overwriteExisting),
  };

  const stats = {
    summaryUpdated: false,
    outlineUpdated: false,
    charactersUpdated: 0,
    threadsAdded: 0,
    threadsUpdated: 0,
    worldAddedOrMerged: 0,
  };

  if (opts.extractSummary && parsed.summary && (opts.overwriteExisting || !String(chapter.summary || '').trim())) {
    chapter.summary = parsed.summary;
    stats.summaryUpdated = true;
  }

  if (opts.extractOutline && parsed.outline && (opts.overwriteExisting || !String(chapter.outline || '').trim())) {
    chapter.outline = parsed.outline;
    stats.outlineUpdated = true;
  }

  if (opts.extractCharacters || opts.extractThreads) {
    const newThreads = [];
    const progressedThreads = [];
    const resolvedThreads = [];
    if (opts.extractThreads && Array.isArray(parsed.threads)) {
      const existingThreads = Array.isArray(book.plotThreads) ? book.plotThreads : [];
      for (const t of parsed.threads) {
        if (!t?.title) continue;
        const tLow = t.title.trim().toLowerCase();
        const matched = existingThreads.find((et) => {
          const eLow = String(et.title || '').trim().toLowerCase();
          return eLow === tLow || (tLow.length >= 4 && (eLow.includes(tLow) || tLow.includes(eLow)));
        });
        if (t.action === 'resolve' && matched) {
          resolvedThreads.push({ id: matched.id, resolutionNote: t.note || '已在本章收束' });
        } else if (t.action === 'progress' && matched) {
          progressedThreads.push({ id: matched.id, note: t.note || '' });
        } else if (!matched) {
          newThreads.push({ type: 'foreshadow', title: t.title, note: t.note || '' });
        } else if (t.note) {
          progressedThreads.push({ id: matched.id, note: t.note });
        }
      }
    }

    const bibleStats = applySilentStoryBibleUpdate(
      book,
      chapter,
      {
        summary: '',
        characterUpdates: opts.extractCharacters ? parsed.characters : [],
        newThreads,
        progressedThreads,
        resolvedThreads,
      },
      uidFn
    );
    stats.charactersUpdated = bibleStats.charactersUpdated;
    stats.threadsAdded = bibleStats.threadsAdded;
    stats.threadsUpdated = bibleStats.threadsProgressed + bibleStats.threadsResolved;
  }

  if (opts.extractWorldInfo && Array.isArray(parsed.worldEntries) && parsed.worldEntries.length) {
    book.ingestPool = mergeWorldInfoIntoPool(book.ingestPool, parsed.worldEntries, chapter.title, uidFn);
    stats.worldAddedOrMerged = parsed.worldEntries.length;
  }

  chapter.updatedAt = Date.now();
  return stats;
}

/**
 * 对跨章聚合后的长篇世界书候选池执行一次 AI 精炼与再合并（去除跨章重复碎片与别名分裂）
 */
export function buildWorldInfoPolishRequest(book, poolEntries = []) {
  const itemsText = (poolEntries || [])
    .slice(0, 60)
    .map(
      (e, idx) =>
        `${idx + 1}. [${e.category}] ${e.name} | 关键词: ${(e.keys || []).join(', ')} | 出处: ${(e.sourceChapters || []).slice(0, 4).join('、') || '多章'}\n   内容: ${e.content}`
    )
    .join('\n');

  const systemPrompt =
    '你是专业世界观词典编辑。请将多章汇总得到的碎片化世界书草案整理精炼为结构清晰、无重复冗余的高质量世界书条目 JSON 数组。严禁输出除 JSON 数组外的任何文字。';

  const prompt = [
    `小说：《${book?.bookTitle || '未命名小说'}》`,
    `<raw_world_info_drafts>\n${itemsText}\n</raw_world_info_drafts>`,
    `<task>\n请完成以下整理：\n1. 若有指向同一人物/地点/器物的重复或别名分裂条目，合并为一条并汇集所有关键词；\n2. 将多章拼接的碎片句子重写为条理清晰、高信息密度的 70~200 字标准词条（保留最新状态与核心事实，不丢重要设定）；\n3. 剔除毫无长期价值的龙套或流水账细节。\n请直接输出合法 JSON 数组：\n[\n  { "category": "角色/地点/物品/设定", "name": "标准名", "keys": ["主名", "别名"], "constant": false, "content": "精炼后的设定说明" }\n]\n</task>`,
  ].join('\n\n');

  return { systemPrompt, prompt };
}

export function parseWorldInfoPolishResult(rawText, fallbackPool = [], uidFn = (p) => `${p}_${Date.now()}`) {
  const arr = parseRobustLLMJson(rawText, 'array');
  if (!Array.isArray(arr) || !arr.length) {
    return normalizeIngestPool(fallbackPool, uidFn);
  }
  const sourceMap = new Map();
  for (const old of fallbackPool || []) {
    sourceMap.set(normalizeEntityNameKey(old.name), old.sourceChapters || []);
  }

  const out = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanEntityName(item.name || '');
    const content = String(item.content || '').trim();
    if (!name || !content) continue;
    const category = normalizeWiCategory(item.category);
    const keys = normalizeKeysArray(item.keys, name);
    const inheritedSources = sourceMap.get(normalizeEntityNameKey(name)) || [];
    out.push({
      id: uidFn('wi_pool'),
      category,
      name,
      keys,
      constant: Boolean(item.constant),
      content,
      sourceChapters: [...inheritedSources],
      checked: true,
    });
  }
  return out.length ? out : normalizeIngestPool(fallbackPool, uidFn);
}

/* ---------------- 3. 全书总纲归纳与后续章节大纲规划 ---------------- */

export function buildSynopsisAndArcPlanRequest(book, options = {}) {
  const mode = options.mode === 'synopsis' ? 'synopsis' : 'next_chapters';
  const chapterCount = Math.max(1, Math.min(12, Number(options.chapterCount) || 5));
  const userDirection = String(options.userDirection || '').trim();

  const chapters = Array.isArray(book?.chapters) ? book.chapters : [];
  const digestLines = chapters
    .slice(-28)
    .map((ch, idx) => {
      const realNo = chapters.length - Math.min(chapters.length, 28) + idx + 1;
      const body = ch.summary?.trim() || ch.outline?.trim() || String(ch.content || '').trim().slice(0, 160);
      return `${realNo}. ${ch.title}：${body || '（暂无内容）'}`;
    })
    .join('\n');

  const charBlock = collectCharacterCardsPromptBlock(book, `${userDirection}\n${digestLines}`, 14);
  const { threadsPromptBlock } = collectPlotThreadsPromptBlock(book, chapters[chapters.length - 1]?.id || '', true);

  if (mode === 'synopsis') {
    return {
      systemPrompt:
        '你是资深度长篇小说策划编辑。请基于已有章节脉络与角色动态，提炼一份清晰、紧凑、便于后续长篇续写与魔改参考的「全书宏观总纲」（260~450字）。只输出总纲正文，不要寒暄与代码块。',
      prompt: [
        `书名：《${book?.bookTitle || '未命名小说'}》（当前共 ${chapters.length} 章）`,
        book?.forkOrigin?.divergencePremise ? `魔改分叉核心前提：${book.forkOrigin.divergencePremise}` : '',
        charBlock,
        threadsPromptBlock,
        `<chapters_digest>\n${digestLines}\n</chapters_digest>`,
        '请归纳核心主线冲突、世界观背景、主角当前阶段目标与尚未收束的关键局势。',
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  const nextStartNo = chapters.length + 1;
  return {
    systemPrompt:
      '你是金牌网文大纲策划师。请紧接已有剧情、人物状态与未解伏笔，规划接下来若干章节奏紧凑、悬念递进的章节标题与细纲。必须且只能输出合法 JSON 数组，禁止任何多余解释。',
    prompt: [
      `书名：《${book?.bookTitle || '未命名小说'}》（已写至第 ${chapters.length} 章）`,
      book?.globalSynopsis?.trim() ? `全书总纲：\n${book.globalSynopsis.trim()}` : '',
      book?.forkOrigin?.divergencePremise ? `魔改分叉硬前提（必须严格沿着此新轨迹推进）：\n${book.forkOrigin.divergencePremise}` : '',
      charBlock,
      threadsPromptBlock,
      `<recent_chapters_digest>\n${digestLines}\n</recent_chapters_digest>`,
      userDirection ? `<author_direction>\n作者指定的后续走向/魔改想法：\n${userDirection}\n</author_direction>` : '',
      `<task>\n请从第 ${nextStartNo} 章起，连续规划接下来的 ${chapterCount} 章大纲。每章给出有吸引力的章名（沿用本书章名风格）与 90~180 字的具体场景推进细纲（含核心冲突、角色动作与章末钩子）。\n严格输出 JSON 数组：\n[\n  { "title": "第${nextStartNo}章 章节名", "outline": "具体剧情推进细纲与章末悬念" }\n]\n</task>`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}

export function parseArcPlanResult(rawText) {
  const arr = parseRobustLLMJson(rawText, 'array');
  if (!Array.isArray(arr) || !arr.length) {
    throw new Error('未能解析出有效的后续章节大纲列表');
  }
  return arr
    .map((item, idx) => ({
      title: String(item?.title || `后续新章 ${idx + 1}`).trim(),
      outline: coerceTextField(item?.outline ?? item?.summary ?? '', '\n'),
    }))
    .filter((item) => item.title && item.outline);
}

/* ---------------- 4. 任意章节魔改分叉（What-If Storyline Forking） ---------------- */

/**
 * 从指定章节创建独立魔改分叉新书：
 * - 完整保留第 1 ~ N 章设定、世界书绑定、词表、人物状态卡、分卷与前序正文；
 * - 彻底剪除第 N 章之后的原著章节与空尾卷，绝不修改原书对象；
 * - 写入 forkOrigin 标记，将魔改前提注入分叉章细纲与导演指令，随时开写新世界线。
 */
export function createWhatIfForkBook(
  sourceBook,
  forkChapterId,
  options = {},
  uidFn = (p) => `${p}_${Date.now()}`
) {
  if (!sourceBook || !Array.isArray(sourceBook.chapters) || !sourceBook.chapters.length) {
    throw new Error('原书数据无效，无法创建魔改分叉');
  }

  const forkIdx = sourceBook.chapters.findIndex((c) => c.id === forkChapterId);
  if (forkIdx === -1) {
    throw new Error('未找到指定的分叉起始章节');
  }

  const premise = String(options.divergencePremise || '').trim();
  const keepForkChapterContent = Boolean(options.keepForkChapterContent);
  const forkSourceChapter = sourceBook.chapters[forkIdx];

  // 深拷贝隔离原书（纯 JSON 数据安全深拷贝）
  const cloned = JSON.parse(JSON.stringify(sourceBook));
  const keptChapters = cloned.chapters.slice(0, forkIdx + 1);
  const usedVolIds = new Set(keptChapters.map((c) => c.volumeId));
  const keptVolumes = (cloned.volumes || []).filter((v) => usedVolIds.has(v.id));

  const forkChapter = keptChapters[keptChapters.length - 1];
  if (!keepForkChapterContent) {
    forkChapter.content = '';
    forkChapter.summary = '';
    forkChapter.beats = [];
  }

  if (premise) {
    const divergeHeader = `【魔改分叉设定】${premise}`;
    forkChapter.outline = forkChapter.outline?.trim()
      ? `${divergeHeader}\n${keepForkChapterContent ? forkChapter.outline.trim() : ''}`.trim()
      : divergeHeader;
    forkChapter.nextBeat = premise;
  }
  forkChapter.updatedAt = Date.now();

  // 重新统计字数缓存
  let totalWords = 0;
  for (const ch of keptChapters) {
    const w = countWords(ch.content || '');
    ch._cachedWords = w;
    totalWords += w;
  }

  const defaultForkTitle = `${sourceBook.bookTitle || '原著'} · 分叉线(第${forkIdx + 1}章)`;
  const nextTitle = String(options.newTitle || '').trim() || defaultForkTitle;

  const now = Date.now();
  return {
    ...cloned,
    bookId: uidFn('book'),
    version: 12,
    bookTitle: nextTitle,
    volumes: keptVolumes.length ? keptVolumes : cloned.volumes.slice(0, 1),
    chapters: keptChapters,
    activeChapterId: forkChapter.id,
    _cachedTotalWords: totalWords,
    forkOrigin: {
      sourceBookId: sourceBook.bookId,
      sourceBookTitle: sourceBook.bookTitle || '未命名小说',
      forkChapterIndex: forkIdx + 1,
      forkChapterTitle: forkSourceChapter.title || `第${forkIdx + 1}章`,
      divergencePremise: premise,
      createdAt: now,
    },
    createdAt: now,
    updatedAt: now,
  };
}
