/**
 * SillyTavern - Novel Studio (v2.1.0)
 * 全书人物称谓与专有名词一致性扫描、保护区间批量替换与标准词表 UI 模块
 */

import {
  iconSvg,
  getSTContext,
  notify,
  uid,
  countWords,
  escapeHtml,
  validateImportableFile,
  decodeFileSmart,
  triggerBrowserDownload,
} from './utils.js';

import {
  runtimeState,
  getSettings,
  saveSettings,
  getCurrentBook,
  getActiveChapter,
  getChapterWordsFast,
  getBookTotalWordsFast,
  recomputeBookWordCache,
  saveCurrentBookDebounced,
  createSafetySnapshotNow,
  pushUndoSnapshot,
  loadBoundWorldEntriesForConsistency,
} from './state.js';

import {
  GLOSSARY_CATEGORIES,
  parseTermListInput,
  formatTermListDisplay,
  normalizeGlossaryEntry,
  normalizeBookGlossary,
  seedGlossaryFromWorldInfoEntries,
  evaluateRuleHitsAcrossBook,
  findFirstProtectedVariantOffset,
  scanBookConsistencyLocal,
  buildConsistencyAuditBatches,
  mergeConsistencyFindings,
  parseConsistencyAuditResult,
  applyBatchConsistencyReplacements,
} from './consistency.js';

import { describeTaskRoute } from './llm-router.js';
import { callTavernLLM } from './prompt-builder.js';

const uiHooks = {
  closeCenterModal: null,
  renderStudioAll: null,
  setGeneratingUI: null,
  switchActiveChapter: null,
  updateTopNavStatusIndicators: null,
  updateCommandDockModeUI: null,
};

export function registerConsistencyUIHooks(hooks = {}) {
  Object.assign(uiHooks, hooks);
}

const closeCenterModal = (...a) => uiHooks.closeCenterModal?.(...a);
const renderStudioAll = (...a) => uiHooks.renderStudioAll?.(...a);
const setGeneratingUI = (...a) => uiHooks.setGeneratingUI?.(...a);
const switchActiveChapter = (...a) => uiHooks.switchActiveChapter?.(...a);
const updateTopNavStatusIndicators = (...a) => uiHooks.updateTopNavStatusIndicators?.(...a);
const updateCommandDockModeUI = (...a) => uiHooks.updateCommandDockModeUI?.(...a);

export function switchConsistencySubMode(mode = 'scan') {
  runtimeState.consistencySubMode = mode === 'glossary' ? 'glossary' : 'scan';
  const isScan = runtimeState.consistencySubMode === 'scan';
  document.getElementById('ns-cons-seg-scan')?.classList.toggle('ns-active', isScan);
  document.getElementById('ns-cons-seg-glossary')?.classList.toggle('ns-active', !isScan);
  document.getElementById('ns-cons-scan-subview')?.classList.toggle('ns-hidden', !isScan);
  document.getElementById('ns-cons-glossary-subview')?.classList.toggle('ns-hidden', isScan);
}

export function syncGlossaryTogglesUI() {
  const settings = getSettings();
  const injectOn = settings.injectGlossary !== false;
  const autoFixOn = settings.autoEnforceGlossaryOnProse !== false;

  const dockCb = document.getElementById('ns-quick-inject-glossary-toggle');
  const paneInjectCb = document.getElementById('ns-glossary-inject-cb');
  const extInjectCb = document.getElementById('ns-setting-inject-glossary');
  if (dockCb) dockCb.checked = injectOn;
  if (paneInjectCb) paneInjectCb.checked = injectOn;
  if (extInjectCb) extInjectCb.checked = injectOn;

  const paneFixCb = document.getElementById('ns-glossary-autofix-cb');
  const extFixCb = document.getElementById('ns-setting-auto-fix-glossary');
  if (paneFixCb) paneFixCb.checked = autoFixOn;
  if (extFixCb) extFixCb.checked = autoFixOn;
}

function getConsistencyScanOptions(book = getCurrentBook()) {
  const activeCh = getActiveChapter(book);
  const scope = document.getElementById('ns-cons-scope-select')?.value || runtimeState.consistencyScope || 'all';
  const includeMeta =
    document.getElementById('ns-cons-include-meta-cb')?.checked ?? runtimeState.consistencyIncludeMeta;
  const includeHeuristics =
    document.getElementById('ns-cons-include-heuristics-cb')?.checked ?? runtimeState.consistencyIncludeHeuristics;

  runtimeState.consistencyScope = scope;
  runtimeState.consistencyIncludeMeta = Boolean(includeMeta);
  runtimeState.consistencyIncludeHeuristics = Boolean(includeHeuristics);

  return {
    scope,
    activeChapterId: activeCh?.id || '',
    activeVolumeId: activeCh?.volumeId || '',
    includeMetaFields: Boolean(includeMeta),
    includeHeuristics: Boolean(includeHeuristics),
  };
}

export async function renderConsistencyPane(autoScanOnFirstOpen = false) {
  const book = getCurrentBook();
  if (!Array.isArray(book.glossary)) book.glossary = [];

  const scopeSel = document.getElementById('ns-cons-scope-select');
  const metaCb = document.getElementById('ns-cons-include-meta-cb');
  const heurCb = document.getElementById('ns-cons-include-heuristics-cb');
  if (scopeSel) scopeSel.value = runtimeState.consistencyScope || 'all';
  if (metaCb) metaCb.checked = runtimeState.consistencyIncludeMeta !== false;
  if (heurCb) heurCb.checked = runtimeState.consistencyIncludeHeuristics !== false;

  if (
    autoScanOnFirstOpen &&
    runtimeState.consistencyFindings.length === 0 &&
    book.chapters.some((c) => getChapterWordsFast(c) >= 20)
  ) {
    await handleRunLocalConsistencyScan(true);
  } else {
    renderConsistencyFindingsList();
  }

  renderGlossaryListSection();
  updateConsistencySegCounts();
  syncGlossaryTogglesUI();
}

export function updateConsistencySegCounts() {
  const book = getCurrentBook();
  const segScan = document.getElementById('ns-cons-seg-scan');
  const segGls = document.getElementById('ns-cons-seg-glossary');
  const fCount = runtimeState.consistencyFindings.length;
  const gCount = (book.glossary || []).filter((g) => g && g.canonical).length;

  if (segScan) {
    segScan.textContent = fCount > 0 ? `扫描与批量替换 (${fCount})` : '扫描与批量替换';
  }
  if (segGls) {
    segGls.textContent = gCount > 0 ? `标准词表 (${gCount})` : '标准词表';
  }
}

export async function handleRunLocalConsistencyScan(silent = false) {
  const book = getCurrentBook();
  const opts = getConsistencyScanOptions(book);
  const worldEntries = await loadBoundWorldEntriesForConsistency(book);
  const customCanonical = document.getElementById('ns-cons-quick-canonical')?.value?.trim() || '';
  const customVariants = document.getElementById('ns-cons-quick-variants')?.value?.trim() || '';
  const customCategory = document.getElementById('ns-cons-quick-cat')?.value || 'character';

  const findings = scanBookConsistencyLocal(book, {
    ...opts,
    worldEntries,
    customCanonical,
    customVariants,
    customCategory,
  });

  runtimeState.consistencyFindings = findings;
  renderConsistencyFindingsList();
  updateConsistencySegCounts();

  const statusEl = document.getElementById('ns-cons-scan-status');
  const totalOcc = findings.reduce((s, f) => s + f.totalHits, 0);
  if (statusEl) {
    statusEl.textContent = findings.length
      ? `本地扫描完成：共发现 ${findings.length} 组不一致词条（累计命中 ${totalOcc} 处）。`
      : '本地扫描完成：当前范围内未发现词表违例或近形异译漂移（可点击右上「AI 深度巡检全书」排查深层称谓与辈分矛盾）。';
  }
  if (!silent) {
    if (findings.length > 0) {
      notify('info', `本地扫描检出 ${findings.length} 组不一致项（共 ${totalOcc} 处命中）`);
    } else {
      notify('success', '本地快速扫描未发现专有名词或译名冲突');
    }
  }
}

export async function handleRunAIConsistencyAudit() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const totalWords = getBookTotalWordsFast(book);
  if (totalWords < 60) {
    notify('warning', '全书正文字数不足 60 字，请先导入或撰写小说内容后再执行巡检');
    return;
  }

  const opts = getConsistencyScanOptions(book);
  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'consistency');
  const statusEl = document.getElementById('ns-cons-scan-status');
  if (statusEl) {
    statusEl.textContent = `[${routeInfo.badgeText}] 正在跨章节比对全书人物称谓、辈分头衔与专有名词一致性...`;
  }
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在准备全书人物称谓与专有名词 AI 深度巡检...`);

  try {
    const worldEntries = await loadBoundWorldEntriesForConsistency(book);
    const localFindings = scanBookConsistencyLocal(book, { ...opts, worldEntries });
    const batches = buildConsistencyAuditBatches(book, worldEntries, opts);

    let accumulatedAiFindings = [];
    runtimeState.isBatchSummarizing = batches.length > 1;
    runtimeState.cancelBatchRequested = false;

    for (const batch of batches) {
      if (runtimeState.cancelBatchRequested) break;
      const rangeLabel =
        batch.chapterTitles.length > 1
          ? `${batch.chapterTitles[0]}～${batch.chapterTitles[batch.chapterTitles.length - 1]}`
          : batch.chapterTitles[0] || '';
      const progressMsg =
        batches.length > 1
          ? `[${routeInfo.badgeText}] AI 深度巡检（第 ${batch.batchIndex}/${batch.totalBatches} 批 · ${rangeLabel}）...`
          : `[${routeInfo.badgeText}] 正在执行全书人物称谓与专有名词 AI 深度巡检...`;
      if (statusEl) statusEl.textContent = progressMsg;
      setGeneratingUI(true, progressMsg);

      const rawOut = await callTavernLLM(batch.request, 'consistency');
      const batchFindings = parseConsistencyAuditResult(rawOut, book, opts);
      accumulatedAiFindings = mergeConsistencyFindings(accumulatedAiFindings, batchFindings);
    }

    // 合并 AI 巡检结果与本地词表违例（按 variant 去重，优先保留说明更详尽的条目）
    const merged = [...accumulatedAiFindings];
    const coveredVars = new Set(accumulatedAiFindings.flatMap((f) => f.variants));
    for (const lf of localFindings) {
      const unseen = lf.variants.filter((v) => !coveredVars.has(v));
      if (unseen.length > 0) {
        merged.push(lf);
        unseen.forEach((v) => coveredVars.add(v));
      }
    }

    runtimeState.consistencyFindings = merged;
    renderConsistencyFindingsList();
    updateConsistencySegCounts();

    const totalOcc = merged.reduce((s, f) => s + f.totalHits, 0);
    const batchNote = batches.length > 1 ? `（共完成 ${batches.length} 批滚动巡检）` : '';
    if (statusEl) {
      statusEl.textContent = merged.length
        ? `AI 深度巡检完成${batchNote}：共核实 ${merged.length} 组前后不一致或称谓冲突项（累计命中 ${totalOcc} 处）。`
        : `AI 深度巡检完成${batchNote}：全书人物称谓、译名与专有名词前后高度一致，未发现冲突。`;
    }
    if (merged.length > 0) {
      notify('success', `AI 深度巡检完成${batchNote}：检出 ${merged.length} 组不一致项（共 ${totalOcc} 处真实命中）`);
    } else {
      notify('success', `全书人物称谓与专有名词一致性良好${batchNote}，未检出冲突`);
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `AI 深度巡检失败：${err.message}`;
    notify('error', `AI 深度巡检失败：${err.message}`);
  } finally {
    runtimeState.isBatchSummarizing = false;
    runtimeState.cancelBatchRequested = false;
    setGeneratingUI(false, '');
    renderConsistencyFindingsList();
  }
}

export function handlePreviewQuickCustomReplace() {
  const book = getCurrentBook();
  const variantsRaw = document.getElementById('ns-cons-quick-variants')?.value?.trim() || '';
  const canonicalRaw = document.getElementById('ns-cons-quick-canonical')?.value?.trim() || '';
  const category = document.getElementById('ns-cons-quick-cat')?.value || 'character';

  const variants = parseTermListInput(variantsRaw).filter((v) => v && v !== canonicalRaw);
  if (!variants.length || !canonicalRaw) {
    notify('warning', '请同时填写「待查找的旧译名/误写」与「目标标准名」');
    return;
  }

  const opts = getConsistencyScanOptions(book);
  const hit = evaluateRuleHitsAcrossBook(
    book,
    {
      findingId: 'fnd_custom_quick',
      category,
      issueType: 'custom_replace',
      issueLabel: '定向统一规则',
      canonical: canonicalRaw,
      variants,
      note: '手动指定的专有名词或称谓统一替换项（长词与合法别称自动受保护）',
      autoReplaceSafe: true,
      syncToGlossary: true,
    },
    opts
  );

  if (!hit || hit.totalHits === 0) {
    notify('info', `在所选范围内未找到「${variants.join('、')}」的需替换命中（已处于「${canonicalRaw}」内的子串已被自动保护跳过）`);
    return;
  }

  runtimeState.consistencyFindings = [
    hit,
    ...runtimeState.consistencyFindings.filter((f) => f.findingId !== 'fnd_custom_quick'),
  ];
  runtimeState.expandedFindingIds.add(hit.findingId);
  renderConsistencyFindingsList();
  updateConsistencySegCounts();

  const statusEl = document.getElementById('ns-cons-scan-status');
  if (statusEl) {
    statusEl.textContent = `已定位「${variants.join('、')} → ${canonicalRaw}」：共命中 ${hit.totalHits} 处（涉及 ${hit.chapterHits.length} 章）。`;
  }
}

function countSelectedFindingsSummary() {
  let activeFindingCount = 0;
  let activeHitCount = 0;
  for (const f of runtimeState.consistencyFindings) {
    if (!f.checked) continue;
    const chHits = (f.chapterHits || []).filter((ch) => ch.selected).reduce((s, ch) => s + ch.totalHits, 0);
    const total = chHits + (f.bookMetaHits || 0);
    if (total > 0) {
      activeFindingCount++;
      activeHitCount += total;
    }
  }
  return { activeFindingCount, activeHitCount };
}

export function renderConsistencyFindingsList() {
  const listEl = document.getElementById('ns-cons-findings-list');
  const applyBtn = document.getElementById('ns-cons-apply-batch-btn');
  if (!listEl || !applyBtn) return;

  const findings = runtimeState.consistencyFindings;
  const { activeFindingCount, activeHitCount } = countSelectedFindingsSummary();

  applyBtn.disabled = activeFindingCount === 0 || runtimeState.isGenerating;
  applyBtn.textContent =
    activeFindingCount > 0
      ? `一键统一替换已选 (${activeFindingCount}组 / ${activeHitCount}处)`
      : '一键统一替换已选';

  if (!findings.length) {
    listEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:26px; text-align:center; border:1px dashed var(--ns-border); border-radius:6px;">当前列表暂无待处理的专有名词或称谓冲突项。点击上方「本地快速扫描」、「AI 深度巡检全书」，或在定向统一栏输入旧词预览。</div>`;
    return;
  }

  listEl.innerHTML = findings
    .map((f, idx) => {
      const isConflict = f.issueType === 'ai_honorific_conflict';
      const isExpanded = runtimeState.expandedFindingIds.has(f.findingId);
      const issueClass = isConflict
        ? 'ns-pill-danger'
        : f.issueType === 'glossary_violation'
        ? 'ns-pill-accent'
        : 'ns-pill-gold';
      const selectedChCount = (f.chapterHits || []).filter((c) => c.selected).length;
      const selectedHits =
        (f.chapterHits || []).filter((c) => c.selected).reduce((s, c) => s + c.totalHits, 0) +
        (f.bookMetaHits || 0);

      return `
        <div class="ns-card ${f.checked ? 'ns-card-highlight' : ''} ${isConflict ? 'ns-card-gold' : ''}" data-fidx="${idx}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <div style="display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
              <label style="display:inline-flex; align-items:center; gap:7px; cursor:pointer; font-weight:600; font-size:13px;">
                <input type="checkbox" class="ns-cons-fnd-cb" data-fidx="${idx}" ${f.checked ? 'checked' : ''} />
                <span>#${idx + 1}</span>
              </label>
              <span class="ns-pill-tag">${escapeHtml(f.categoryLabel || GLOSSARY_CATEGORIES[f.category] || '人物与称谓')}</span>
              <span class="ns-pill-tag ${issueClass}">${escapeHtml(f.issueLabel)}</span>
              <span style="font-size:12px; color:var(--ns-text-secondary);">
                命中 <b>${selectedHits}</b> 处 · 涉及 ${selectedChCount}/${f.chapterHits.length} 章${
        f.bookMetaHits > 0 ? ` (含总纲/卷归档/伏笔 ${f.bookMetaHits} 处)` : ''
      }${f.canonicalCount > 0 ? ` · 标准名已现 ${f.canonicalCount} 次` : ''}
              </span>
            </div>
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <label class="ns-inline-check" style="font-size:12px;" title="执行替换后自动将该标准名与禁用误写写入本书「标准词表」，后续续写永久防偏">
                <input type="checkbox" class="ns-cons-fnd-sync" data-fidx="${idx}" ${f.syncToGlossary ? 'checked' : ''} />
                <span>沉淀入词表</span>
              </label>
              <button class="ns-text-link ns-cons-fnd-swap" type="button" data-fidx="${idx}" title="将左侧第一个异形词与右侧标准名互换并重新统计命中">互换主次</button>
              <button class="ns-text-link ns-cons-fnd-expand" type="button" data-fidx="${idx}">${
        isExpanded ? '收起明细' : `章节明细 (${f.chapterHits.length})`
      }</button>
              <button class="ns-icon-btn ns-cons-fnd-remove" type="button" data-fidx="${idx}" title="忽略移除此项">${iconSvg('close', true)}</button>
            </div>
          </div>

          <div class="ns-cons-rule-grid">
            <div>
              <div class="ns-field-label"><span>待替换误写 / 异译变体（顿号或逗号分隔）</span></div>
              <input class="ns-input ns-cons-fnd-variants" type="text" data-fidx="${idx}" value="${escapeHtml(
        formatTermListDisplay(f.allConfiguredVariants || f.variants)
      )}" />
            </div>
            <div class="ns-cons-arrow-label" style="padding-top:16px;">统一替换为</div>
            <div>
              <div class="ns-field-label"><span>标准名称</span></div>
              <input class="ns-input ns-cons-fnd-canonical" type="text" data-fidx="${idx}" value="${escapeHtml(f.canonical)}" />
            </div>
          </div>

          ${
            f.note
              ? `<div style="font-size:12px; color:${isConflict ? '#f0d7a8' : 'var(--ns-text-muted)'}; line-height:1.45;">${escapeHtml(
                  f.note
                )}</div>`
              : ''
          }

          ${
            isExpanded
              ? `<div class="ns-cons-occurrences-box">
                   ${f.chapterHits
                     .map(
                       (chHit, cIdx) => `
                     <div class="ns-cons-ch-hit-row">
                       <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
                         <label class="ns-inline-check" style="font-size:12px; color:var(--ns-text-main); font-weight:500;">
                           <input type="checkbox" class="ns-cons-fnd-ch-cb" data-fidx="${idx}" data-chidx="${cIdx}" ${
                         chHit.selected ? 'checked' : ''
                       } />
                           <span>${escapeHtml(chHit.chapterTitle)}</span>
                           <span style="color:var(--ns-text-muted); font-weight:400;">（正文 ${chHit.proseHits} 处${
                         chHit.metaHits > 0 ? ` · 细纲/摘要 ${chHit.metaHits} 处` : ''
                       }）</span>
                         </label>
                         <button class="ns-text-link ns-cons-jump-ch" type="button" data-fidx="${idx}" data-chid="${escapeHtml(
                         chHit.chapterId
                       )}">跳转定位</button>
                       </div>
                       ${chHit.snippets
                         .map((snip) => `<div class="ns-cons-snippet-line">${escapeHtml(snip)}</div>`)
                         .join('')}
                     </div>
                   `
                     )
                     .join('')}
                   ${
                     f.bookMetaSnippets?.length
                       ? `<div class="ns-cons-ch-hit-row">
                            <div style="font-size:12px; color:var(--ns-text-secondary); font-weight:500;">全书总纲 / 分卷归档 / 伏笔账本命中 (${f.bookMetaHits} 处)</div>
                            ${f.bookMetaSnippets
                              .map((snip) => `<div class="ns-cons-snippet-line">${escapeHtml(snip)}</div>`)
                              .join('')}
                          </div>`
                       : ''
                   }
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  const reevaluateFindingAt = (idx) => {
    const cur = runtimeState.consistencyFindings[idx];
    if (!cur) return;
    const book = getCurrentBook();
    const opts = getConsistencyScanOptions(book);
    const updated = evaluateRuleHitsAcrossBook(
      book,
      {
        ...cur,
        variants: cur.allConfiguredVariants || cur.variants,
        keepZeroHitIssues: true,
      },
      opts
    );
    if (updated) {
      updated.checked = cur.checked && updated.totalHits > 0;
      updated.syncToGlossary = cur.syncToGlossary;
      runtimeState.consistencyFindings[idx] = updated;
    }
    renderConsistencyFindingsList();
  };

  listEl.querySelectorAll('.ns-cons-fnd-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const f = runtimeState.consistencyFindings[Number(cb.dataset.fidx)];
      if (f) f.checked = cb.checked;
      renderConsistencyFindingsList();
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-sync').forEach((cb) => {
    cb.addEventListener('change', () => {
      const f = runtimeState.consistencyFindings[Number(cb.dataset.fidx)];
      if (f) f.syncToGlossary = cb.checked;
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-variants').forEach((inp) => {
    inp.addEventListener('change', () => {
      const idx = Number(inp.dataset.fidx);
      const f = runtimeState.consistencyFindings[idx];
      if (!f) return;
      const nextVars = parseTermListInput(inp.value).filter((v) => v && v !== f.canonical);
      f.allConfiguredVariants = nextVars;
      f.variants = nextVars;
      reevaluateFindingAt(idx);
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-canonical').forEach((inp) => {
    inp.addEventListener('change', () => {
      const idx = Number(inp.dataset.fidx);
      const f = runtimeState.consistencyFindings[idx];
      if (!f) return;
      const nextCan = inp.value.trim();
      if (!nextCan) return;
      f.canonical = nextCan;
      f.allConfiguredVariants = parseTermListInput(f.allConfiguredVariants || f.variants).filter(
        (v) => v !== nextCan
      );
      reevaluateFindingAt(idx);
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-swap').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.fidx);
      const f = runtimeState.consistencyFindings[idx];
      if (!f) return;
      const curVars = parseTermListInput(f.allConfiguredVariants || f.variants);
      if (!curVars.length || !f.canonical) return;
      const newCanonical = curVars[0];
      const newVariants = [f.canonical, ...curVars.slice(1)].filter((v) => v && v !== newCanonical);
      f.canonical = newCanonical;
      f.allConfiguredVariants = newVariants;
      f.variants = newVariants;
      reevaluateFindingAt(idx);
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-expand').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = runtimeState.consistencyFindings[Number(btn.dataset.fidx)];
      if (!f) return;
      if (runtimeState.expandedFindingIds.has(f.findingId)) {
        runtimeState.expandedFindingIds.delete(f.findingId);
      } else {
        runtimeState.expandedFindingIds.add(f.findingId);
      }
      renderConsistencyFindingsList();
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-remove').forEach((btn) => {
    btn.addEventListener('click', () => {
      runtimeState.consistencyFindings.splice(Number(btn.dataset.fidx), 1);
      renderConsistencyFindingsList();
      updateConsistencySegCounts();
    });
  });

  listEl.querySelectorAll('.ns-cons-fnd-ch-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const f = runtimeState.consistencyFindings[Number(cb.dataset.fidx)];
      const chHit = f?.chapterHits?.[Number(cb.dataset.chidx)];
      if (chHit) {
        chHit.selected = cb.checked;
        renderConsistencyFindingsList();
      }
    });
  });

  listEl.querySelectorAll('.ns-cons-jump-ch').forEach((btn) => {
    btn.addEventListener('click', () => {
      const f = runtimeState.consistencyFindings[Number(btn.dataset.fidx)];
      const chId = btn.dataset.chid;
      switchActiveChapter(chId);
      closeCenterModal();

      const editor = document.getElementById('ns-editor-textarea');
      if (editor && f && Array.isArray(f.variants)) {
        const text = editor.value || '';
        const book = getCurrentBook();
        const protectedTerms = [
          f.canonical,
          ...(f.aliasesAllowed || []),
          ...(book.glossary || []).flatMap((g) => [g.canonical, ...(g.aliasesAllowed || [])]),
        ].filter(Boolean);
        const hit = findFirstProtectedVariantOffset(text, f.variants, protectedTerms);
        if (hit) {
          editor.focus();
          editor.setSelectionRange(hit.offset, hit.offset + hit.length);
          const ratio = text.length > 0 ? hit.offset / text.length : 0;
          editor.scrollTop = Math.max(0, Math.floor(editor.scrollHeight * ratio - 120));
          runtimeState.selection = {
            chapterId: chId,
            start: hit.offset,
            end: hit.offset + hit.length,
            text: hit.matched,
          };
          updateCommandDockModeUI();
        }
      }
    });
  });
}

export async function handleApplyBatchConsistencyReplace() {
  const book = getCurrentBook();
  const activeFindings = runtimeState.consistencyFindings.filter((f) => {
    if (!f.checked || !f.canonical) return false;
    const hasSelectedCh = (f.chapterHits || []).some((c) => c.selected);
    return hasSelectedCh || (f.bookMetaHits || 0) > 0;
  });

  if (!activeFindings.length) {
    notify('warning', '请先勾选至少一项待统一替换的冲突词条');
    return;
  }

  const plans = activeFindings.map((f) => ({
    category: f.category,
    canonical: f.canonical,
    variants: f.allConfiguredVariants || f.variants,
    aliasesAllowed: f.aliasesAllowed || [],
    note: f.note || '',
    syncToGlossary: Boolean(f.syncToGlossary),
    targetChapterIds: (f.chapterHits || []).filter((c) => c.selected).map((c) => c.chapterId),
  }));

  await createSafetySnapshotNow('全书专有名词与称谓批量统一前自动快照');
  const activeCh = getActiveChapter(book);
  if (plans.some((p) => p.targetChapterIds.includes(activeCh.id))) {
    pushUndoSnapshot(activeCh);
  }

  const res = applyBatchConsistencyReplacements(book, plans, {
    applyToMetaFields: runtimeState.consistencyIncludeMeta !== false,
    uidFn: uid,
  });
  recomputeBookWordCache(book);

  saveCurrentBookDebounced();
  await renderStudioAll();

  // 重新执行本地扫描刷新剩余未勾选项
  await handleRunLocalConsistencyScan(true);
  renderGlossaryListSection();
  updateConsistencySegCounts();
  syncGlossaryTogglesUI();

  const metaNote = res.metaReplacements > 0 ? `（含细纲/摘要/伏笔 ${res.metaReplacements} 处）` : '';
  const glsNote = res.glossaryUpsertedCount > 0 ? `，已同步沉淀 ${res.glossaryUpsertedCount} 条规则入标准词表` : '';
  notify(
    'success',
    `批量统一完成：共修正 ${res.totalReplacements} 处${metaNote}，涉及 ${res.touchedChapterCount} 章${glsNote}（已存替换前快照）`
  );
}

export function renderGlossaryListSection() {
  const book = getCurrentBook();
  book.glossary = normalizeBookGlossary(book.glossary, uid);

  const listEl = document.getElementById('ns-glossary-list');
  const statsEl = document.getElementById('ns-glossary-stats-text');
  const catFilter = document.getElementById('ns-glossary-filter-cat')?.value || runtimeState.glossaryFilterCat || 'all';
  const query = (
    document.getElementById('ns-glossary-search-input')?.value ??
    runtimeState.glossarySearchQuery ??
    ''
  )
    .trim()
    .toLowerCase();

  runtimeState.glossaryFilterCat = catFilter;
  runtimeState.glossarySearchQuery = query;

  if (!listEl) return;

  const totalCount = book.glossary.length;
  const enabledCount = book.glossary.filter((g) => g.enabled && g.canonical).length;
  if (statsEl) {
    statsEl.textContent = `启用 ${enabledCount} / 共 ${totalCount} 条标准词条`;
  }

  const filtered = book.glossary.filter((g) => {
    if (catFilter !== 'all' && g.category !== catFilter) return false;
    if (!query) return true;
    const hay = [g.canonical, ...g.variants, ...g.aliasesAllowed, g.note].join(' ').toLowerCase();
    return hay.includes(query);
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:24px; text-align:center; border:1px dashed var(--ns-border); border-radius:6px;">${
      totalCount === 0
        ? '当前书籍尚无标准词条。可点击上方「+ 新增标准词条」、「从关联世界书导入」，或在扫描面板执行替换时自动沉淀入词表。'
        : '当前筛选条件下无匹配词条。'
    }</div>`;
    return;
  }

  const catOptionsHtml = (selectedCat) =>
    Object.entries(GLOSSARY_CATEGORIES)
      .map(
        ([k, label]) =>
          `<option value="${escapeHtml(k)}" ${k === selectedCat ? 'selected' : ''}>${escapeHtml(label)}</option>`
      )
      .join('');

  listEl.innerHTML = filtered
    .map(
      (g) => `
      <div class="ns-card ${g.enabled && g.canonical ? '' : 'ns-thread-card-resolved'}" data-gid="${escapeHtml(g.id)}">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
          <label class="ns-inline-check" style="font-size:12.5px; color:var(--ns-text-main); font-weight:600;">
            <input type="checkbox" class="ns-gls-enabled" data-gid="${escapeHtml(g.id)}" ${g.enabled ? 'checked' : ''} />
            <span>${escapeHtml(g.canonical || '未命名新词条')}</span>
          </label>
          <button class="ns-text-link ns-gls-del" type="button" data-gid="${escapeHtml(g.id)}" style="color:#e58380;">删除</button>
        </div>
        <div class="ns-glossary-row-grid">
          <div>
            <div class="ns-field-label"><span>类别</span></div>
            <select class="ns-select ns-gls-cat" data-gid="${escapeHtml(g.id)}">${catOptionsHtml(g.category)}</select>
          </div>
          <div>
            <div class="ns-field-label"><span>标准名称</span></div>
            <input class="ns-input ns-gls-canonical" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(
        g.canonical
      )}" placeholder="唯一标准写法..." />
          </div>
          <div>
            <div class="ns-field-label"><span>禁用误写 / 异译变体（顿号或逗号分隔）</span></div>
            <input class="ns-input ns-gls-variants" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(
        formatTermListDisplay(g.variants)
      )}" placeholder="如：艾丽娅、阿莉亚" />
          </div>
          <div>
            <div class="ns-field-label"><span>允许保留简称 / 尊称（不报错）</span></div>
            <input class="ns-input ns-gls-aliases" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(
        formatTermListDisplay(g.aliasesAllowed)
      )}" placeholder="如：青舟师兄、沈大人" />
          </div>
        </div>
        <div>
          <input class="ns-input ns-gls-note" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(
        g.note
      )}" placeholder="称谓语境或设定一致性备注（如：宗门内称三师兄，严禁写成二师兄；朝堂称沈侍郎）..." />
        </div>
      </div>
    `
    )
    .join('');

  const findEntry = (gid) => book.glossary.find((x) => x.id === gid);

  listEl.querySelectorAll('.ns-gls-enabled').forEach((cb) => {
    cb.addEventListener('change', () => {
      const g = findEntry(cb.dataset.gid);
      if (!g) return;
      g.enabled = cb.checked;
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
      renderGlossaryListSection();
      syncGlossaryTogglesUI();
    });
  });

  listEl.querySelectorAll('.ns-gls-cat').forEach((sel) => {
    sel.addEventListener('change', () => {
      const g = findEntry(sel.dataset.gid);
      if (!g) return;
      g.category = sel.value;
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
    });
  });

  listEl.querySelectorAll('.ns-gls-canonical').forEach((inp) => {
    inp.addEventListener('change', () => {
      const g = findEntry(inp.dataset.gid);
      if (!g) return;
      g.canonical = inp.value.trim();
      g.variants = g.variants.filter((v) => v !== g.canonical);
      g.aliasesAllowed = g.aliasesAllowed.filter((a) => a !== g.canonical);
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
      renderGlossaryListSection();
      updateConsistencySegCounts();
      syncGlossaryTogglesUI();
    });
  });

  listEl.querySelectorAll('.ns-gls-variants').forEach((inp) => {
    inp.addEventListener('change', () => {
      const g = findEntry(inp.dataset.gid);
      if (!g) return;
      g.variants = parseTermListInput(inp.value).filter((v) => v !== g.canonical);
      const varSet = new Set(g.variants);
      g.aliasesAllowed = g.aliasesAllowed.filter((a) => !varSet.has(a));
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
      renderGlossaryListSection();
    });
  });

  listEl.querySelectorAll('.ns-gls-aliases').forEach((inp) => {
    inp.addEventListener('change', () => {
      const g = findEntry(inp.dataset.gid);
      if (!g) return;
      const varSet = new Set(g.variants);
      g.aliasesAllowed = parseTermListInput(inp.value).filter((a) => a !== g.canonical && !varSet.has(a));
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
      renderGlossaryListSection();
    });
  });

  listEl.querySelectorAll('.ns-gls-note').forEach((inp) => {
    inp.addEventListener('input', () => {
      const g = findEntry(inp.dataset.gid);
      if (!g) return;
      g.note = inp.value;
      g.updatedAt = Date.now();
      saveCurrentBookDebounced();
    });
  });

  listEl.querySelectorAll('.ns-gls-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = book.glossary.findIndex((x) => x.id === btn.dataset.gid);
      if (idx !== -1) {
        book.glossary.splice(idx, 1);
        saveCurrentBookDebounced();
        renderGlossaryListSection();
        updateConsistencySegCounts();
        syncGlossaryTogglesUI();
      }
    });
  });
}



export function bindConsistencyModalEvents() {
  document.getElementById('ns-cons-seg-scan')?.addEventListener('click', () => switchConsistencySubMode('scan'));
  document.getElementById('ns-cons-seg-glossary')?.addEventListener('click', () => {
    switchConsistencySubMode('glossary');
    renderGlossaryListSection();
  });

  const setInjectGlossaryEnabled = (checked) => {
    const settings = getSettings();
    settings.injectGlossary = Boolean(checked);
    saveSettings();
    syncGlossaryTogglesUI();
    updateTopNavStatusIndicators();
  };
  const setAutoFixGlossaryEnabled = (checked) => {
    const settings = getSettings();
    settings.autoEnforceGlossaryOnProse = Boolean(checked);
    saveSettings();
    syncGlossaryTogglesUI();
  };

  document.getElementById('ns-quick-inject-glossary-toggle')?.addEventListener('change', (e) =>
    setInjectGlossaryEnabled(e.target.checked)
  );
  document.getElementById('ns-glossary-inject-cb')?.addEventListener('change', (e) =>
    setInjectGlossaryEnabled(e.target.checked)
  );
  document.getElementById('ns-glossary-autofix-cb')?.addEventListener('change', (e) =>
    setAutoFixGlossaryEnabled(e.target.checked)
  );

  document.getElementById('ns-cons-scope-select')?.addEventListener('change', () => handleRunLocalConsistencyScan(true));
  document.getElementById('ns-cons-include-meta-cb')?.addEventListener('change', () => handleRunLocalConsistencyScan(true));
  document.getElementById('ns-cons-include-heuristics-cb')?.addEventListener('change', () =>
    handleRunLocalConsistencyScan(true)
  );
  document.getElementById('ns-cons-local-scan-btn')?.addEventListener('click', () => handleRunLocalConsistencyScan(false));
  document.getElementById('ns-cons-ai-audit-btn')?.addEventListener('click', () => handleRunAIConsistencyAudit());
  document.getElementById('ns-cons-quick-preview-btn')?.addEventListener('click', () => handlePreviewQuickCustomReplace());
  document.getElementById('ns-cons-quick-canonical')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handlePreviewQuickCustomReplace();
    }
  });

  document.getElementById('ns-cons-select-safe-btn')?.addEventListener('click', () => {
    for (const f of runtimeState.consistencyFindings) {
      f.checked = Boolean(f.autoReplaceSafe) && f.totalHits > 0;
    }
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-select-all-btn')?.addEventListener('click', () => {
    for (const f of runtimeState.consistencyFindings) {
      f.checked = f.totalHits > 0;
      (f.chapterHits || []).forEach((c) => {
        c.selected = true;
      });
    }
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-clear-sel-btn')?.addEventListener('click', () => {
    for (const f of runtimeState.consistencyFindings) {
      f.checked = false;
    }
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-apply-batch-btn')?.addEventListener('click', () => handleApplyBatchConsistencyReplace());

  document.getElementById('ns-glossary-add-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    if (!Array.isArray(book.glossary)) book.glossary = [];
    book.glossary.unshift(
      normalizeGlossaryEntry(
        {
          category:
            runtimeState.glossaryFilterCat && runtimeState.glossaryFilterCat !== 'all'
              ? runtimeState.glossaryFilterCat
              : 'character',
          canonical: '',
          variants: [],
          aliasesAllowed: [],
          note: '',
          enabled: true,
        },
        uid
      )
    );
    runtimeState.glossarySearchQuery = '';
    const searchEl = document.getElementById('ns-glossary-search-input');
    if (searchEl) searchEl.value = '';
    saveCurrentBookDebounced();
    renderGlossaryListSection();
    updateConsistencySegCounts();
    updateTopNavStatusIndicators(book);
    const firstInput = document.querySelector('#ns-glossary-list .ns-gls-canonical');
    firstInput?.focus();
  });

  document.getElementById('ns-glossary-seed-wi-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const worldEntries = await loadBoundWorldEntriesForConsistency(book);
    if (!worldEntries.length) {
      notify('warning', '当前小说尚未关联有效的酒馆世界书（或关联世界书为空），请先在「世界书同步」中绑定或手动新增词条');
      return;
    }
    const { addedCount, skippedCount } = seedGlossaryFromWorldInfoEntries(book, worldEntries, uid);
    saveCurrentBookDebounced();
    renderGlossaryListSection();
    updateConsistencySegCounts();
    syncGlossaryTogglesUI();
    updateTopNavStatusIndicators(book);
    if (addedCount > 0) {
      notify('success', `已从关联世界书导入 ${addedCount} 条标准词条${skippedCount ? `（跳过已存在 ${skippedCount} 条）` : ''}`);
    } else {
      notify('info', '关联世界书中的词条均已存在于标准词表中');
    }
  });

  document.getElementById('ns-glossary-filter-cat')?.addEventListener('change', renderGlossaryListSection);
  document.getElementById('ns-glossary-search-input')?.addEventListener('input', renderGlossaryListSection);

  document.getElementById('ns-glossary-export-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const list = normalizeBookGlossary(book.glossary, uid).filter((g) => g.canonical);
    if (!list.length) {
      notify('warning', '当前标准词表为空，暂无可导出的词条');
      return;
    }
    const safeName = (book.bookTitle || '小说').replace(/[\\/:*?"<>|]/g, '_');
    triggerBrowserDownload(
      `${safeName}_标准词表.json`,
      JSON.stringify({ bookTitle: book.bookTitle, glossary: list }, null, 2),
      'application/json;charset=utf-8'
    );
  });

  document.getElementById('ns-glossary-import-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const check = validateImportableFile(file, 'json');
    if (!check.ok) {
      notify('warning', check.reason);
      e.target.value = '';
      return;
    }
    try {
      const raw = await decodeFileSmart(file);
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.glossary) ? parsed.glossary : null;
      if (!arr) {
        notify('error', '未在该 JSON 中找到有效的标准词表数组');
        return;
      }
      const book = getCurrentBook();
      book.glossary = normalizeBookGlossary([...(book.glossary || []), ...arr], uid);
      saveCurrentBookDebounced();
      renderGlossaryListSection();
      updateConsistencySegCounts();
      syncGlossaryTogglesUI();
      updateTopNavStatusIndicators(book);
      notify('success', `已合并导入标准词表（当前共 ${book.glossary.length} 条）`);
    } catch (err) {
      notify('error', `导入标准词表失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
}
