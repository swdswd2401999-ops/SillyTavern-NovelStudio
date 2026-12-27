/**
 * SillyTavern - Novel Studio 上下文检索引擎、透视镜与全书全文搜索模块 (context-engine.js v2.0.0)
 * 核心职责：
 * 1. 流式输出实时预览净化（formatStreamingPreview）：在流式生成期间动态隐藏未闭合的思考链（包括 Prefill 开启的半开闭 <thinking>），实时反馈思考字数并平滑展示已到达的正文；
 * 2. 「双层记忆金字塔 + 跨卷远期关联旧章 TF-IDF 智能唤醒」（buildSmartMemoryAndRecall）：结合章节稀有度（IDF，自动抑制每章皆出现的主角姓名噪声）与本章细纲/指令/推进伏笔/登场专名，精准唤醒早期高相关章节摘要；
 * 3. 世界书条目命中诊断与手动强挂/屏蔽控制（evaluateWorldInfoEntriesWithOverrides）：支持按条目设置 自动 / 强挂(Pin) / 屏蔽(Mute)，输出精确命中关键词与字数占用；
 * 4. 上下文透视镜配额计算（buildContextInspectorReport）：估算中英混合 Token 与各层字数占比，呈现完整消息栈；
 * 5. 全书毫秒级全文检索（searchAcrossBook）：跨分卷检索正文、章标题、细纲与记忆摘要，返回精确字符偏移量与高亮上下文片段供一键跳转定位。
 */

const STOP_PHRASE_CHARS = new Set(
  '的了着过是在有和与或把被让给向从到不没很太更最这那哪谁什么个位名条只件座处时候样种里外上下前后左右中内间边儿头子人们说道看听想知觉走来去回出进起落开合问答喊笑哭叹看望见闻章节卷第需要继续进行开始出现进入离开回到他们她们我们你们自己一个一些已经虽然但是因为所以如果然后之后之前突然忽然立刻马上'
);

const EN_STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'with', 'this', 'from', 'have', 'were', 'been', 'they', 'them',
  'their', 'there', 'where', 'when', 'what', 'which', 'will', 'would', 'could', 'should', 'into',
  'about', 'after', 'before', 'under', 'over', 'again', 'then', 'than', 'some', 'such', 'only',
  'very', 'just', 'more', 'most', 'also', 'chapter', 'volume', 'part', 'scene', 'story',
]);

export function estimateTokens(text) {
  const src = String(text ?? '');
  if (!src) return 0;
  let cjkCount = 0;
  let otherChars = 0;
  for (let i = 0; i < src.length; i++) {
    const code = src.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount++;
    } else if (code > 32) {
      otherChars++;
    }
  }
  return Math.max(1, Math.round(cjkCount * 0.85 + otherChars * 0.3));
}

export function countPlainChars(text) {
  if (!text) return 0;
  return String(text).replace(/\s+/g, '').length;
}

/* ---------------- 1. 流式生成实时预览净化器 ---------------- */

const STREAM_REASON_TAG = '(?:think|thinking|thought|erii_think|erii_draft)';
const STREAM_AUX_META_TAG =
  '(?:disclaimer|UpdateVariable|options|erii_whisper|erii_theater|erii_memo|erii_outro|erii_companion|scene_card)';

export function formatStreamingPreview(rawAccumulated, stripThink = true, rawPrefill = '') {
  const raw = String(rawAccumulated ?? '');
  if (!raw) {
    return {
      previewText: '',
      reasoningActive: false,
      thinkingChars: 0,
      proseChars: 0,
    };
  }

  if (!stripThink) {
    const plain = raw.replace(/^```(?:markdown|txt|text)?\s*\n?/i, '').replace(/\n?```\s*$/i, '');
    return {
      previewText: plain,
      reasoningActive: false,
      thinkingChars: 0,
      proseChars: countPlainChars(plain),
    };
  }

  let working = raw;
  let thinkingChars = 0;
  let reasoningActive = false;

  working = working.replace(
    new RegExp(`<(${STREAM_REASON_TAG})\\b[^>]*>([\\s\\S]*?)<\\/\\1>`, 'gi'),
    (_, _tag, inner) => {
      thinkingChars += countPlainChars(inner);
      return '';
    }
  );

  const prefillStartedThink = new RegExp(
    `<${STREAM_REASON_TAG}\\b[^>]*>(?![\\s\\S]*<\\/${STREAM_REASON_TAG}>)`,
    'i'
  ).test(String(rawPrefill || ''));

  const closeTagMatch = working.match(new RegExp(`<\\/${STREAM_REASON_TAG}>`, 'i'));
  if (closeTagMatch) {
    const closeEnd = closeTagMatch.index + closeTagMatch[0].length;
    thinkingChars += countPlainChars(working.slice(0, closeTagMatch.index));
    working = working.slice(closeEnd);
  } else if (prefillStartedThink) {
    thinkingChars += countPlainChars(working);
    return {
      previewText: '',
      reasoningActive: true,
      thinkingChars,
      proseChars: 0,
    };
  }

  const openTagMatch = working.match(new RegExp(`<${STREAM_REASON_TAG}\\b[^>]*>`, 'i'));
  if (openTagMatch) {
    thinkingChars += countPlainChars(working.slice(openTagMatch.index + openTagMatch[0].length));
    working = working.slice(0, openTagMatch.index);
    reasoningActive = true;
  }

  // 流式阶段实时隐藏预设附带的非正文功能块（含正在流式输出尚未闭合的尾随块）
  working = working
    .replace(new RegExp(`<(${STREAM_AUX_META_TAG})\\b[^>]*>[\\s\\S]*?<\\/\\1>\\s*`, 'gi'), '')
    .replace(new RegExp(`<(${STREAM_AUX_META_TAG})\\b[^>]*>[\\s\\S]*$`, 'gi'), '');

  // 流式阶段温和解包 <content> / <paper> / <meanwhile>
  working = working
    .replace(/<content\b[^>]*>\s*/gi, '')
    .replace(/\s*<\/content>/gi, '')
    .replace(/<(paper|meanwhile)\b[^>]*>\s*/gi, '\n\n')
    .replace(/\s*<\/(?:paper|meanwhile)>/gi, '')
    .replace(/<\/?(?:content|con|co|c|disclaimer|dis|options|opt|erii_[a-z_]*|scene_card|UpdateVariable)?$/i, '')
    .replace(/^```(?:markdown|txt|text)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimStart();

  return {
    previewText: working,
    reasoningActive,
    thinkingChars,
    proseChars: countPlainChars(working),
  };
}

/**
 * 续写「首句复读前文」自动去重器：
 * 检测 AI 续写开头是否原样复读了前文末尾的完整句子或连续尾缀（>= 6 个有效字符），
 * 命中后自动平滑剥离复读前缀（绝不误删短句或把整段剥空）。
 */
export function stripLeadingContinuationOverlap(precedingText, continuationText) {
  const prev = String(precedingText ?? '').trimEnd();
  const nextRaw = String(continuationText ?? '');
  const next = nextRaw.trimStart();
  if (!prev || !next) {
    return { text: nextRaw, strippedChars: 0, strippedPrefix: '' };
  }

  const maxWindow = Math.min(prev.length, next.length, 260);
  const tail = prev.slice(-maxWindow);

  // 1. 精准尾首直接重叠（例如原文末尾整段/整句与续写开头完全一致）
  let matchedLen = 0;
  for (let len = maxWindow; len >= 6; len--) {
    const suffix = tail.slice(tail.length - len);
    if (next.startsWith(suffix)) {
      const cleanSuffix = suffix.replace(/\s+/g, '');
      if (cleanSuffix.length >= 6) {
        matchedLen = len;
        break;
      }
    }
  }

  // 2. 容忍空白/换行差异的末句复读检测（例如前文末句无换行，续写复读末句后加了换行）
  if (!matchedLen) {
    const lastBreak = Math.max(
      tail.lastIndexOf('\n'),
      tail.lastIndexOf('。', tail.length - 2),
      tail.lastIndexOf('！', tail.length - 2),
      tail.lastIndexOf('？', tail.length - 2),
      tail.lastIndexOf('!', tail.length - 2),
      tail.lastIndexOf('?', tail.length - 2)
    );
    const lastSentence = tail.slice(lastBreak + 1).replace(/^[”’」』"'）\]\s]+/, '').trim();
    if (lastSentence.length >= 6 && next.startsWith(lastSentence)) {
      matchedLen = lastSentence.length;
    }
  }

  if (!matchedLen) {
    return { text: nextRaw, strippedChars: 0, strippedPrefix: '' };
  }

  const strippedPrefix = next.slice(0, matchedLen);
  const remainder = next.slice(matchedLen).replace(/^[\r\n\s]+/, '');
  // 安全护栏：仅当剩余正文具有实质内容（>= 6 字）时才执行剥离，绝不把整条续写剥空
  if (countPlainChars(remainder) < 6) {
    return { text: nextRaw, strippedChars: 0, strippedPrefix: '' };
  }

  return {
    text: remainder,
    strippedChars: countPlainChars(strippedPrefix),
    strippedPrefix,
  };
}

/* ---------------- 2. 双层记忆金字塔 + 跨卷远期关联旧章 TF-IDF 智能唤醒 ---------------- */

export function extractRecallQuerySignals(book, querySeedText = '', worldEntries = []) {
  const seed = String(querySeedText || '').trim();
  const signals = new Map();

  const addSignal = (key, term, weight, kind, matchTerms = null) => {
    const clean = String(term || '').trim();
    if (clean.length < 2 || clean.length > 24) return;
    const normalizedTerms = [
      ...new Set(
        (Array.isArray(matchTerms) && matchTerms.length ? matchTerms : [clean])
          .map((t) => String(t || '').trim())
          .filter((t) => t.length >= 2 && t.length <= 24)
      ),
    ];
    if (!normalizedTerms.length) return;
    const prev = signals.get(key);
    if (!prev || weight > prev.weight) {
      signals.set(key, {
        term: clean,
        matchTerms: normalizedTerms,
        weight,
        kind,
      });
    } else if (prev && normalizedTerms.length > prev.matchTerms.length) {
      prev.matchTerms = [...new Set([...prev.matchTerms, ...normalizedTerms])];
    }
  };

  const seedLower = seed.toLowerCase();
  for (const g of Array.isArray(book?.glossary) ? book.glossary : []) {
    if (!g || g.enabled === false || !g.canonical) continue;
    const terms = [g.canonical, ...(Array.isArray(g.aliasesAllowed) ? g.aliasesAllowed : [])].filter(Boolean);
    if (seedLower && terms.some((t) => seedLower.includes(t.toLowerCase()))) {
      const groupKey = `gls:${String(g.canonical).trim().toLowerCase()}`;
      addSignal(groupKey, g.canonical, 14, 'entity', terms);
    }
  }

  for (const wi of Array.isArray(worldEntries) ? worldEntries : []) {
    if (!wi || wi.disable || wi.disabled) continue;
    const keys = []
      .concat(wi.key || [])
      .concat(wi.keys || [])
      .flatMap((k) => String(k).split(/[,，]/))
      .map((k) => k.trim())
      .filter((k) => k.length >= 2 && k.length <= 20);
    if (seedLower && keys.some((k) => seedLower.includes(k.toLowerCase()))) {
      const primary = keys[0];
      const groupKey = `wi:${primary.toLowerCase()}`;
      addSignal(groupKey, primary, 12, 'entity', keys.slice(0, 6));
    }
  }

  for (const thr of Array.isArray(book?.plotThreads) ? book.plotThreads : []) {
    if ((thr.status === 'active' || thr.status === 'progressed') && thr.injectMode === 'advance') {
      const chunks = String(thr.title || '')
        .split(/[^\u4e00-\u9fa5A-Za-z0-9·_-]+/)
        .filter((s) => s.length >= 2);
      for (const c of chunks) {
        const clean = c.slice(0, 12);
        addSignal(`thr:${clean.toLowerCase()}`, clean, 12, 'thread');
      }
    }
  }

  // 提取英文专名、代号与字母数字混合词（如 Project-X7 / CamelCase / 大写缩写）
  const enRuns = seed.match(/[A-Za-z][A-Za-z0-9_-]{2,20}/g) || [];
  for (const tok of enRuns) {
    const low = tok.toLowerCase();
    if (EN_STOP_WORDS.has(low)) continue;
    const looksSpecial = /[0-9_-]/.test(tok) || /[A-Z]/.test(tok);
    addSignal(`en:${low}`, tok, looksSpecial ? 9 : 5, 'phrase');
  }

  const cjkRuns = seed.match(/[\u4e00-\u9fa5]{2,12}/g) || [];
  for (const run of cjkRuns) {
    let stripped = run;
    while (stripped.length >= 2 && STOP_PHRASE_CHARS.has(stripped[0])) stripped = stripped.slice(1);
    while (stripped.length >= 2 && STOP_PHRASE_CHARS.has(stripped[stripped.length - 1])) {
      stripped = stripped.slice(0, -1);
    }
    if (stripped.length >= 2 && stripped.length <= 6) {
      addSignal(`zh:${stripped}`, stripped, stripped.length >= 3 ? 7 : 4, 'phrase');
    } else if (stripped.length > 6) {
      for (let i = 0; i <= stripped.length - 3; i += 2) {
        const gram = stripped.slice(i, i + 3);
        const stopCount = [...gram].filter((ch) => STOP_PHRASE_CHARS.has(ch)).length;
        if (stopCount === 0) addSignal(`zh:${gram}`, gram, 5, 'phrase');
      }
    }
  }

  return [...signals.values()];
}

function collapseSubstringTerms(terms = []) {
  const sorted = [...new Set(terms)].sort((a, b) => b.length - a.length);
  const kept = [];
  for (const t of sorted) {
    if (!kept.some((longer) => longer.includes(t))) {
      kept.push(t);
    }
  }
  return kept;
}

export function buildSmartMemoryAndRecall(book, targetChapterId, options = {}) {
  const {
    injectMemorySummaries = true,
    enableEpisodicRecall = true,
    maxSummaryChapters = 25,
    maxSummaryCharsBudget = 14000,
    maxRecallChapters = 3,
    recallQueryText = '',
    worldEntries = [],
  } = options;

  const emptyResult = {
    volumeMemoryBlock: '',
    recalledMemoryBlock: '',
    chapterMemoryBlock: '',
    combinedMemoryBlock: '',
    archivedVolCount: 0,
    recalledChCount: 0,
    recalledChapters: [],
    injectedChCount: 0,
    priorTotal: 0,
    unsummarizedPriorCount: 0,
  };

  const chapters = Array.isArray(book?.chapters) ? book.chapters : [];
  const volumes = Array.isArray(book?.volumes) ? book.volumes : [];
  const chIndex = chapters.findIndex((c) => c.id === targetChapterId);
  if (chIndex <= 0) return emptyResult;

  const targetCh = chapters[chIndex];
  const priorChapters = chapters.slice(0, chIndex);
  const unsummarizedPriorCount = priorChapters.filter(
    (c) => !c.summary?.trim() && countPlainChars(c.content) >= 50
  ).length;

  if (!injectMemorySummaries) {
    return {
      ...emptyResult,
      priorTotal: priorChapters.length,
      unsummarizedPriorCount,
    };
  }

  const currentVolIdx = volumes.findIndex((v) => v.id === targetCh.volumeId);
  const archivedVolIds = new Set();
  const volumeLines = [];

  for (let vIdx = 0; vIdx < currentVolIdx; vIdx++) {
    const vol = volumes[vIdx];
    if (vol.archivedInPrompt && vol.volumeSummary?.trim()) {
      const volChs = priorChapters.filter((c) => c.volumeId === vol.id);
      if (volChs.length > 0) {
        archivedVolIds.add(vol.id);
        volumeLines.push(`【${vol.title}（共 ${volChs.length} 章归档总摘要）】\n${vol.volumeSummary.trim()}`);
      }
    }
  }

  const bridgeChapterIds = new Set();
  if (currentVolIdx > 0) {
    const prevVol = volumes[currentVolIdx - 1];
    if (archivedVolIds.has(prevVol.id)) {
      const prevVolChs = priorChapters.filter((c) => c.volumeId === prevVol.id);
      prevVolChs.slice(-2).forEach((c) => bridgeChapterIds.add(c.id));
    }
  }

  const recentCandidateObjs = [];
  for (const prev of priorChapters) {
    if (archivedVolIds.has(prev.volumeId) && !bridgeChapterIds.has(prev.id)) continue;
    const text = prev.summary?.trim()
      ? `【${prev.title}】${prev.summary.trim()}`
      : prev.outline?.trim()
      ? `【${prev.title}（细纲参考）】${prev.outline.trim()}`
      : '';
    if (text) {
      recentCandidateObjs.push({ id: prev.id, line: text });
    }
  }

  const maxChLimit = Number(maxSummaryChapters) || 0;
  const slicedRecentObjs = maxChLimit > 0 ? recentCandidateObjs.slice(-maxChLimit) : recentCandidateObjs;

  const totalBudget = Math.max(1800, Number(maxSummaryCharsBudget) || 14000);
  const volumeMemoryBlock = volumeLines.join('\n\n');
  const recallReserveBudget = enableEpisodicRecall ? Math.min(1300, Math.floor(totalBudget * 0.22)) : 0;
  const chBudget = Math.max(
    1000,
    totalBudget - Math.min(volumeMemoryBlock.length, Math.floor(totalBudget * 0.5)) - recallReserveBudget
  );

  const selectedRecentObjs = [];
  let usedChChars = 0;
  for (let i = slicedRecentObjs.length - 1; i >= 0; i--) {
    const obj = slicedRecentObjs[i];
    if (usedChChars + obj.line.length > chBudget && selectedRecentObjs.length > 0) break;
    selectedRecentObjs.unshift(obj);
    usedChChars += obj.line.length;
  }

  const alreadyInjectedChIds = new Set(selectedRecentObjs.map((o) => o.id));

  // 第 1.5 层：结合章节稀有度（IDF，自动衰减每章都出现的主角名权重）的跨卷远期旧章精准唤醒
  const recalledChapters = [];
  const recalledLines = [];
  if (enableEpisodicRecall && Number(maxRecallChapters) > 0) {
    const summarizedPriorAll = priorChapters.filter((c) => c.summary?.trim() || c.outline?.trim());
    const excludedHistorical = summarizedPriorAll.filter((c) => !alreadyInjectedChIds.has(c.id));

    if (excludedHistorical.length > 0) {
      const seedText =
        recallQueryText ||
        [targetCh.title, targetCh.outline, targetCh.nextBeat].filter(Boolean).join('\n');
      const rawSignals = extractRecallQuerySignals(book, seedText, worldEntries);

      if (rawSignals.length > 0) {
        const poolTotal = Math.max(1, summarizedPriorAll.length);
        const allHays = summarizedPriorAll.map((c) =>
          `${c.title || ''}\n${c.summary || c.outline || ''}`.toLowerCase()
        );

        // 按实体组（含同词条合法别称）计算 DF，自动压低全书贯穿主角名，放大稀有道具/配角/英文专名召回权重
        const idfWeightedSignals = [];
        for (const sig of rawSignals) {
          const needles = (Array.isArray(sig.matchTerms) && sig.matchTerms.length ? sig.matchTerms : [sig.term]).map(
            (t) => t.toLowerCase()
          );
          let df = 0;
          for (const h of allHays) {
            if (needles.some((nd) => h.includes(nd))) df++;
          }
          if (df === 0) continue;

          const docRatio = df / poolTotal;
          let effectiveWeight = sig.weight;
          let isUbiquitous = false;
          if (poolTotal >= 3 && docRatio > 0.65) {
            effectiveWeight = 1.5;
            isUbiquitous = true;
          } else {
            const idfBoost = 1 + Math.log((poolTotal + 1) / (df + 1)) * 0.45;
            effectiveWeight = Math.round(sig.weight * idfBoost * 10) / 10;
          }
          idfWeightedSignals.push({
            ...sig,
            needles,
            effectiveWeight,
            isUbiquitous,
          });
        }

        const scoredPool = [];
        for (const oldCh of excludedHistorical) {
          const summaryText = oldCh.summary?.trim() || oldCh.outline?.trim() || '';
          const hay = `${oldCh.title || ''}\n${summaryText}`.toLowerCase();
          let score = 0;
          const specificMatched = [];

          for (const sig of idfWeightedSignals) {
            const matchedSubIdx = sig.needles.findIndex((nd) => hay.includes(nd));
            if (matchedSubIdx !== -1) {
              score += sig.effectiveWeight;
              if (!sig.isUbiquitous) {
                const displayTerm = sig.matchTerms?.[matchedSubIdx] || sig.term;
                specificMatched.push(
                  displayTerm !== sig.term ? `${sig.term}(${displayTerm})` : sig.term
                );
              }
            }
          }

          const cleanMatched = collapseSubstringTerms(specificMatched);
          if (score >= 9 && cleanMatched.length > 0) {
            const vol = volumes.find((v) => v.id === oldCh.volumeId);
            scoredPool.push({
              chapter: oldCh,
              volumeTitle: vol?.title || '',
              summaryText,
              score,
              matchedTerms: cleanMatched.slice(0, 4),
            });
          }
        }

        scoredPool.sort((a, b) => b.score - a.score);
        const topPicked = scoredPool.slice(0, Math.max(1, Number(maxRecallChapters) || 3));
        topPicked.sort(
          (a, b) =>
            chapters.findIndex((c) => c.id === a.chapter.id) -
            chapters.findIndex((c) => c.id === b.chapter.id)
        );

        let usedRecallChars = 0;
        const maxRecallChars = Math.max(900, recallReserveBudget + Math.max(0, chBudget - usedChChars));
        for (const item of topPicked) {
          const volPrefix = item.volumeTitle ? `${item.volumeTitle} · ` : '';
          const line = `【${volPrefix}${item.chapter.title}（关联要素：${item.matchedTerms.join('、')}）】${item.summaryText}`;
          if (usedRecallChars + line.length > maxRecallChars && recalledLines.length > 0) break;
          recalledLines.push(line);
          usedRecallChars += line.length;
          recalledChapters.push({
            id: item.chapter.id,
            title: item.chapter.title,
            volumeTitle: item.volumeTitle,
            score: Math.round(item.score),
            matchedTerms: item.matchedTerms,
          });
        }
      }
    }
  }

  const recalledMemoryBlock = recalledLines.join('\n');
  const chapterMemoryBlock = selectedRecentObjs.map((o) => o.line).join('\n');

  const combinedParts = [];
  if (volumeMemoryBlock) combinedParts.push(`[第一层：前序分卷宏观归档记忆]\n${volumeMemoryBlock}`);
  if (recalledMemoryBlock) {
    combinedParts.push(`[关联前情闪回：跨卷/早期高相关旧章明细唤醒]\n${recalledMemoryBlock}`);
  }
  if (chapterMemoryBlock) combinedParts.push(`[第二层：近期章节连载明细记忆]\n${chapterMemoryBlock}`);

  return {
    volumeMemoryBlock,
    recalledMemoryBlock,
    chapterMemoryBlock,
    combinedMemoryBlock: combinedParts.join('\n\n'),
    archivedVolCount: volumeLines.length,
    recalledChCount: recalledChapters.length,
    recalledChapters,
    injectedChCount: selectedRecentObjs.length,
    priorTotal: priorChapters.length,
    unsummarizedPriorCount,
  };
}

/* ---------------- 3. 世界书条目命中诊断与手动强挂 / 屏蔽控制 ---------------- */

export function normalizeWIOverrides(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    pinnedIds: Array.isArray(obj.pinnedIds) ? [...new Set(obj.pinnedIds.map(String))] : [],
    mutedIds: Array.isArray(obj.mutedIds) ? [...new Set(obj.mutedIds.map(String))] : [],
  };
}

export function makeWIEntryStableKey(sourceName, entry, fallbackIdx = 0) {
  const uidPart =
    entry?.uid !== undefined && entry?.uid !== null
      ? `uid_${entry.uid}`
      : `c_${String(entry?.comment || entry?.name || fallbackIdx).trim()}`;
  return `${sourceName || 'WI'}::${uidPart}`;
}

export function evaluateWorldInfoEntriesWithOverrides({
  entryBuckets = [],
  scanText = '',
  wiOverrides = null,
  includeWorldInfo = true,
  maxBudget = 3600,
}) {
  const overrides = normalizeWIOverrides(wiOverrides);
  const pinnedSet = new Set(overrides.pinnedIds);
  const mutedSet = new Set(overrides.mutedIds);
  const scanLower = String(scanText || '').toLowerCase();

  const collectedBlocks = [];
  const stableBlocks = [];
  const dynamicBlocks = [];
  const seenBlocks = new Set();
  const diagnostics = [];
  let usedChars = 0;

  const flatItems = [];
  for (const bucket of entryBuckets) {
    const list = Array.isArray(bucket?.entries) ? bucket.entries : [];
    const sorted = [...list].sort((a, b) => (a?.order ?? 100) - (b?.order ?? 100));
    sorted.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') return;
      const stableId = makeWIEntryStableKey(bucket.sourceName, entry, idx);
      const overrideMode = pinnedSet.has(stableId)
        ? 'pinned'
        : mutedSet.has(stableId)
        ? 'muted'
        : 'auto';
      flatItems.push({
        stableId,
        sourceName: bucket.sourceName || '世界书',
        entry,
        overrideMode,
      });
    });
  }

  flatItems.sort((a, b) => {
    const rank = (m) => (m === 'pinned' ? 0 : m === 'auto' ? 1 : 2);
    return rank(a.overrideMode) - rank(b.overrideMode);
  });

  for (const item of flatItems) {
    const { stableId, sourceName, entry, overrideMode } = item;
    const title = String(entry.comment || entry.name || '未命名设定').trim();
    const content = String(entry.content || '').trim();
    const charCount = countPlainChars(content);
    const isDisabledInWI = Boolean(entry.disable || entry.disabled || entry.enabled === false);
    const isConstant = Boolean(entry.constant);

    const keys = []
      .concat(entry.key || [])
      .concat(entry.keys || [])
      .flatMap((k) => String(k).split(/[,，]/))
      .map((k) => k.trim())
      .filter(Boolean);

    let matchedKeyword = '';
    for (const kw of keys) {
      if (kw && scanLower.includes(kw.toLowerCase())) {
        matchedKeyword = kw;
        break;
      }
    }

    let included = false;
    let reasonLabel = '未命中关键词';

    if (!includeWorldInfo) {
      reasonLabel = '全局世界书开关已关闭';
    } else if (!content) {
      reasonLabel = '条目正文为空';
    } else if (overrideMode === 'muted') {
      reasonLabel = '已手动屏蔽';
    } else if (overrideMode === 'pinned') {
      const block = title ? `【${title}】\n${content}` : content;
      if (!seenBlocks.has(block)) {
        seenBlocks.add(block);
        collectedBlocks.push(block);
        stableBlocks.push(block);
        usedChars += block.length;
      }
      included = true;
      reasonLabel = '手动强挂常驻';
    } else if (isDisabledInWI) {
      reasonLabel = '原世界书中已禁用';
    } else if (isConstant || matchedKeyword) {
      if (usedChars < maxBudget) {
        const block = title ? `【${title}】\n${content}` : content;
        if (!seenBlocks.has(block)) {
          seenBlocks.add(block);
          collectedBlocks.push(block);
          if (isConstant) stableBlocks.push(block);
          else dynamicBlocks.push(block);
          usedChars += block.length;
        }
        included = true;
        reasonLabel = isConstant ? '常驻条目 (Constant)' : `命中「${matchedKeyword}」`;
      } else {
        reasonLabel = '超出世界书配额上限被裁切';
      }
    }

    diagnostics.push({
      stableId,
      sourceName,
      title,
      keys,
      charCount,
      isConstant,
      isDisabledInWI,
      overrideMode,
      matchedKeyword,
      included,
      reasonLabel,
      preview: content.slice(0, 140),
    });
  }

  diagnostics.sort((a, b) => {
    if (a.included !== b.included) return a.included ? -1 : 1;
    if (a.overrideMode !== b.overrideMode) {
      if (a.overrideMode === 'pinned') return -1;
      if (b.overrideMode === 'pinned') return 1;
      if (a.overrideMode === 'muted') return -1;
      if (b.overrideMode === 'muted') return 1;
    }
    return a.title.localeCompare(b.title, 'zh-CN');
  });

  return {
    wiContext: includeWorldInfo ? collectedBlocks.join('\n\n') : '',
    stableWiContext: includeWorldInfo ? stableBlocks.join('\n\n') : '',
    dynamicWiContext: includeWorldInfo ? dynamicBlocks.join('\n\n') : '',
    usedChars,
    includedCount: diagnostics.filter((d) => d.included).length,
    pinnedCount: diagnostics.filter((d) => d.overrideMode === 'pinned').length,
    mutedCount: diagnostics.filter((d) => d.overrideMode === 'muted').length,
    diagnostics,
  };
}

/* ---------------- 4. 上下文透视镜报告组装 ---------------- */

export function buildContextInspectorReport({
  taskType = 'continue',
  routeLabel = '主连接',
  messages = [],
  layerSpecs = [],
  recalledChapters = [],
  wiReport = null,
}) {
  const layers = layerSpecs.map((spec) => {
    const chars = countPlainChars(spec.text || '');
    const tokens = chars > 0 ? estimateTokens(spec.text || '') : 0;
    return {
      key: spec.key,
      label: spec.label,
      chars,
      tokens,
    };
  });

  const fullJoined = messages.map((m) => m?.content || '').join('\n\n');
  const totalChars = countPlainChars(fullJoined);
  const totalTokens = estimateTokens(fullJoined);
  const layerTokenSum = Math.max(1, layers.reduce((s, l) => s + l.tokens, 0));

  for (const l of layers) {
    l.sharePercent = l.tokens > 0 ? Math.max(1, Math.round((l.tokens / layerTokenSum) * 100)) : 0;
  }

  return {
    taskType,
    routeLabel,
    totalChars,
    totalTokens,
    messageCount: messages.length,
    messages,
    layers,
    recalledChapters,
    wiReport: wiReport || { includedCount: 0, pinnedCount: 0, mutedCount: 0, diagnostics: [] },
  };
}

/* ---------------- 5. 全书毫秒级全文关键词检索定位 ---------------- */

export function searchAcrossBook(book, rawQuery, options = {}) {
  const query = String(rawQuery ?? '').trim();
  const empty = { query: '', totalHits: 0, matchedChapterCount: 0, results: [] };
  if (!book || !query) return empty;

  const fieldScope = options.fieldScope || 'all';
  const caseSensitive = Boolean(options.caseSensitive);
  const maxSnippetsPerField = Math.max(1, Number(options.maxSnippetsPerField) || 6);
  const maxTotalResults = Math.max(10, Number(options.maxTotalResults) || 120);

  const needle = caseSensitive ? query : query.toLowerCase();
  const volumes = Array.isArray(book.volumes) ? book.volumes : [];
  const chapters = Array.isArray(book.chapters) ? book.chapters : [];

  let totalHits = 0;
  const matchedChapterIds = new Set();
  const results = [];

  for (let cIdx = 0; cIdx < chapters.length; cIdx++) {
    const ch = chapters[cIdx];
    const vol = volumes.find((v) => v.id === ch.volumeId);

    const fieldsToCheck = [];
    if (fieldScope === 'all' || fieldScope === 'prose') {
      fieldsToCheck.push({ field: 'content', fieldLabel: '正文', text: String(ch.content || '') });
    }
    if (fieldScope === 'all' || fieldScope === 'meta') {
      fieldsToCheck.push(
        { field: 'title', fieldLabel: '标题', text: String(ch.title || '') },
        { field: 'outline', fieldLabel: '细纲', text: String(ch.outline || '') },
        { field: 'summary', fieldLabel: '摘要', text: String(ch.summary || '') },
        { field: 'nextBeat', fieldLabel: '走向', text: String(ch.nextBeat || '') }
      );
    }

    for (const f of fieldsToCheck) {
      if (!f.text) continue;
      const hay = caseSensitive ? f.text : f.text.toLowerCase();
      let pos = 0;
      let fieldHits = 0;
      const matches = [];

      while (pos <= hay.length - needle.length) {
        const foundIdx = hay.indexOf(needle, pos);
        if (foundIdx === -1) break;
        fieldHits++;
        totalHits++;
        matchedChapterIds.add(ch.id);

        if (matches.length < maxSnippetsPerField && results.length < maxTotalResults) {
          const ctxStart = Math.max(0, foundIdx - 22);
          const ctxEnd = Math.min(f.text.length, foundIdx + query.length + 26);
          const before = f.text.slice(ctxStart, foundIdx).replace(/\s+/g, ' ');
          const matchStr = f.text.slice(foundIdx, foundIdx + query.length);
          const after = f.text.slice(foundIdx + query.length, ctxEnd).replace(/\s+/g, ' ');
          matches.push({
            offset: foundIdx,
            length: query.length,
            prefixEllipsis: ctxStart > 0 ? '…' : '',
            before,
            match: matchStr,
            after,
            suffixEllipsis: ctxEnd < f.text.length ? '…' : '',
          });
        }

        pos = foundIdx + Math.max(1, needle.length);
      }

      if (fieldHits > 0 && results.length < maxTotalResults) {
        results.push({
          chapterId: ch.id,
          chapterIndex: cIdx + 1,
          chapterTitle: ch.title || `第${cIdx + 1}章`,
          volumeTitle: vol?.title || '',
          field: f.field,
          fieldLabel: f.fieldLabel,
          fieldHits,
          matches,
        });
      }
    }
  }

  return {
    query,
    totalHits,
    matchedChapterCount: matchedChapterIds.size,
    results,
  };
}

/* ---------------- 6. 零依赖改写行内高亮 Diff 引擎（支持中英文分句 + 局部词级细化） ---------------- */

function tokenizeProseClauses(text, byParagraph = false) {
  const src = String(text ?? '');
  if (!src) return [];
  const rx = byParagraph
    ? /[^\n]+|\n+/g
    : /[^。！？；…!?;，,、\n]+[。！？；…!?;，,、]*|\n+|[。！？；…!?;，,、]+/g;
  return src.match(rx) || [src];
}

function lcsDiffArrays(a, b) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;

  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const out = [];
  if (start > 0) out.push({ type: 'equal', text: a.slice(0, start).join('') });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;

  if (n === 0 && m > 0) {
    out.push({ type: 'ins', text: midB.join('') });
  } else if (m === 0 && n > 0) {
    out.push({ type: 'del', text: midA.join('') });
  } else if (n > 0 && m > 0) {
    if (n * m > 220000) {
      out.push({ type: 'del', text: midA.join('') });
      out.push({ type: 'ins', text: midB.join('') });
    } else {
      const cols = m + 1;
      const dp = new Uint32Array((n + 1) * cols);
      for (let i = n - 1; i >= 0; i--) {
        const rowOff = i * cols;
        const nextOff = (i + 1) * cols;
        for (let j = m - 1; j >= 0; j--) {
          if (midA[i] === midB[j]) {
            dp[rowOff + j] = dp[nextOff + j + 1] + 1;
          } else {
            const down = dp[nextOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (midA[i] === midB[j]) {
          out.push({ type: 'equal', text: midA[i] });
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
          out.push({ type: 'del', text: midA[i] });
          i++;
        } else {
          out.push({ type: 'ins', text: midB[j] });
          j++;
        }
      }
      while (i < n) out.push({ type: 'del', text: midA[i++] });
      while (j < m) out.push({ type: 'ins', text: midB[j++] });
    }
  }

  if (endA < a.length) out.push({ type: 'equal', text: a.slice(endA).join('') });
  return out;
}

function mergeAdjacentDiffTokens(tokens) {
  const merged = [];
  for (const tok of tokens) {
    if (!tok || !tok.text) continue;
    if (merged.length > 0 && merged[merged.length - 1].type === tok.type) {
      merged[merged.length - 1].text += tok.text;
    } else {
      merged.push({ type: tok.type, text: tok.text });
    }
  }
  return merged;
}

export function computeInlineProseDiff(originalText, revisedText) {
  const orig = String(originalText ?? '');
  const rev = String(revisedText ?? '');

  if (orig === rev) {
    return {
      tokens: orig ? [{ type: 'equal', text: orig }] : [],
      equalChars: countPlainChars(orig),
      deletedChars: 0,
      insertedChars: 0,
    };
  }

  let a = tokenizeProseClauses(orig, false);
  let b = tokenizeProseClauses(rev, false);
  if (a.length * b.length > 220000) {
    a = tokenizeProseClauses(orig, true);
    b = tokenizeProseClauses(rev, true);
  }

  const coarse = mergeAdjacentDiffTokens(lcsDiffArrays(a, b));

  // 对相邻且篇幅适中的 del+ins 变更对做字符级细化，精准高亮改动的词句
  const refined = [];
  for (let idx = 0; idx < coarse.length; idx++) {
    const cur = coarse[idx];
    const next = coarse[idx + 1];
    if (
      cur?.type === 'del' &&
      next?.type === 'ins' &&
      cur.text.length <= 140 &&
      next.text.length <= 140 &&
      cur.text.length * next.text.length <= 19600
    ) {
      refined.push(...lcsDiffArrays([...cur.text], [...next.text]));
      idx++;
    } else {
      refined.push(cur);
    }
  }

  const tokens = mergeAdjacentDiffTokens(refined);
  let equalChars = 0;
  let deletedChars = 0;
  let insertedChars = 0;
  for (const t of tokens) {
    const c = countPlainChars(t.text);
    if (t.type === 'equal') equalChars += c;
    else if (t.type === 'del') deletedChars += c;
    else if (t.type === 'ins') insertedChars += c;
  }

  return { tokens, equalChars, deletedChars, insertedChars };
}
