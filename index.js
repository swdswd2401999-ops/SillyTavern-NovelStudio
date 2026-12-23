/**
 * SillyTavern - Novel Studio (小说续写与重写工作台) v2.2.0 性能优化与体验升级版
 */

import {
  REWRITE_PRESETS,
  iconSvg,
  getSTContext,
  notify,
  countWords,
  formatWordCount,
  escapeHtml,
} from './utils.js';

import {
  dbListBookMetas,
  dbGetBook,
  dbSaveBook,
  summarizeBookMeta,
} from './db.js';

import {
  collectVoiceAnchorBlocks,
  collectPlotThreadsPromptBlock,
} from './extractors.js';

import {
  loadTavernPresetData,
  parsePresetPromptEntries,
  recommendWritingEntryIds,
  parsePresetRegexScripts,
  recommendProseRegexIds,
  describePresetBridgeStatus,
} from './preset-bridge.js';

import {
  normalizeBookGlossary,
  collectGlossaryPromptBlock,
} from './consistency.js';

import { searchAcrossBook, computeInlineProseDiff } from './context-engine.js';

import {
  describeTaskRoute,
  getLastProseRegexReport,
  getLastProseGlossaryReport,
  abortActiveRoutedRequest,
} from './llm-router.js';

import {
  DEFAULT_SETTINGS,
  runtimeState,
  registerStateUICallbacks,
  createEmptyVolume,
  createEmptyChapter,
  syncBookUnifiedStyle,
  normalizeBookStructure,
  reorderBookChaptersByVolumes,
  recomputeBookWordCache,
  updateChapterWordCacheIncremental,
  getChapterWordsFast,
  getBookTotalWordsFast,
  getSettings,
  saveSettings,
  getDefaultBoundWorldName,
  computeBookDigestSignature,
  getCurrentBook,
  initOrSyncBookshelf,
  saveCurrentBookDebounced,
  cancelPendingBookSave,
  flushPendingBookSave,
  createSafetySnapshotNow,
  startAutoSnapshotLoop,
  getActiveChapter,
  getChapterVolume,
  pushUndoSnapshot,
  popUndoSnapshot,
  popRedoSnapshot,
} from './state.js';

import {
  collectTwoTierMemory,
  buildChapterSummaryRequest,
  buildVolumeSummaryRequest,
  callTavernLLM,
  buildContinuationRequest,
  buildRewriteRequest,
} from './prompt-builder.js';

import { syncGlossaryTogglesUI } from './consistency-ui.js';

import {
  registerWorkspaceActions,
  buildCenterModalElement,
  openCenterModal,
  closeCenterModal,
  syncPresetBridgeTogglesUI,
  updateRouterBadgeUI,
  refreshSettingsProfileDropdowns,
  renderRouterModalFields,
  renderPresetBridgePane,
  handleRunThreadsAudit,
  handleOneClickChapterSettle,
  handleRunWIExtraction,
  renderMemoryTimelineModal,
  createNewBookFlow,
  bindCenterModalEvents,
} from './center-modals.js';

/* ---------------- 与酒馆聊天楼层双向同步 ---------------- */

async function importChaptersFromChatFloors() {
  const ctx = getSTContext();
  if (!ctx || !Array.isArray(ctx.chat) || !ctx.chat.length) {
    notify('warning', '当前聊天没有可导入的消息楼层');
    return;
  }
  const validFloors = ctx.chat.filter((m) => !m.is_system && String(m.mes || '').trim());
  if (!validFloors.length) {
    notify('warning', '未找到非系统的有效正文楼层');
    return;
  }

  await createSafetySnapshotNow('从聊天楼层导入前自动快照');
  const book = getCurrentBook();
  const targetVolId = getActiveChapter(book).volumeId || book.volumes[0].id;
  const imported = validFloors.map((m, idx) =>
    createEmptyChapter(
      book.chapters.length + idx + 1,
      {
        title: `楼层 #${idx + 1} (${m.name || (m.is_user ? '用户' : '角色')})`,
        content: String(m.mes || '').trim(),
      },
      targetVolId
    )
  );

  if (book.chapters.length === 1 && !book.chapters[0].content.trim()) {
    book.chapters = imported;
  } else {
    book.chapters.push(...imported);
  }
  reorderBookChaptersByVolumes(book);
  recomputeBookWordCache(book);
  runtimeState.activeChapterId = imported[0].id;
  book.activeChapterId = runtimeState.activeChapterId;
  saveCurrentBookDebounced();
  await renderStudioAll();
  notify('success', `已从当前聊天导入 ${imported.length} 个楼层作为章节`);
}

async function pushActiveChapterToChat() {
  const ctx = getSTContext();
  if (!ctx || !Array.isArray(ctx.chat)) {
    notify('warning', '请先在酒馆中选择一个角色或聊天存档');
    return;
  }
  const book = getCurrentBook();
  const ch = getActiveChapter(book);
  if (!ch.content.trim()) {
    notify('warning', '当前章节正文为空，无法推送到聊天楼层');
    return;
  }

  const charName = ctx.characters?.[ctx.characterId]?.name || book.bookTitle || '旁白';
  ctx.chat.push({
    name: charName,
    is_user: false,
    is_system: false,
    send_date: new Date().toISOString(),
    mes: `### ${ch.title}\n\n${ch.content.trim()}`,
  });

  if (typeof ctx.saveChat === 'function') await ctx.saveChat();
  if (typeof ctx.reloadCurrentChat === 'function') await ctx.reloadCurrentChat();
  notify('success', `已将「${ch.title}」追加到当前酒馆聊天最后一层`);
}

/* ---------------- 工作台极简稿纸 DOM 构建（v2.1.0 减法重构版） ---------------- */

function buildStudioDOM() {
  if (document.getElementById('ns-studio-overlay')) return;

  const settings = getSettings();

  const quickBtn = document.createElement('button');
  quickBtn.id = 'ns-quick-launch-btn';
  quickBtn.type = 'button';
  quickBtn.innerHTML = '<span class="ns-dot ns-dot-active"></span><span>小说工作台</span>';
  quickBtn.style.display = settings.showFloatingBtn ? 'inline-flex' : 'none';
  quickBtn.addEventListener('click', () => toggleStudio(true));
  document.body.appendChild(quickBtn);

  const overlay = document.createElement('div');
  overlay.id = 'ns-studio-overlay';
  overlay.className = `ns-hidden ns-mode-${settings.studioMode || 'fullscreen'}`;
  overlay.innerHTML = `
    <header class="ns-topbar">
      <div class="ns-topbar-left">
        <button id="ns-toggle-sidebar-btn" class="ns-icon-btn" type="button" title="展开或收起左侧目录栏">
          ${iconSvg('sidebar')}
        </button>
        <span class="ns-brand">Novel Studio</span>
        <span class="ns-divider-v"></span>
        <span id="ns-stats-badge" class="ns-telemetry-text">本章 0 字 / 全书 0 字</span>
        <div id="ns-status-banner" class="ns-status-banner ns-hidden">
          <span class="ns-dot ns-dot-pulse"></span>
          <span id="ns-status-line">正在处理...</span>
          <button id="ns-abort-req-btn" class="ns-text-link ns-hidden" type="button" style="color:#ffb3b0; font-weight:600;">中止</button>
          <button id="ns-stop-batch-btn" class="ns-text-link ns-hidden" type="button" style="color:#ffb3b0; font-weight:600;">停止批量</button>
        </div>
      </div>

      <div class="ns-topbar-right">
        <button id="ns-context-pill-btn" class="ns-route-pill ns-context-pill" type="button" title="点击打开上下文透视镜，查看当前模型路由与各层挂载明细">
          <span id="ns-router-dot" class="ns-dot"></span>
          <span id="ns-context-pill-text">主连接 · 挂载 0 项</span>
        </button>
        <button id="ns-open-center-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="打开工程与设定中心（书架、记忆、伏笔、术语、文风、世界书、预设、导入导出与模型路由）">
          工程中心
        </button>

        <span class="ns-divider-v"></span>

        <button id="ns-zen-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="切换纯净专注写作视图 (Esc 退出)">专注</button>
        <button id="ns-quick-snapshot-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="保存本地安全快照 (Ctrl+S)">存快照</button>
        <button id="ns-undo-btn" class="ns-icon-btn" type="button" disabled title="撤销上一步正文变更 (焦点在输入框外按 Ctrl+Z)">
          ${iconSvg('undo')}
        </button>
        <button id="ns-redo-btn" class="ns-icon-btn" type="button" disabled title="重做已撤销的变更 (焦点在输入框外按 Ctrl+Shift+Z / Ctrl+Y)">
          ${iconSvg('redo')}
        </button>
        <button id="ns-toggle-mode-btn" class="ns-icon-btn" type="button" title="在全屏视图与右侧停靠栏之间切换">
          ${iconSvg('dock')}
        </button>
        <button id="ns-close-studio-btn" class="ns-icon-btn" type="button" title="关闭工作台">
          ${iconSvg('close')}
        </button>
      </div>
    </header>

    <div class="ns-body">
      <aside id="ns-sidebar" class="ns-sidebar">
        <div class="ns-book-switcher">
          <div class="ns-field-label">
            <span>当前书架作品</span>
            <div style="display:flex; gap:6px;">
              <button id="ns-quick-new-book-btn" class="ns-text-link" type="button">新建</button>
              <button id="ns-open-shelf-btn" class="ns-text-link" type="button">书架与快照</button>
            </div>
          </div>
          <div class="ns-book-switcher-row">
            <select id="ns-quick-book-select" class="ns-select" title="一键切换本地书架中的小说"></select>
          </div>
        </div>

        <div class="ns-book-meta">
          <div style="display:flex; align-items:center; gap:6px;">
            <input id="ns-book-title-input" class="ns-input" type="text" placeholder="小说书名..." style="font-weight:600;" />
            <button id="ns-toggle-synopsis-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">总纲</button>
          </div>
          <div id="ns-synopsis-box" class="ns-synopsis-box ns-hidden">
            <div>
              <div class="ns-field-label"><span>全书总纲与核心设定</span></div>
              <textarea id="ns-global-synopsis" class="ns-textarea" rows="3" placeholder="概括核心主线、主角目标与世界观..."></textarea>
            </div>
            <div>
              <div class="ns-field-label">
                <span>本书统一叙事视角与文风规范</span>
                <button id="ns-sidebar-voice-btn" class="ns-text-link" type="button">从样章提炼</button>
              </div>
              <textarea id="ns-style-guide" class="ns-textarea" rows="2" placeholder="如：第三人称有限视角、克制冷峻（与工程中心文风规范实时共享）..."></textarea>
            </div>
          </div>
        </div>

        <div class="ns-chapter-header-bar">
          <span id="ns-chapter-count-label">1 卷 · 1 章</span>
          <div style="display:flex; gap:4px;">
            <button id="ns-toggle-book-search-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="全书全文检索定位 (Ctrl+Shift+F)">搜索</button>
            <button id="ns-add-volume-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">+ 分卷</button>
            <button id="ns-add-chapter-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">+ 章节</button>
          </div>
        </div>

        <div id="ns-book-search-panel" class="ns-book-search-panel ns-hidden">
          <div style="display:flex; gap:5px; align-items:center;">
            <input id="ns-book-search-input" class="ns-input" type="text" placeholder="搜索全书正文、细纲或摘要..." style="padding:4px 8px; font-size:12px;" />
            <button id="ns-book-search-clear-btn" class="ns-text-link" type="button">清空</button>
          </div>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:11px; color:var(--ns-text-muted);">
            <select id="ns-book-search-scope" class="ns-compact-select" style="font-size:11px;">
              <option value="all" selected>全部字段</option>
              <option value="prose">仅正文</option>
              <option value="meta">细纲与摘要</option>
            </select>
            <span id="ns-book-search-stats">输入关键词即刻检索</span>
          </div>
          <div id="ns-book-search-results" class="ns-book-search-results"></div>
        </div>

        <div id="ns-chapter-list" class="ns-chapter-list"></div>

        <div class="ns-sidebar-footer">
          <button id="ns-pull-chat-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">载入聊天楼层</button>
          <button id="ns-push-chat-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">推送本章至聊天</button>
        </div>
      </aside>

      <main class="ns-workspace">
        <section class="ns-manuscript-top">
          <div class="ns-manuscript-inner">
            <div class="ns-chapter-header-row">
              <div class="ns-chapter-title-group">
                <select id="ns-chapter-volume-select" class="ns-vol-pill-select" title="切换本章所属分卷"></select>
                <input id="ns-chapter-title-input" class="ns-chapter-title-clean" type="text" placeholder="输入章节标题，如：第1章 风起青萍" />
              </div>
              <div class="ns-chapter-workflow-actions">
                <button id="ns-toggle-outline-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">
                  <span id="ns-outline-dot" class="ns-dot"></span>
                  <span id="ns-toggle-outline-label">细纲与摘要</span>
                </button>
                <button id="ns-settle-chapter-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="本章写完后一键提炼本章记忆摘要并自动盘点更新伏笔账本">
                  章节收尾
                </button>
                <button id="ns-quick-extract-wi-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="提取本章新登场角色、地点与设定同步入酒馆世界书并自动登记标准词表">
                  提取设定
                </button>
              </div>
            </div>

            <div id="ns-threads-strip" class="ns-threads-strip ns-hidden">
              <div id="ns-inline-thread-chips" class="ns-thread-chips-wrap"></div>
              <button id="ns-inline-open-threads-btn" class="ns-text-link" type="button">管理账本</button>
            </div>

            <div id="ns-plan-container" class="ns-plan-drawer ns-hidden">
              <div>
                <div class="ns-field-label"><span>本章细纲与场景目标</span></div>
                <textarea id="ns-chapter-outline" class="ns-textarea" rows="3" placeholder="梳理本章起承转合、核心冲突与出场人物..."></textarea>
              </div>
              <div>
                <div class="ns-field-label">
                  <span>本章记忆摘要（供后续章节自动检索）</span>
                  <div style="display:flex; gap:8px;">
                    <button id="ns-gen-summary-btn" class="ns-text-link" type="button">单独生成摘要</button>
                    <button id="ns-quick-audit-threads-btn" class="ns-text-link" type="button">单独盘点伏笔</button>
                    <button id="ns-archive-cur-vol-btn" class="ns-text-link" type="button">合成卷归档</button>
                  </div>
                </div>
                <textarea id="ns-chapter-summary" class="ns-textarea" rows="3" placeholder="写完本章后点击右上「章节收尾」自动生成摘要并盘点伏笔，也可在此手动编辑..."></textarea>
              </div>
            </div>
          </div>
        </section>

        <div id="ns-onboarding-strip" class="ns-onboarding-strip ns-hidden">
          <span style="font-size:12.5px; color:var(--ns-text-secondary);">快速开始创作或导入现成作品：</span>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button id="ns-onboard-import-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">导入本地 TXT / MD 小说</button>
            <button id="ns-onboard-preset-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">借用酒馆预设与正则</button>
            <button id="ns-onboard-voice-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">采样提取原作文风</button>
            <button id="ns-onboard-outline-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">展开总纲与首章细纲</button>
          </div>
        </div>

        <section class="ns-editor-scroll">
          <textarea id="ns-editor-textarea" placeholder="在此撰写或粘贴小说正文……（鼠标拖选任意段落可自动唤出局部改写栏，按 Ctrl+S 保存本地去重快照）"></textarea>
        </section>

        <section id="ns-review-drawer" class="ns-review-drawer ns-hidden">
          <div class="ns-review-inner">
            <div class="ns-review-header">
              <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                <strong id="ns-review-title" style="font-size:13.5px;">生成草稿预览</strong>
                <div id="ns-review-cand-bar" class="ns-review-cand-bar ns-hidden">
                  <button id="ns-review-prev-cand-btn" class="ns-text-link" type="button">上一版</button>
                  <span id="ns-review-cand-indicator" style="color:var(--ns-text-main); font-weight:600;">版本 1 / 1</span>
                  <button id="ns-review-next-cand-btn" class="ns-text-link" type="button">下一版</button>
                  <span class="ns-divider-v" style="height:11px;"></span>
                  <button id="ns-review-compare-cand-btn" class="ns-text-link" type="button" title="在左侧栏并排展示另一候选版本以便对比择优或局部摘录">对照他版</button>
                  <button id="ns-review-del-cand-btn" class="ns-text-link" type="button" style="color:#e58380;">删此版</button>
                </div>
                <button id="ns-review-diff-toggle-btn" class="ns-text-link ns-hidden" type="button" title="在左侧高亮标出删除与新增词句">高亮对照 Diff</button>
              </div>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button id="ns-review-accept-full-settle-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="采纳当前版本正文并立即在后台更新本章摘要与伏笔账本">采纳并收尾本章</button>
                <button id="ns-review-accept-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button">采纳写入正文</button>
                <button id="ns-review-retry-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="保留当前草稿并追加生成一版新候选稿供对比切换">再来一版</button>
                <button id="ns-review-discard-btn" class="ns-btn ns-btn-danger ns-btn-sm" type="button">放弃</button>
              </div>
            </div>
            <div id="ns-review-columns" class="ns-review-columns">
              <div id="ns-review-orig-col" class="ns-review-col">
                <div class="ns-field-label">
                  <span id="ns-review-orig-label">原选段对照</span>
                  <span id="ns-review-diff-stats" class="ns-diff-stats ns-hidden"></span>
                </div>
                <textarea id="ns-review-orig-text" class="ns-textarea" readonly></textarea>
                <div id="ns-review-diff-view" class="ns-review-diff-view ns-hidden"></div>
              </div>
              <div class="ns-review-col">
                <div class="ns-field-label"><span id="ns-review-new-label">新生成正文（采纳前可直接修改微调，不同版本独立保存）</span></div>
                <textarea id="ns-review-new-text" class="ns-textarea"></textarea>
              </div>
            </div>
          </div>
        </section>

        <!-- 极简减负底部指令坞：5 项挂载开关与上文窗口收纳至折叠菜单 -->
        <footer class="ns-command-dock-wrap">
          <div id="ns-command-dock" class="ns-command-dock">
            <div id="ns-dock-continue-view">
              <div class="ns-dock-meta-row" style="margin-bottom:6px;">
                <div class="ns-dock-controls-group">
                  <strong style="color:var(--ns-text-main); font-weight:600;">定向续写</strong>
                  <span>篇幅</span>
                  <select id="ns-continue-words-select" class="ns-compact-select">
                    <option value="500">约 500 字</option>
                    <option value="1000" selected>约 1000 字</option>
                    <option value="1500">约 1500 字</option>
                    <option value="2500">约 2500 字</option>
                    <option value="0">不限字数</option>
                  </select>

                  <details id="ns-dock-mount-popover" class="ns-dock-popover">
                    <summary class="ns-dock-popover-trigger">
                      <span id="ns-dock-mount-summary">挂载与参数 (4/5)</span>
                    </summary>
                    <div class="ns-dock-popover-menu">
                      <div class="ns-dock-popover-title">上下文注入与后处理开关</div>
                      <label class="ns-inline-check">
                        <input id="ns-quick-inject-memory-toggle" type="checkbox" checked />
                        <span>双层记忆与跨卷唤醒</span>
                      </label>
                      <label class="ns-inline-check">
                        <input id="ns-quick-inject-threads-toggle" type="checkbox" checked />
                        <span>未回收伏笔防剧透约束</span>
                      </label>
                      <label class="ns-inline-check">
                        <input id="ns-quick-inject-glossary-toggle" type="checkbox" checked />
                        <span>标准词表称谓与专名锁定</span>
                      </label>
                      <label class="ns-inline-check">
                        <input id="ns-quick-inject-preset-toggle" type="checkbox" checked />
                        <span>优先复用酒馆/配置档预设提示词</span>
                      </label>
                      <label class="ns-inline-check">
                        <input id="ns-quick-inject-regex-toggle" type="checkbox" />
                        <span>借用预设正则清洗生成正文</span>
                      </label>
                      <div class="ns-dock-popover-row">
                        <span>紧邻上文窗口</span>
                        <select id="ns-context-chars-select" class="ns-compact-select">
                          <option value="3000">近 3000 字</option>
                          <option value="6000" selected>近 6000 字</option>
                          <option value="12000">近 12000 字</option>
                          <option value="20000">近 20000 字</option>
                        </select>
                      </div>
                    </div>
                  </details>
                </div>

                <div style="display:flex; align-items:center; gap:10px;">
                  <button id="ns-dock-open-inspector-btn" class="ns-text-link" type="button" title="干跑预览本轮续写将发送的各层上下文占比、跨卷唤醒章及世界书命中明细">上下文透视</button>
                  <button id="ns-switch-full-rewrite-btn" class="ns-text-link" type="button">整章改写</button>
                </div>
              </div>
              <div class="ns-dock-input-row">
                <input id="ns-next-beat" class="ns-dock-input" type="text" placeholder="输入下一段剧情走向指令（留空则按本章细纲自然推进，按 Enter 发送）..." />
                <button id="ns-continue-btn" class="ns-btn ns-btn-primary" type="button">续写正文</button>
              </div>
            </div>

            <div id="ns-dock-rewrite-view" class="ns-hidden">
              <div class="ns-dock-meta-row" style="margin-bottom:6px;">
                <div class="ns-dock-controls-group">
                  <strong id="ns-selection-pill" style="color:#f0d7a8; font-weight:600;">已选片段</strong>
                  <button id="ns-dock-rewrite-inspector-btn" class="ns-text-link" type="button" title="预览当前改写请求的完整上下文与世界书命中">上下文透视</button>
                  <button id="ns-clear-selection-btn" class="ns-text-link" type="button">返回续写模式</button>
                </div>
                <div id="ns-preset-chips" class="ns-preset-chips"></div>
              </div>
              <div class="ns-dock-input-row">
                <input id="ns-rewrite-instruction" class="ns-dock-input" type="text" placeholder="输入改写或润色要求（可点选上方快捷预设，按 Enter 发送）..." />
                <button id="ns-rewrite-btn" class="ns-btn ns-btn-primary" type="button">改写选段</button>
              </div>
            </div>
          </div>
        </footer>
      </main>
    </div>
  `;
  document.body.appendChild(overlay);
  document.body.appendChild(buildCenterModalElement());

  renderPresetChips();
  bindStudioEvents();
  bindCenterModalEvents();
}

function renderPresetChips() {
  const container = document.getElementById('ns-preset-chips');
  if (!container) return;
  container.innerHTML = REWRITE_PRESETS.map(
    (item, idx) => `<button class="ns-chip" type="button" data-preset-idx="${idx}">${escapeHtml(item.label)}</button>`
  ).join('');
  container.querySelectorAll('.ns-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const preset = REWRITE_PRESETS[Number(btn.dataset.presetIdx)];
      const input = document.getElementById('ns-rewrite-instruction');
      if (preset && input) {
        input.value = preset.prompt;
        input.focus();
      }
    });
  });
}

/* ---------------- 左侧栏全书全文毫秒级搜索与精准偏移跳转 ---------------- */

function toggleBookSearchDrawer(forceState) {
  const panel = document.getElementById('ns-book-search-panel');
  const btn = document.getElementById('ns-toggle-book-search-btn');
  if (!panel) return;

  if (runtimeState.zenMode && forceState === true) {
    toggleZenMode(false);
  }
  if (runtimeState.sidebarCollapsed && forceState === true) {
    runtimeState.sidebarCollapsed = false;
    document.getElementById('ns-sidebar')?.classList.remove('ns-collapsed');
  }

  const next = typeof forceState === 'boolean' ? forceState : !runtimeState.showBookSearch;
  runtimeState.showBookSearch = next;
  panel.classList.toggle('ns-hidden', !next);
  btn?.classList.toggle('ns-active', next);

  if (next) {
    const inp = document.getElementById('ns-book-search-input');
    if (inp) {
      inp.focus();
      inp.select();
    }
    renderBookSearchResults();
  }
}

function renderBookSearchResults() {
  const inp = document.getElementById('ns-book-search-input');
  const scopeSel = document.getElementById('ns-book-search-scope');
  const statsEl = document.getElementById('ns-book-search-stats');
  const resultsEl = document.getElementById('ns-book-search-results');
  if (!resultsEl || !statsEl) return;

  const query = (inp?.value ?? runtimeState.bookSearchQuery ?? '').trim();
  const fieldScope = scopeSel?.value || runtimeState.bookSearchScope || 'all';
  runtimeState.bookSearchQuery = query;
  runtimeState.bookSearchScope = fieldScope;

  if (!query) {
    statsEl.textContent = '输入关键词即刻检索';
    resultsEl.innerHTML = '';
    return;
  }

  const book = getCurrentBook();
  const searchRes = searchAcrossBook(book, query, { fieldScope, maxSnippetsPerField: 5 });
  statsEl.textContent =
    searchRes.totalHits > 0
      ? `共 ${searchRes.totalHits} 处 · ${searchRes.matchedChapterCount} 章`
      : '未找到匹配内容';

  if (!searchRes.results.length) {
    resultsEl.innerHTML = `<div style="font-size:11.5px; color:var(--ns-text-muted); padding:10px 6px; text-align:center;">全书未找到「${escapeHtml(
      query
    )}」</div>`;
    return;
  }

  resultsEl.innerHTML = searchRes.results
    .map(
      (group) => `
      <div class="ns-search-res-card">
        <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; font-size:11.5px;">
          <strong style="color:var(--ns-text-main); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(
            group.chapterTitle
          )}</strong>
          <span class="ns-pill-tag ${group.field === 'content' ? 'ns-pill-accent' : 'ns-pill-gold'}">${escapeHtml(
        group.fieldLabel
      )} ${group.fieldHits}</span>
        </div>
        ${group.matches
          .map(
            (m) => `
          <button type="button" class="ns-search-snippet-btn" data-chid="${escapeHtml(
            group.chapterId
          )}" data-field="${escapeHtml(group.field)}" data-offset="${m.offset}" data-len="${m.length}">
            ${escapeHtml(m.prefixEllipsis)}${escapeHtml(m.before)}<mark class="ns-search-hit">${escapeHtml(
              m.match
            )}</mark>${escapeHtml(m.after)}${escapeHtml(m.suffixEllipsis)}
          </button>
        `
          )
          .join('')}
      </div>
    `
    )
    .join('');

  resultsEl.querySelectorAll('.ns-search-snippet-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const chId = btn.dataset.chid;
      const field = btn.dataset.field;
      const offset = Number(btn.dataset.offset) || 0;
      const len = Number(btn.dataset.len) || 0;

      switchActiveChapter(chId);

      let targetInput = null;
      if (field === 'content') {
        targetInput = document.getElementById('ns-editor-textarea');
      } else if (field === 'title') {
        targetInput = document.getElementById('ns-chapter-title-input');
      } else if (field === 'nextBeat') {
        targetInput = document.getElementById('ns-next-beat');
      } else if (field === 'outline' || field === 'summary') {
        runtimeState.showOutline = true;
        document.getElementById('ns-plan-container')?.classList.remove('ns-hidden');
        updateTopNavStatusIndicators();
        targetInput = document.getElementById(field === 'outline' ? 'ns-chapter-outline' : 'ns-chapter-summary');
      }

      if (targetInput) {
        const val = targetInput.value || '';
        const safeStart = Math.min(offset, val.length);
        const safeEnd = Math.min(offset + len, val.length);
        targetInput.focus();
        targetInput.setSelectionRange(safeStart, safeEnd);
        if (targetInput.tagName === 'TEXTAREA' && val.length > 0) {
          const ratio = safeStart / val.length;
          targetInput.scrollTop = Math.max(0, Math.floor(targetInput.scrollHeight * ratio - 110));
        }
        if (field === 'content' && safeEnd > safeStart) {
          runtimeState.selection = {
            chapterId: chId,
            start: safeStart,
            end: safeEnd,
            text: val.slice(safeStart, safeEnd),
          };
          updateCommandDockModeUI();
        }
      }
    });
  });
}



/* ---------------- 顶栏聚合胶囊、底部折叠摘要与工作区状态同步 ---------------- */

function setStatusText(msg = '') {
  const banner = document.getElementById('ns-status-banner');
  const line = document.getElementById('ns-status-line');
  if (line) line.textContent = msg;
  if (banner) banner.classList.toggle('ns-hidden', !msg);
}

function updateUndoButtonUI() {
  const undoBtn = document.getElementById('ns-undo-btn');
  const redoBtn = document.getElementById('ns-redo-btn');
  if (undoBtn) undoBtn.disabled = runtimeState.undoStack.length === 0 || runtimeState.isGenerating;
  if (redoBtn) redoBtn.disabled = runtimeState.redoStack.length === 0 || runtimeState.isGenerating;
}

/**
 * O(1) 原地刷新当前选中书在顶置下拉框中的字数与章数，打字落盘时绝不重读全书架 IndexedDB
 */
function patchActiveBookSelectOption(book = getCurrentBook()) {
  const sel = document.getElementById('ns-quick-book-select');
  if (!sel || !book) return;
  const opt = [...sel.options].find((o) => o.value === book.bookId);
  if (!opt) return;
  const m = summarizeBookMeta(book);
  opt.textContent = `《${m.bookTitle}》 (${m.chapterCount}章 · ${formatWordCount(m.totalWords)})`;
}

async function refreshQuickBookSelect() {
  const sel = document.getElementById('ns-quick-book-select');
  if (!sel) return;
  const cur = getCurrentBook();
  const metas = await dbListBookMetas();
  const list = metas.length ? metas : [summarizeBookMeta(cur)];

  sel.innerHTML = list
    .map((m) => {
      const meta = m.bookId === cur.bookId ? summarizeBookMeta(cur) : summarizeBookMeta(m);
      return `<option value="${escapeHtml(meta.bookId)}" ${meta.bookId === cur.bookId ? 'selected' : ''}>《${escapeHtml(
        meta.bookTitle
      )}》 (${meta.chapterCount}章 · ${formatWordCount(meta.totalWords)})</option>`;
    })
    .join('');
}

let topNavRefreshTimer = null;
function scheduleTopNavRefresh(delayMs = 180) {
  clearTimeout(topNavRefreshTimer);
  topNavRefreshTimer = setTimeout(() => {
    topNavRefreshTimer = null;
    updateTopNavStatusIndicators();
  }, delayMs);
}

function updateDockMountSummaryUI() {
  const settings = getSettings();
  const switches = [
    Boolean(settings.injectMemorySummaries),
    Boolean(settings.injectPlotThreads),
    settings.injectGlossary !== false,
    Boolean(settings.presetBridge?.enabled),
    Boolean(settings.presetBridge?.regexEnabled),
  ];
  const onCount = switches.filter(Boolean).length;
  const ctxChars = Number(document.getElementById('ns-context-chars-select')?.value ?? settings.maxContextChars) || 6000;
  const kLabel = ctxChars >= 1000 ? `${Math.round(ctxChars / 1000)}k` : `${ctxChars}`;
  const summaryEl = document.getElementById('ns-dock-mount-summary');
  if (summaryEl) {
    summaryEl.textContent = `挂载与参数 (${onCount}/5 · 近${kLabel}字)`;
  }
}

function updateTopNavStatusIndicators(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const ctx = getSTContext();
  const settings = getSettings();

  syncPresetBridgeTogglesUI();
  syncGlossaryTogglesUI();
  updateRouterBadgeUI();

  // 计算顶栏单一聚合胶囊文案（模型连接 + 活跃上下文层数）
  const proseRoute = describeTaskRoute(ctx, settings, 'continue');
  const routeShort = proseRoute.mode === 'main' ? '主连接' : (proseRoute.profile?.name || '独立配置').slice(0, 10);

  const mountedDetails = [];
  // 顶栏胶囊刷新跳过跨卷 TF-IDF 检索，避免每次按键重复全书打分
  const memInfo = collectTwoTierMemory(book, chapter.id, { enableEpisodicRecall: false });
  if (settings.injectMemorySummaries && (memInfo.archivedVolCount || memInfo.injectedChCount)) {
    mountedDetails.push(`记忆(${memInfo.archivedVolCount}卷+${memInfo.injectedChCount}章)`);
  }
  const activeThreads = (book.plotThreads || []).filter((t) => t.status === 'active' || t.status === 'progressed').length;
  if (settings.injectPlotThreads && activeThreads > 0) {
    mountedDetails.push(`伏笔(${activeThreads})`);
  }
  const activeGlossary = normalizeBookGlossary(book.glossary).filter((g) => g.enabled && g.canonical).length;
  if (settings.injectGlossary !== false && activeGlossary > 0) {
    mountedDetails.push(`词表(${activeGlossary})`);
  }
  const voiceInfo = collectVoiceAnchorBlocks(book);
  if (voiceInfo.isActive) {
    mountedDetails.push('原作文风');
  }
  const targetWI = book.linkedWorldBook || getDefaultBoundWorldName();
  const pinnedTotal = book.wiOverrides?.pinnedIds?.length || 0;
  if (settings.includeWorldInfo && (targetWI || pinnedTotal > 0)) {
    mountedDetails.push(pinnedTotal > 0 ? `世界书(强挂${pinnedTotal})` : `世界书(${String(targetWI).slice(0, 6)})`);
  }
  const presetStatus = describePresetBridgeStatus(ctx, settings);
  if (presetStatus.active) {
    mountedDetails.push(presetStatus.label);
  }

  const pillTextEl = document.getElementById('ns-context-pill-text');
  const pillBtnEl = document.getElementById('ns-context-pill-btn');
  if (pillTextEl) {
    pillTextEl.textContent =
      mountedDetails.length > 0 ? `${routeShort} · 已挂载 ${mountedDetails.length} 项` : `${routeShort} · 基础上下文`;
  }
  if (pillBtnEl) {
    pillBtnEl.title =
      mountedDetails.length > 0
        ? `当前生效层：${mountedDetails.join(' / ')}\n点击打开上下文透视镜查看完整消息栈与配额占比`
        : '点击打开上下文透视镜查看完整消息栈与世界书命中状态';
  }

  const outlineDot = document.getElementById('ns-outline-dot');
  const outlineLabel = document.getElementById('ns-toggle-outline-label');
  const hasPlan = Boolean(chapter.outline?.trim() || chapter.summary?.trim());
  if (outlineDot) outlineDot.className = hasPlan ? 'ns-dot ns-dot-active' : 'ns-dot';
  if (outlineLabel) outlineLabel.textContent = runtimeState.showOutline ? '收起细纲' : '细纲与摘要';

  const onboardEl = document.getElementById('ns-onboarding-strip');
  if (onboardEl) {
    const totalWords = getBookTotalWordsFast(book);
    const isFreshEmpty = book.chapters.length === 1 && totalWords === 0 && !runtimeState.zenMode;
    onboardEl.classList.toggle('ns-hidden', !isFreshEmpty);
  }

  const batchPriorBtn = document.getElementById('ns-batch-prior-summary-btn');
  if (batchPriorBtn) {
    batchPriorBtn.textContent =
      memInfo.unsummarizedPriorCount > 0 ? `补全前序缺漏摘要 (${memInfo.unsummarizedPriorCount}章)` : '前序章摘要已齐';
  }

  updateDockMountSummaryUI();
  renderInlineThreadsBar(book, chapter);
}

function renderInlineThreadsBar(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const stripEl = document.getElementById('ns-threads-strip');
  const chipsContainer = document.getElementById('ns-inline-thread-chips');
  const toggleEl = document.getElementById('ns-quick-inject-threads-toggle');
  const settings = getSettings();
  if (toggleEl) toggleEl.checked = Boolean(settings.injectPlotThreads);
  if (!stripEl || !chipsContainer) return;

  const info = collectPlotThreadsPromptBlock(book, chapter.id, true);
  if (!info.visibleThreads.length) {
    stripEl.classList.add('ns-hidden');
    chipsContainer.innerHTML = '';
    return;
  }

  stripEl.classList.remove('ns-hidden');
  chipsContainer.innerHTML =
    `<span style="font-size:11.5px; color:var(--ns-text-muted); margin-right:2px;">活跃伏笔 (${info.activeCount}，点选切换本章填坑)：</span>` +
    info.visibleThreads
      .slice(0, 14)
      .map((t) => {
        const isAdv = t.injectMode === 'advance';
        const stateTag = isAdv ? '[推进]' : '[保温]';
        return `<button class="ns-thread-chip ${isAdv ? 'ns-thread-advance' : ''}" type="button" data-tid="${escapeHtml(
          t.id
        )}" title="${escapeHtml(t.latestNote || t.title)}&#10;点击在 [保温防泄底] 与 [本章重点推进填坑] 之间切换">${stateTag} ${escapeHtml(
          t.title
        )}</button>`;
      })
      .join('');

  chipsContainer.querySelectorAll('.ns-thread-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const target = book.plotThreads.find((t) => t.id === chip.dataset.tid);
      if (!target) return;
      target.injectMode = target.injectMode === 'advance' ? 'guard' : 'advance';
      saveCurrentBookDebounced();
      renderInlineThreadsBar(book, chapter);
    });
  });
}

function updateWordStatsUI(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const chWords = getChapterWordsFast(chapter);
  const totalWords = getBookTotalWordsFast(book);
  const badge = document.getElementById('ns-stats-badge');
  if (badge) {
    badge.textContent = `本章 ${chWords.toLocaleString('zh-CN')} 字 / 全书 ${formatWordCount(totalWords)}`;
  }

  const memToggle = document.getElementById('ns-quick-inject-memory-toggle');
  if (memToggle) memToggle.checked = Boolean(getSettings().injectMemorySummaries);

  updateTopNavStatusIndicators(book, chapter);
}

function updateCommandDockModeUI() {
  const dock = document.getElementById('ns-command-dock');
  const contView = document.getElementById('ns-dock-continue-view');
  const rewView = document.getElementById('ns-dock-rewrite-view');
  const pill = document.getElementById('ns-selection-pill');
  const rewriteBtn = document.getElementById('ns-rewrite-btn');
  if (!dock || !contView || !rewView || !pill || !rewriteBtn) return;

  const activeCh = getActiveChapter();
  const hasValidSel =
    runtimeState.selection.chapterId === activeCh.id &&
    runtimeState.selection.end > runtimeState.selection.start &&
    runtimeState.selection.text.trim().length > 0;

  const showRewrite = hasValidSel || runtimeState.forceFullRewriteMode;
  dock.classList.toggle('ns-dock-is-rewrite', showRewrite);
  contView.classList.toggle('ns-hidden', showRewrite);
  rewView.classList.toggle('ns-hidden', !showRewrite);

  if (hasValidSel) {
    const snippet = runtimeState.selection.text.trim().replace(/\s+/g, ' ').slice(0, 20);
    const len = countWords(runtimeState.selection.text);
    pill.textContent = `选段改写 · 已选 ${len} 字「${snippet}${runtimeState.selection.text.length > 20 ? '…' : ''}」`;
    rewriteBtn.textContent = '改写选段';
  } else if (runtimeState.forceFullRewriteMode) {
    pill.textContent = `整章改写模式（共 ${getChapterWordsFast(activeCh)} 字）`;
    rewriteBtn.textContent = '执行整章改写';
  }
}

function buildChapterTagsHtml(ch, plantedCount) {
  const hasSum = Boolean(ch.summary?.trim());
  const hasOut = Boolean(ch.outline?.trim());
  return [
    plantedCount > 0 ? `<span class="ns-pill-tag ns-pill-gold">伏笔 ${plantedCount}</span>` : '',
    hasSum ? '<span class="ns-pill-tag ns-pill-accent">摘要</span>' : '',
    hasOut ? '<span class="ns-pill-tag">细纲</span>' : '',
  ].join('');
}

/**
 * 原地更新指定章节的目录角标与摘要统计（输入细纲/摘要时零整表 DOM 重建）
 */
function patchActiveChapterListMeta(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const listEl = document.getElementById('ns-chapter-list');
  if (!listEl || !chapter) return;

  const countEl = document.getElementById('ns-chapter-count-label');
  if (countEl) {
    const summarizedTotal = book.chapters.filter((c) => c.summary?.trim()).length;
    countEl.textContent = `${book.volumes.length} 卷 · ${book.chapters.length} 章（已摘 ${summarizedTotal}）`;
  }

  const itemEl = [...listEl.querySelectorAll('.ns-chapter-item')].find(
    (el) => el.dataset.chapterId === chapter.id
  );
  if (!itemEl) return;
  const tagsEl = itemEl.querySelector('.ns-chapter-tags');
  if (tagsEl) {
    const plantedCount = (book.plotThreads || []).filter(
      (t) => t.plantedChapterId === chapter.id && t.status !== 'resolved'
    ).length;
    tagsEl.innerHTML = buildChapterTagsHtml(chapter, plantedCount);
  }
}

function renderChapterList(book = getCurrentBook()) {
  const listEl = document.getElementById('ns-chapter-list');
  const countEl = document.getElementById('ns-chapter-count-label');
  if (!listEl) return;

  const prevScrollTop = listEl.scrollTop;
  const active = getActiveChapter(book);
  const summarizedTotal = book.chapters.filter((c) => c.summary?.trim()).length;
  if (countEl) {
    countEl.textContent = `${book.volumes.length} 卷 · ${book.chapters.length} 章（已摘 ${summarizedTotal}）`;
  }

  // O(C + T) 预汇总各章未回收伏笔数，避免在章节循环中反复 filter
  const plantedCounts = new Map();
  for (const t of book.plotThreads || []) {
    if (t.plantedChapterId && t.status !== 'resolved') {
      plantedCounts.set(t.plantedChapterId, (plantedCounts.get(t.plantedChapterId) || 0) + 1);
    }
  }

  const chaptersByVol = new Map();
  for (const ch of book.chapters) {
    let arr = chaptersByVol.get(ch.volumeId);
    if (!arr) {
      arr = [];
      chaptersByVol.set(ch.volumeId, arr);
    }
    arr.push(ch);
  }

  listEl.innerHTML = book.volumes
    .map((vol) => {
      const volChapters = chaptersByVol.get(vol.id) || [];
      const hasVolSum = Boolean(vol.volumeSummary?.trim());
      return `
        <div class="ns-volume-group" data-vol-id="${escapeHtml(vol.id)}">
          <div class="ns-volume-header" data-vol-id="${escapeHtml(vol.id)}">
            <div class="ns-volume-title-wrap">
              ${iconSvg(vol.collapsed ? 'chevronRight' : 'chevronDown', true)}
              <span>${escapeHtml(vol.title)}</span>
              <span style="font-weight:400; color:var(--ns-text-muted);">(${volChapters.length})</span>
              ${hasVolSum ? '<span class="ns-pill-tag ns-pill-gold">已归档</span>' : ''}
            </div>
            <div class="ns-vol-hover-actions">
              <button class="ns-icon-btn" type="button" data-vol-action="archive" title="合成本卷宏观归档记忆">归档</button>
              <button class="ns-icon-btn" type="button" data-vol-action="add_ch" title="在本卷末尾新建章节">${iconSvg(
                'plus',
                true
              )}</button>
              <button class="ns-icon-btn" type="button" data-vol-action="rename" title="重命名分卷">改名</button>
              ${
                book.volumes.length > 1
                  ? `<button class="ns-icon-btn" type="button" data-vol-action="delete" title="移除分卷">${iconSvg(
                      'trash',
                      true
                    )}</button>`
                  : ''
              }
            </div>
          </div>
          <div class="ns-volume-children ${vol.collapsed ? 'ns-hidden' : ''}">
            ${
              volChapters.length
                ? volChapters
                    .map((ch) => {
                      const isActive = ch.id === active.id;
                      const words = getChapterWordsFast(ch);
                      const plantedCount = plantedCounts.get(ch.id) || 0;
                      return `
                        <div class="ns-chapter-item ${isActive ? 'ns-active' : ''}" data-chapter-id="${escapeHtml(
                        ch.id
                      )}">
                          <div class="ns-chapter-item-top">
                            <span class="ns-chapter-item-title">${escapeHtml(ch.title)}</span>
                            <div class="ns-chapter-item-actions">
                              <button class="ns-icon-btn" type="button" data-action="up" title="上移">${iconSvg(
                                'arrowUp',
                                true
                              )}</button>
                              <button class="ns-icon-btn" type="button" data-action="down" title="下移">${iconSvg(
                                'arrowDown',
                                true
                              )}</button>
                              <button class="ns-icon-btn" type="button" data-action="delete" title="删除本章">${iconSvg(
                                'trash',
                                true
                              )}</button>
                            </div>
                          </div>
                          <div class="ns-chapter-item-meta">
                            <span class="ns-ch-words-span">${words.toLocaleString('zh-CN')} 字</span>
                            <span class="ns-chapter-tags">${buildChapterTagsHtml(ch, plantedCount)}</span>
                          </div>
                        </div>
                      `;
                    })
                    .join('')
                : `<div style="font-size:11px; color:var(--ns-text-muted); padding:4px 8px;">暂无章节</div>`
            }
          </div>
        </div>
      `;
    })
    .join('');

  listEl.scrollTop = prevScrollTop;
}

function renderActiveChapterFields(book = getCurrentBook()) {
  const ch = getActiveChapter(book);
  const bookTitleEl = document.getElementById('ns-book-title-input');
  const synopsisEl = document.getElementById('ns-global-synopsis');
  const styleEl = document.getElementById('ns-style-guide');
  const volSelectEl = document.getElementById('ns-chapter-volume-select');
  const chTitleEl = document.getElementById('ns-chapter-title-input');
  const chOutlineEl = document.getElementById('ns-chapter-outline');
  const nextBeatEl = document.getElementById('ns-next-beat');
  const chSummaryEl = document.getElementById('ns-chapter-summary');
  const editorEl = document.getElementById('ns-editor-textarea');
  const planContainer = document.getElementById('ns-plan-container');

  if (bookTitleEl) bookTitleEl.value = book.bookTitle || '';
  if (synopsisEl) synopsisEl.value = book.globalSynopsis || '';
  if (styleEl) styleEl.value = book.styleGuide || '';
  if (volSelectEl) {
    volSelectEl.innerHTML = book.volumes
      .map(
        (v) => `<option value="${escapeHtml(v.id)}" ${v.id === ch.volumeId ? 'selected' : ''}>${escapeHtml(v.title)}</option>`
      )
      .join('');
  }
  if (chTitleEl) chTitleEl.value = ch.title || '';
  if (chOutlineEl) chOutlineEl.value = ch.outline || '';
  if (nextBeatEl) nextBeatEl.value = ch.nextBeat || '';
  if (chSummaryEl) chSummaryEl.value = ch.summary || '';
  if (editorEl) editorEl.value = ch.content || '';
  if (planContainer) planContainer.classList.toggle('ns-hidden', !runtimeState.showOutline);

  updateWordStatsUI(book, ch);
  updateCommandDockModeUI();
  updateUndoButtonUI();
}

async function renderStudioAll() {
  const book = getCurrentBook();
  const settings = getSettings();
  recomputeBookWordCache(book);

  const wordsSel = document.getElementById('ns-continue-words-select');
  if (wordsSel && [...wordsSel.options].some((o) => Number(o.value) === Number(settings.targetContinueWords))) {
    wordsSel.value = String(settings.targetContinueWords);
  }
  const ctxSel = document.getElementById('ns-context-chars-select');
  if (ctxSel && [...ctxSel.options].some((o) => Number(o.value) === Number(settings.maxContextChars))) {
    ctxSel.value = String(settings.maxContextChars);
  }

  await refreshQuickBookSelect();
  renderChapterList(book);
  renderActiveChapterFields(book);
}

async function switchBookFromShelf(bookId) {
  if (!bookId) return;
  await flushPendingBookSave();
  if (runtimeState.currentBook) await dbSaveBook(runtimeState.currentBook);
  const loaded = await dbGetBook(bookId);
  if (!loaded) {
    notify('error', '未找到该书籍记录');
    return;
  }
  const normalized = normalizeBookStructure(loaded);
  runtimeState.currentBook = normalized;
  runtimeState.activeChapterId = normalized.activeChapterId;
  runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
  runtimeState.forceFullRewriteMode = false;
  runtimeState.undoStack = [];
  runtimeState.redoStack = [];
  runtimeState.wiCandidates = [];
  runtimeState.consistencyFindings = [];
  runtimeState.expandedFindingIds.clear();
  runtimeState.dirtySinceSnapshot = false;
  runtimeState.lastSnapshotWordHash = computeBookDigestSignature(normalized);

  const settings = getSettings();
  settings.activeBookId = normalized.bookId;
  saveSettings();

  closeReviewDrawer();
  await renderStudioAll();
  notify('success', `已切换至《${normalized.bookTitle}》`);
}

/* ---------------- 分卷与章节增删改查、归档及摘要生成 ---------------- */

async function handleVolumeHeaderAction(volumeId, action) {
  const book = getCurrentBook();
  const vIdx = book.volumes.findIndex((v) => v.id === volumeId);
  if (vIdx === -1) return;
  const vol = book.volumes[vIdx];

  if (action === 'archive') {
    await handleGenerateVolumeSummary(volumeId);
    return;
  }
  if (action === 'add_ch') {
    vol.collapsed = false;
    const newCh = createEmptyChapter(book.chapters.length + 1, {}, vol.id);
    book.chapters.push(newCh);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = newCh.id;
    book.activeChapterId = newCh.id;
    saveCurrentBookDebounced();
    await renderStudioAll();
    return;
  }
  if (action === 'rename') {
    const nextTitle = globalThis.prompt('修改分卷标题：', vol.title);
    if (nextTitle && nextTitle.trim()) {
      vol.title = nextTitle.trim();
      saveCurrentBookDebounced();
      await renderStudioAll();
    }
    return;
  }
  if (action === 'delete') {
    if (book.volumes.length <= 1) {
      notify('warning', '至少需要保留一个分卷');
      return;
    }
    const targetFallbackVol = book.volumes[vIdx > 0 ? vIdx - 1 : 1];
    if (!globalThis.confirm(`确定移除分卷「${vol.title}」吗？（卷内章节将自动并入「${targetFallbackVol.title}」）`)) return;
    await createSafetySnapshotNow(`移除分卷「${vol.title}」前快照`);
    for (const ch of book.chapters) {
      if (ch.volumeId === vol.id) ch.volumeId = targetFallbackVol.id;
    }
    book.volumes.splice(vIdx, 1);
    reorderBookChaptersByVolumes(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
  }
}

async function handleGenerateVolumeSummary(volumeId) {
  if (runtimeState.isGenerating) return false;
  const book = getCurrentBook();
  const vol = book.volumes.find((v) => v.id === volumeId);
  if (!vol) return false;

  const volChapters = book.chapters.filter((c) => c.volumeId === vol.id);
  const hasAnyContent = volChapters.some(
    (c) => c.summary?.trim() || c.outline?.trim() || getChapterWordsFast(c) >= 30
  );
  if (!hasAnyContent) {
    notify('warning', `「${vol.title}」下尚无有效章节内容或摘要可供归档`);
    return false;
  }

  const missingChs = volChapters.filter((c) => !c.summary?.trim() && getChapterWordsFast(c) >= 80);
  if (missingChs.length > 0 && missingChs.length <= 8) {
    const autoFillFirst = globalThis.confirm(
      `「${vol.title}」中有 ${missingChs.length} 章尚未提炼单章摘要。点击「确定」先自动补齐这几章摘要再合成本卷归档；点击「取消」直接合成。`
    );
    if (autoFillFirst) {
      runtimeState.isBatchSummarizing = true;
      runtimeState.cancelBatchRequested = false;
      try {
        for (let i = 0; i < missingChs.length; i++) {
          if (runtimeState.cancelBatchRequested) break;
          setGeneratingUI(true, `正在补齐卷内单章摘要 (${i + 1}/${missingChs.length})：${missingChs[i].title}...`);
          await handleGenerateChapterSummary(missingChs[i].id, true);
        }
      } finally {
        runtimeState.isBatchSummarizing = false;
      }
    }
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'volume_summary');
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在浓缩合成「${vol.title}」的分卷宏观归档记忆...`);
  try {
    const req = buildVolumeSummaryRequest(book, vol);
    const volSummary = await callTavernLLM(req, 'volume_summary');
    if (!volSummary) {
      notify('warning', '模型返回的分卷归档摘要为空');
      return false;
    }
    await createSafetySnapshotNow(`更新「${vol.title}」卷归档前快照`);
    vol.volumeSummary = volSummary;
    vol.archivedInPrompt = true;
    saveCurrentBookDebounced();
    await renderStudioAll();
    notify('success', `已生成「${vol.title}」宏观归档记忆（${countWords(volSummary)} 字）`);
    return true;
  } catch (err) {
    notify('error', `合成分卷归档失败：${err.message}`);
    return false;
  } finally {
    setGeneratingUI(false, '');
  }
}

function switchActiveChapter(chapterId) {
  const book = getCurrentBook();
  const targetCh = book.chapters.find((c) => c.id === chapterId);
  if (!targetCh) return;
  runtimeState.activeChapterId = chapterId;
  book.activeChapterId = chapterId;
  runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
  runtimeState.forceFullRewriteMode = false;
  closeReviewDrawer();
  saveCurrentBookDebounced();

  // 目标分卷若处于折叠态则展开重绘，否则仅原地切换 .ns-active，保留目录滚动位置且零重建
  const targetVol = book.volumes.find((v) => v.id === targetCh.volumeId);
  const listEl = document.getElementById('ns-chapter-list');
  if (targetVol?.collapsed || !listEl || !listEl.children.length) {
    if (targetVol) targetVol.collapsed = false;
    renderChapterList(book);
  } else {
    listEl.querySelectorAll('.ns-chapter-item.ns-active').forEach((el) => el.classList.remove('ns-active'));
    const nextEl = [...listEl.querySelectorAll('.ns-chapter-item')].find(
      (el) => el.dataset.chapterId === chapterId
    );
    if (nextEl) {
      nextEl.classList.add('ns-active');
      nextEl.scrollIntoView?.({ block: 'nearest' });
    } else {
      renderChapterList(book);
    }
  }
  renderActiveChapterFields(book);
}

async function handleChapterItemAction(chapterId, action) {
  const book = getCurrentBook();
  const idx = book.chapters.findIndex((c) => c.id === chapterId);
  if (idx === -1) return;

  const ch = book.chapters[idx];
  if (action === 'up' && idx > 0) {
    const prevCh = book.chapters[idx - 1];
    if (prevCh.volumeId !== ch.volumeId) ch.volumeId = prevCh.volumeId;
    else [book.chapters[idx - 1], book.chapters[idx]] = [book.chapters[idx], book.chapters[idx - 1]];
    reorderBookChaptersByVolumes(book);
  } else if (action === 'down' && idx < book.chapters.length - 1) {
    const nextCh = book.chapters[idx + 1];
    if (nextCh.volumeId !== ch.volumeId) ch.volumeId = nextCh.volumeId;
    else [book.chapters[idx + 1], book.chapters[idx]] = [book.chapters[idx], book.chapters[idx + 1]];
    reorderBookChaptersByVolumes(book);
  } else if (action === 'delete') {
    if (ch.content?.trim() && !globalThis.confirm(`确定删除「${ch.title}」吗？（删除前会自动存入本地去重快照）`)) return;
    await createSafetySnapshotNow(`删除章节「${ch.title}」前自动快照`);
    book.chapters.splice(idx, 1);
    if (!book.chapters.length) book.chapters.push(createEmptyChapter(1, {}, book.volumes[0].id));
    if (runtimeState.activeChapterId === chapterId) {
      runtimeState.activeChapterId = book.chapters[Math.max(0, idx - 1)].id;
      book.activeChapterId = runtimeState.activeChapterId;
    }
    recomputeBookWordCache(book);
  }
  saveCurrentBookDebounced();
  await renderStudioAll();
}

function setGeneratingUI(busy, statusMsg = '') {
  runtimeState.isGenerating = busy;
  const ids = [
    'ns-continue-btn',
    'ns-rewrite-btn',
    'ns-review-retry-btn',
    'ns-settle-chapter-btn',
    'ns-gen-summary-btn',
    'ns-archive-cur-vol-btn',
    'ns-quick-extract-wi-btn',
    'ns-quick-audit-threads-btn',
    'ns-thread-run-audit-btn',
    'ns-voice-run-extract-btn',
    'ns-wi-run-extract-btn',
    'ns-wi-sync-confirm-btn',
    'ns-batch-prior-summary-btn',
    'ns-modal-batch-all-btn',
    'ns-router-test-prose-btn',
    'ns-router-test-util-btn',
    'ns-cons-local-scan-btn',
    'ns-cons-ai-audit-btn',
    'ns-cons-apply-batch-btn',
  ];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  }
  document.getElementById('ns-stop-batch-btn')?.classList.toggle('ns-hidden', !runtimeState.isBatchSummarizing);
  if (!busy) {
    document.getElementById('ns-abort-req-btn')?.classList.add('ns-hidden');
  }
  setStatusText(statusMsg);
  updateUndoButtonUI();
}

let lastBatchSummaryError = '';

async function handleGenerateChapterSummary(targetChapterId = null, silent = false) {
  if (runtimeState.isGenerating && !runtimeState.isBatchSummarizing) return false;
  const book = getCurrentBook();
  const chapter = targetChapterId ? book.chapters.find((c) => c.id === targetChapterId) : getActiveChapter(book);
  if (!chapter) return false;

  if (getChapterWordsFast(chapter) < 30) {
    if (!silent) notify('warning', `「${chapter.title}」正文字数不足 30 字，请先撰写或导入正文`);
    return false;
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'summary');
  if (!runtimeState.isBatchSummarizing) {
    setGeneratingUI(true, `[${routeInfo.badgeText}] 正在提炼「${chapter.title}」的记忆摘要...`);
  }

  try {
    const req = buildChapterSummaryRequest(book, chapter);
    const summaryText = await callTavernLLM(req, 'summary');
    if (!summaryText) {
      lastBatchSummaryError = '模型返回摘要为空';
      if (!silent) notify('warning', '模型返回的摘要为空');
      return false;
    }

    pushUndoSnapshot(chapter);
    chapter.summary = summaryText;
    chapter.updatedAt = Date.now();
    saveCurrentBookDebounced();

    if (chapter.id === getActiveChapter(book).id) {
      const sumInput = document.getElementById('ns-chapter-summary');
      if (sumInput) sumInput.value = summaryText;
    }
    patchActiveChapterListMeta(book, chapter);
    updateWordStatsUI(book);

    if (!silent) notify('success', `已生成「${chapter.title}」记忆摘要（${countWords(summaryText)} 字）`);
    return true;
  } catch (err) {
    lastBatchSummaryError = err?.message || '提炼章节摘要失败';
    if (!silent) notify('error', lastBatchSummaryError);
    return false;
  } finally {
    if (!runtimeState.isBatchSummarizing) setGeneratingUI(false, '');
  }
}

async function handleBatchGenerateSummaries(scope = 'prior') {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const activeCh = getActiveChapter(book);
  const activeIdx = book.chapters.findIndex((c) => c.id === activeCh.id);

  const candidateRange = scope === 'prior' ? book.chapters.slice(0, activeIdx) : book.chapters;
  const targets = candidateRange.filter((c) => !c.summary?.trim() && getChapterWordsFast(c) >= 50);

  if (!targets.length) {
    notify('info', scope === 'prior' ? '前序有效章节均已有记忆摘要' : '全书有效章节均已有记忆摘要');
    return;
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'summary');
  if (
    targets.length > 3 &&
    !globalThis.confirm(
      `将使用 [${routeInfo.badgeText}] 依次为 ${targets.length} 个缺失摘要的章节提炼记忆（可随时点击顶栏「停止批量」中断），是否开始？`
    )
  ) {
    return;
  }

  runtimeState.isBatchSummarizing = true;
  runtimeState.cancelBatchRequested = false;
  lastBatchSummaryError = '';
  setGeneratingUI(true, `[${routeInfo.badgeText}] 准备批量提炼 ${targets.length} 章记忆摘要...`);

  let doneCount = 0;
  let failCount = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (runtimeState.cancelBatchRequested) {
        notify('info', `已停止批量提炼（完成 ${doneCount}/${targets.length} 章${failCount > 0 ? `，失败 ${failCount} 章` : ''}）`);
        break;
      }
      const ch = targets[i];
      setGeneratingUI(true, `[${routeInfo.badgeText}] 批量提炼 (${i + 1}/${targets.length})：${ch.title}...`);
      const ok = await handleGenerateChapterSummary(ch.id, true);
      if (ok) doneCount++;
      else failCount++;
      if (
        !document.getElementById('ns-center-modal')?.classList.contains('ns-hidden') &&
        runtimeState.activeCenterTab === 'memory'
      ) {
        renderMemoryTimelineModal();
      }
    }
    if (!runtimeState.cancelBatchRequested) {
      if (doneCount === 0 && failCount > 0) {
        notify('error', `批量提炼失败（共 ${failCount} 章未生成）：${lastBatchSummaryError || '请检查模型连接'}`);
      } else if (failCount > 0) {
        notify('warning', `批量提炼部分完成：成功 ${doneCount} 章，失败 ${failCount} 章（${lastBatchSummaryError || '部分请求异常'}）`);
      } else {
        notify('success', `批量提炼完成，共新增 ${doneCount} 章记忆摘要`);
      }
    }
  } finally {
    runtimeState.isBatchSummarizing = false;
    runtimeState.cancelBatchRequested = false;
    setGeneratingUI(false, '');
    await renderStudioAll();
  }
}

/* ---------------- requestAnimationFrame 合并渲染流式多候选审阅抽屉 (v2.1.0) ---------------- */

let streamRafId = null;
let streamPendingScroll = false;

function scheduleStreamReviewRender(autoScroll = false) {
  if (autoScroll) streamPendingScroll = true;
  if (streamRafId !== null) return;
  const schedule =
    typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame
      : (cb) => setTimeout(cb, 16);
  streamRafId = schedule(() => {
    streamRafId = null;
    renderReviewDrawerUI();
    if (streamPendingScroll) {
      streamPendingScroll = false;
      const ta = document.getElementById('ns-review-new-text');
      if (ta) ta.scrollTop = ta.scrollHeight;
    }
  });
}

function cancelPendingStreamRender() {
  if (streamRafId !== null) {
    if (typeof globalThis.cancelAnimationFrame === 'function') {
      globalThis.cancelAnimationFrame(streamRafId);
    } else {
      clearTimeout(streamRafId);
    }
    streamRafId = null;
  }
  streamPendingScroll = false;
}

function syncCurrentReviewTextareaToCandidate() {
  const rev = runtimeState.review;
  if (!rev.active || rev.isStreaming) return;
  const curCand = rev.candidates[rev.activeCandidateIdx];
  const newTextEl = document.getElementById('ns-review-new-text');
  if (curCand && newTextEl) {
    curCand.text = newTextEl.value;
    rev.generatedText = curCand.text;
  }
}

function renderReviewDrawerUI() {
  const rev = runtimeState.review;
  const drawer = document.getElementById('ns-review-drawer');
  const titleEl = document.getElementById('ns-review-title');
  const candBar = document.getElementById('ns-review-cand-bar');
  const prevBtn = document.getElementById('ns-review-prev-cand-btn');
  const nextBtn = document.getElementById('ns-review-next-cand-btn');
  const indEl = document.getElementById('ns-review-cand-indicator');
  const cmpBtn = document.getElementById('ns-review-compare-cand-btn');
  const delBtn = document.getElementById('ns-review-del-cand-btn');
  const colsEl = document.getElementById('ns-review-columns');
  const origCol = document.getElementById('ns-review-orig-col');
  const origLabel = document.getElementById('ns-review-orig-label');
  const origTextEl = document.getElementById('ns-review-orig-text');
  const newLabel = document.getElementById('ns-review-new-label');
  const newTextEl = document.getElementById('ns-review-new-text');
  const acceptBtn = document.getElementById('ns-review-accept-btn');
  const settleAcceptBtn = document.getElementById('ns-review-accept-full-settle-btn');
  if (!drawer || !newTextEl || !titleEl) return;

  if (!rev.active) {
    drawer.classList.add('ns-hidden');
    return;
  }

  const totalCands = rev.candidates.length;
  const idx = Math.max(0, Math.min(rev.activeCandidateIdx, Math.max(0, totalCands - 1)));
  rev.activeCandidateIdx = idx;
  const activeCand = rev.candidates[idx] || { text: '', regexHits: 0, glossaryFixes: 0, routeLabel: '' };
  rev.generatedText = activeCand.text;

  if (candBar) {
    candBar.classList.toggle('ns-hidden', totalCands <= 1 && rev.isStreaming);
    if (indEl) indEl.textContent = `版本 ${idx + 1} / ${Math.max(1, totalCands)}`;
    if (prevBtn) prevBtn.disabled = rev.isStreaming || idx <= 0;
    if (nextBtn) nextBtn.disabled = rev.isStreaming || idx >= totalCands - 1;
    if (delBtn) delBtn.disabled = rev.isStreaming || totalCands <= 1;
    if (cmpBtn) {
      cmpBtn.classList.toggle('ns-hidden', totalCands <= 1);
      cmpBtn.textContent = rev.comparePrevCandidate ? '关闭版本对照' : '对照他版';
      cmpBtn.style.color = rev.comparePrevCandidate ? 'var(--ns-gold)' : '';
    }
  }

  if (acceptBtn) {
    acceptBtn.disabled = rev.isStreaming || !activeCand.text?.trim();
    acceptBtn.textContent = rev.mode === 'continue' ? '采纳追加正文' : '替换原选段';
  }
  if (settleAcceptBtn) {
    settleAcceptBtn.disabled = rev.isStreaming || !activeCand.text?.trim();
  }

  const rxParts = [];
  if (activeCand.regexHits > 0) rxParts.push(`命中 ${activeCand.regexHits} 条正则清洗`);
  if (activeCand.glossaryFixes > 0) rxParts.push(`词表自动纠偏 ${activeCand.glossaryFixes} 处`);
  const cleanSuffix = rxParts.length > 0 ? ` · 已${rxParts.join('、')}` : '';

  if (rev.isStreaming) {
    if (activeCand.thinkingActive && !activeCand.text) {
      titleEl.textContent = `模型正在构思推演（已思考 ${activeCand.thinkingChars || 0} 字，思考结束后实时流出正文）...`;
    } else {
      titleEl.textContent = `实时流式生成中（当前已输出 ${countWords(activeCand.text)} 字）...`;
    }
  } else if (rev.mode === 'continue') {
    titleEl.textContent = `定向续写草稿预览（共 ${countWords(activeCand.text)} 字${cleanSuffix}）`;
  } else {
    titleEl.textContent = `改写对照预览（原文 ${countWords(rev.originalText)} 字 → 新稿 ${countWords(
      activeCand.text
    )} 字${cleanSuffix}）`;
  }

  const hasOtherCand = totalCands >= 2;
  const compareIdx = idx > 0 ? idx - 1 : 1;
  const diffToggleBtn = document.getElementById('ns-review-diff-toggle-btn');
  const diffViewEl = document.getElementById('ns-review-diff-view');
  const diffStatsEl = document.getElementById('ns-review-diff-stats');

  let baseCompareText = '';
  let showLeftCol = false;
  if (rev.comparePrevCandidate && hasOtherCand && rev.candidates[compareIdx]) {
    showLeftCol = true;
    baseCompareText = rev.candidates[compareIdx].text || '';
    if (origLabel) origLabel.textContent = `候选版本 #${compareIdx + 1} 对照（可从中复制佳句合并至右侧）`;
  } else if (rev.mode === 'rewrite') {
    showLeftCol = true;
    baseCompareText = rev.originalText || '';
    if (origLabel) origLabel.textContent = '原选段对照';
  }

  const canShowDiff = showLeftCol && !rev.isStreaming && Boolean(baseCompareText || activeCand.text);
  if (!canShowDiff && rev.showInlineDiff && !rev.isStreaming) {
    rev.showInlineDiff = false;
  }

  if (diffToggleBtn) {
    diffToggleBtn.classList.toggle('ns-hidden', !canShowDiff);
    diffToggleBtn.textContent = rev.showInlineDiff ? '切换纯文本原稿' : '高亮对照 Diff';
    diffToggleBtn.style.color = rev.showInlineDiff ? 'var(--ns-gold)' : '';
  }

  if (showLeftCol) {
    colsEl.classList.remove('ns-single-col');
    origCol.style.display = 'flex';
    if (rev.showInlineDiff && canShowDiff && diffViewEl) {
      const diff = computeInlineProseDiff(baseCompareText, activeCand.text || '');
      diffViewEl.innerHTML = diff.tokens
        .map((t) => {
          const safe = escapeHtml(t.text);
          if (t.type === 'del') return `<del class="ns-diff-del">${safe}</del>`;
          if (t.type === 'ins') return `<ins class="ns-diff-ins">${safe}</ins>`;
          return safe;
        })
        .join('');
      if (origTextEl) origTextEl.classList.add('ns-hidden');
      diffViewEl.classList.remove('ns-hidden');
      if (diffStatsEl) {
        diffStatsEl.textContent = `删 ${diff.deletedChars} 字 / 增 ${diff.insertedChars} 字`;
        diffStatsEl.classList.remove('ns-hidden');
      }
    } else {
      if (origTextEl) {
        origTextEl.value = baseCompareText;
        origTextEl.classList.remove('ns-hidden');
      }
      diffViewEl?.classList.add('ns-hidden');
      diffStatsEl?.classList.add('ns-hidden');
    }
  } else {
    colsEl.classList.add('ns-single-col');
    origCol.style.display = 'none';
    diffViewEl?.classList.add('ns-hidden');
    diffStatsEl?.classList.add('ns-hidden');
  }

  if (newLabel) {
    newLabel.textContent =
      totalCands > 1
        ? `当前候选版本 #${idx + 1}（采纳前可直接微调，切换版本不会丢失修改）`
        : '新生成正文（采纳前可直接修改微调）';
  }

  newTextEl.readOnly = Boolean(rev.isStreaming);
  newTextEl.value = activeCand.text || '';
  if (rev.isStreaming && activeCand.thinkingActive && !activeCand.text) {
    newTextEl.placeholder = `正在后台推演思维链（已生成 ${activeCand.thinkingChars || 0} 字构思）……`;
  } else {
    newTextEl.placeholder = '正在等待模型响应首字……';
  }

  drawer.classList.remove('ns-hidden');
}

function beginReviewCandidateSession({
  mode,
  chapterId,
  rangeStart,
  rangeEnd,
  originalText,
  lastInstruction,
  routeLabel = '',
  appendCandidate = false,
}) {
  cancelPendingStreamRender();
  const rev = runtimeState.review;
  const sameContext =
    appendCandidate &&
    rev.active &&
    rev.mode === mode &&
    rev.chapterId === chapterId &&
    rev.rangeStart === rangeStart &&
    rev.rangeEnd === rangeEnd;

  if (sameContext) {
    syncCurrentReviewTextareaToCandidate();
  } else {
    rev.candidates = [];
    rev.comparePrevCandidate = false;
  }

  rev.active = true;
  rev.isStreaming = true;
  rev.mode = mode;
  rev.chapterId = chapterId;
  rev.rangeStart = rangeStart;
  rev.rangeEnd = rangeEnd;
  rev.originalText = originalText;
  rev.lastInstruction = lastInstruction;

  const newCand = {
    text: '',
    thinkingActive: false,
    thinkingChars: 0,
    regexHits: 0,
    glossaryFixes: 0,
    routeLabel,
    createdAt: Date.now(),
  };
  rev.candidates.push(newCand);
  rev.activeCandidateIdx = rev.candidates.length - 1;

  renderReviewDrawerUI();
  return newCand;
}

function closeReviewDrawer() {
  cancelPendingStreamRender();
  runtimeState.review.active = false;
  runtimeState.review.isStreaming = false;
  runtimeState.review.candidates = [];
  runtimeState.review.activeCandidateIdx = 0;
  runtimeState.review.comparePrevCandidate = false;
  runtimeState.review.showInlineDiff = false;
  document.getElementById('ns-review-drawer')?.classList.add('ns-hidden');
}

async function handleRunContinuation(appendCandidate = false) {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const settings = getSettings();
  const targetWords = Number(document.getElementById('ns-continue-words-select')?.value ?? settings.targetContinueWords);
  const maxContextChars = Number(document.getElementById('ns-context-chars-select')?.value ?? settings.maxContextChars);

  const ctx = getSTContext();
  const routeInfo = describeTaskRoute(ctx, settings, 'continue');
  const presetStatus = describePresetBridgeStatus(ctx, settings);

  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在组装上下文并请求续写正文...`);
  let candSlot = null;

  try {
    const req = await buildContinuationRequest(book, chapter, targetWords, maxContextChars);
    const recalledCount = req.inspectorMeta?.recalledChapters?.length || 0;
    const wiCount = req.inspectorMeta?.wiReport?.includedCount || 0;
    const glsInfo = collectGlossaryPromptBlock(book, '', settings.injectGlossary);
    const thrInfo = collectPlotThreadsPromptBlock(book, chapter.id, settings.injectPlotThreads);

    const tags = [];
    if (recalledCount > 0) tags.push(`跨卷唤醒${recalledCount}章`);
    if (wiCount > 0) tags.push(`世界书${wiCount}条`);
    if (thrInfo.activeCount) tags.push(`${thrInfo.activeCount}伏笔`);
    if (glsInfo.activeCount) tags.push(`词表${glsInfo.activeCount}条`);
    if (presetStatus.promptCount > 0) tags.push(`预设${presetStatus.promptCount}条`);
    if (presetStatus.regexCount > 0) tags.push(`正则${presetStatus.regexCount}条`);

    setGeneratingUI(true, `[${routeInfo.badgeText}] 正在续写正文${tags.length ? `（已挂载 ${tags.join(' / ')}）` : ''}...`);

    candSlot = beginReviewCandidateSession({
      mode: 'continue',
      chapterId: chapter.id,
      rangeStart: chapter.content.length,
      rangeEnd: chapter.content.length,
      originalText: '',
      lastInstruction: '',
      routeLabel: routeInfo.badgeText,
      appendCandidate: Boolean(appendCandidate),
    });

    const output = await callTavernLLM(req, 'continue', (streamState) => {
      if (!candSlot) return;
      candSlot.thinkingActive = Boolean(streamState.reasoningActive);
      candSlot.thinkingChars = streamState.thinkingChars || 0;
      if (streamState.previewText) {
        candSlot.text = streamState.previewText;
      }
      scheduleStreamReviewRender(Boolean(streamState.previewText));
    });

    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    if (!output) {
      if (runtimeState.review.candidates.length <= 1) closeReviewDrawer();
      else {
        runtimeState.review.candidates.pop();
        runtimeState.review.activeCandidateIdx = Math.max(0, runtimeState.review.candidates.length - 1);
        renderReviewDrawerUI();
      }
      notify('warning', '模型返回内容为空，请检查当前连接或配置档');
      return;
    }

    candSlot.text = output;
    candSlot.thinkingActive = false;
    candSlot.regexHits = getLastProseRegexReport()?.hitCount || 0;
    candSlot.glossaryFixes = getLastProseGlossaryReport()?.fixedHits || 0;
    renderReviewDrawerUI();
  } catch (err) {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    if (candSlot && countWords(candSlot.text) >= 10) {
      candSlot.thinkingActive = false;
      renderReviewDrawerUI();
      notify('info', `${err.message || '请求已中断'}（已保留流式输出的 ${countWords(candSlot.text)} 字草稿供审阅或删改）`);
    } else {
      if (candSlot && runtimeState.review.candidates.includes(candSlot)) {
        runtimeState.review.candidates.pop();
      }
      if (runtimeState.review.candidates.length === 0) {
        closeReviewDrawer();
      } else {
        runtimeState.review.activeCandidateIdx = runtimeState.review.candidates.length - 1;
        renderReviewDrawerUI();
      }
      notify('error', err.message || '续写请求失败');
    }
  } finally {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    setGeneratingUI(false, '');
  }
}

async function handleRunRewrite(overrideInstruction = null, appendCandidate = false) {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const fullText = chapter.content || '';
  if (!fullText.trim()) {
    notify('warning', '当前章节尚无正文可供改写');
    return;
  }

  let rangeStart = 0;
  let rangeEnd = fullText.length;
  if (appendCandidate && runtimeState.review.active && runtimeState.review.mode === 'rewrite') {
    rangeStart = runtimeState.review.rangeStart;
    rangeEnd = runtimeState.review.rangeEnd;
  } else {
    const hasSel =
      runtimeState.selection.chapterId === chapter.id &&
      runtimeState.selection.end > runtimeState.selection.start &&
      runtimeState.selection.text.trim().length > 0;
    rangeStart = hasSel ? runtimeState.selection.start : 0;
    rangeEnd = hasSel ? runtimeState.selection.end : fullText.length;
  }

  const isPartial = rangeStart > 0 || rangeEnd < fullText.length;
  const instruction = (overrideInstruction ?? document.getElementById('ns-rewrite-instruction')?.value ?? '').trim();

  const ctx = getSTContext();
  const settings = getSettings();
  const routeInfo = describeTaskRoute(ctx, settings, 'rewrite');
  const presetStatus = describePresetBridgeStatus(ctx, settings);
  const hints = [];
  if (presetStatus.promptCount > 0) hints.push(`预设${presetStatus.promptCount}条`);
  if (presetStatus.regexCount > 0) hints.push(`正则${presetStatus.regexCount}条`);
  const presetHint = hints.length ? `（含 ${hints.join('/')}）` : '';

  setGeneratingUI(
    true,
    isPartial
      ? `[${routeInfo.badgeText}] 正在流式改写选中段落${presetHint}...`
      : `[${routeInfo.badgeText}] 正在流式改写整章正文${presetHint}...`
  );

  let candSlot = null;
  try {
    const req = await buildRewriteRequest(book, chapter, rangeStart, rangeEnd, instruction);
    candSlot = beginReviewCandidateSession({
      mode: 'rewrite',
      chapterId: chapter.id,
      rangeStart,
      rangeEnd,
      originalText: fullText.slice(rangeStart, rangeEnd),
      lastInstruction: instruction,
      routeLabel: routeInfo.badgeText,
      appendCandidate: Boolean(appendCandidate),
    });

    const output = await callTavernLLM(req, 'rewrite', (streamState) => {
      if (!candSlot) return;
      candSlot.thinkingActive = Boolean(streamState.reasoningActive);
      candSlot.thinkingChars = streamState.thinkingChars || 0;
      if (streamState.previewText) {
        candSlot.text = streamState.previewText;
      }
      scheduleStreamReviewRender(Boolean(streamState.previewText));
    });

    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    if (!output) {
      if (runtimeState.review.candidates.length <= 1) closeReviewDrawer();
      else {
        runtimeState.review.candidates.pop();
        runtimeState.review.activeCandidateIdx = Math.max(0, runtimeState.review.candidates.length - 1);
        renderReviewDrawerUI();
      }
      notify('warning', '模型返回内容为空');
      return;
    }

    candSlot.text = output;
    candSlot.thinkingActive = false;
    candSlot.regexHits = getLastProseRegexReport()?.hitCount || 0;
    candSlot.glossaryFixes = getLastProseGlossaryReport()?.fixedHits || 0;
    renderReviewDrawerUI();
  } catch (err) {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    if (candSlot && countWords(candSlot.text) >= 10) {
      candSlot.thinkingActive = false;
      renderReviewDrawerUI();
      notify('info', `${err.message || '请求已中断'}（已保留流式输出的 ${countWords(candSlot.text)} 字改写草稿）`);
    } else {
      if (candSlot && runtimeState.review.candidates.includes(candSlot)) {
        runtimeState.review.candidates.pop();
      }
      if (runtimeState.review.candidates.length === 0) {
        closeReviewDrawer();
      } else {
        runtimeState.review.activeCandidateIdx = runtimeState.review.candidates.length - 1;
        renderReviewDrawerUI();
      }
      notify('error', err.message || '改写请求失败');
    }
  } finally {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    setGeneratingUI(false, '');
  }
}

async function handleAcceptReview(autoSettleAfter = false) {
  if (!runtimeState.review.active || runtimeState.review.isStreaming) return;
  syncCurrentReviewTextareaToCandidate();

  const book = getCurrentBook();
  const chapter = book.chapters.find((c) => c.id === runtimeState.review.chapterId);
  if (!chapter) return;

  const editedNewText = (document.getElementById('ns-review-new-text')?.value ?? '').trim();
  if (!editedNewText) {
    notify('warning', '采纳的正文不能为空');
    return;
  }

  pushUndoSnapshot(chapter);
  const wasContinue = runtimeState.review.mode === 'continue';
  if (wasContinue) {
    const base = chapter.content.trimEnd();
    chapter.content = base ? `${base}\n\n${editedNewText}` : editedNewText;
    chapter.nextBeat = '';
  } else {
    const { rangeStart, rangeEnd } = runtimeState.review;
    chapter.content = `${chapter.content.slice(0, rangeStart)}${editedNewText}${chapter.content.slice(rangeEnd)}`;
    runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
    runtimeState.forceFullRewriteMode = false;
  }

  chapter.updatedAt = Date.now();
  recomputeBookWordCache(book);
  closeReviewDrawer();
  saveCurrentBookDebounced();
  await renderStudioAll();
  if (runtimeState.showBookSearch) renderBookSearchResults();

  const editor = document.getElementById('ns-editor-textarea');
  if (editor && wasContinue) editor.scrollTop = editor.scrollHeight;

  if (autoSettleAfter) {
    await handleOneClickChapterSettle(chapter.id);
  } else {
    notify('success', '已写入正文（可点击顶栏撤销回退）');
  }
}

function applyHistorySnapshot(snap, toastMsg) {
  if (!snap) return;
  const book = getCurrentBook();
  const chapter = book.chapters.find((c) => c.id === snap.chapterId);
  if (chapter) {
    chapter.title = snap.title;
    chapter.content = snap.content;
    chapter.outline = snap.outline;
    chapter.nextBeat = snap.nextBeat;
    chapter.summary = snap.summary ?? '';
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = chapter.id;
    book.activeChapterId = chapter.id;
    saveCurrentBookDebounced();
    renderStudioAll();
    notify('info', toastMsg);
  }
  updateUndoButtonUI();
}

function handleUndo() {
  const book = getCurrentBook();
  const peek = runtimeState.undoStack[runtimeState.undoStack.length - 1];
  const curChapter = peek ? book.chapters.find((c) => c.id === peek.chapterId) : getActiveChapter(book);
  const snap = popUndoSnapshot(curChapter);
  applyHistorySnapshot(snap, '已撤销至上一次修改前的状态');
}

function handleRedo() {
  const book = getCurrentBook();
  const peek = runtimeState.redoStack[runtimeState.redoStack.length - 1];
  const curChapter = peek ? book.chapters.find((c) => c.id === peek.chapterId) : getActiveChapter(book);
  const snap = popRedoSnapshot(curChapter);
  applyHistorySnapshot(snap, '已重做恢复刚才撤销的修改');
}

/* ---------------- 工作区事件绑定（含 O(1) 打字热路径） ---------------- */

function toggleZenMode(force) {
  const overlay = document.getElementById('ns-studio-overlay');
  const zenBtn = document.getElementById('ns-zen-btn');
  if (!overlay) return;
  runtimeState.zenMode = typeof force === 'boolean' ? force : !runtimeState.zenMode;
  overlay.classList.toggle('ns-zen-mode', runtimeState.zenMode);
  if (zenBtn) {
    zenBtn.classList.toggle('ns-active', runtimeState.zenMode);
    zenBtn.textContent = runtimeState.zenMode ? '退出专注' : '专注';
  }
  updateTopNavStatusIndicators();
}

function bindStudioEvents() {
  document.addEventListener('keydown', async (e) => {
    if (!runtimeState.isOpen) return;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      toggleBookSearchDrawer(true);
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      await createSafetySnapshotNow('手动快捷键快照 (Ctrl+S)');
      notify('success', '已保存最新进度并生成本地去重快照');
      return;
    }
    const activeTag = String(document.activeElement?.tagName || '').toUpperCase();
    const inEditable = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || Boolean(document.activeElement?.isContentEditable);
    if (!inEditable && (e.ctrlKey || e.metaKey) && !runtimeState.isGenerating) {
      const lowKey = e.key.toLowerCase();
      if (lowKey === 'z' && !e.shiftKey && runtimeState.undoStack.length > 0) {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (((lowKey === 'z' && e.shiftKey) || lowKey === 'y') && runtimeState.redoStack.length > 0) {
        e.preventDefault();
        handleRedo();
        return;
      }
    }
    if (e.key === 'Escape') {
      const dockPopover = document.getElementById('ns-dock-mount-popover');
      if (dockPopover?.hasAttribute('open')) {
        dockPopover.removeAttribute('open');
        return;
      }
      const centerModal = document.getElementById('ns-center-modal');
      if (centerModal && !centerModal.classList.contains('ns-hidden')) {
        e.preventDefault();
        closeCenterModal();
        return;
      }
      if (runtimeState.zenMode) {
        e.preventDefault();
        toggleZenMode(false);
      }
    }
  });

  // 点击底部悬浮菜单外部时自动收起 <details>
  document.addEventListener('click', (e) => {
    const dockPopover = document.getElementById('ns-dock-mount-popover');
    if (dockPopover?.hasAttribute('open') && !dockPopover.contains(e.target)) {
      dockPopover.removeAttribute('open');
    }
  });

  document.getElementById('ns-abort-req-btn')?.addEventListener('click', () => {
    if (abortActiveRoutedRequest()) {
      runtimeState.cancelBatchRequested = true;
      notify('info', '已中止当前模型请求');
    }
  });
  document.getElementById('ns-stop-batch-btn')?.addEventListener('click', () => {
    runtimeState.cancelBatchRequested = true;
    abortActiveRoutedRequest();
  });
  document.getElementById('ns-close-studio-btn')?.addEventListener('click', () => toggleStudio(false));
  document.getElementById('ns-toggle-sidebar-btn')?.addEventListener('click', () => {
    if (runtimeState.zenMode) toggleZenMode(false);
    runtimeState.sidebarCollapsed = !runtimeState.sidebarCollapsed;
    document.getElementById('ns-sidebar')?.classList.toggle('ns-collapsed', runtimeState.sidebarCollapsed);
  });
  document.getElementById('ns-zen-btn')?.addEventListener('click', () => toggleZenMode());
  document.getElementById('ns-toggle-mode-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    const overlay = document.getElementById('ns-studio-overlay');
    settings.studioMode = settings.studioMode === 'fullscreen' ? 'sidebar' : 'fullscreen';
    overlay.classList.toggle('ns-mode-fullscreen', settings.studioMode === 'fullscreen');
    overlay.classList.toggle('ns-mode-sidebar', settings.studioMode === 'sidebar');
    saveSettings();
  });
  document.getElementById('ns-undo-btn')?.addEventListener('click', handleUndo);
  document.getElementById('ns-redo-btn')?.addEventListener('click', handleRedo);

  // 左侧目录区单监听事件委托（避免每次渲染绑定数百个重复监听器）
  document.getElementById('ns-chapter-list')?.addEventListener('click', (e) => {
    const book = getCurrentBook();
    const volActBtn = e.target.closest('[data-vol-action]');
    if (volActBtn) {
      e.stopPropagation();
      const volId = volActBtn.closest('.ns-volume-header')?.dataset?.volId;
      if (volId) handleVolumeHeaderAction(volId, volActBtn.dataset.volAction);
      return;
    }
    const volHeader = e.target.closest('.ns-volume-header');
    if (volHeader) {
      const vol = book.volumes.find((v) => v.id === volHeader.dataset.volId);
      if (vol) {
        vol.collapsed = !vol.collapsed;
        saveCurrentBookDebounced();
        renderChapterList(book);
      }
      return;
    }
    const chActBtn = e.target.closest('[data-action]');
    if (chActBtn) {
      e.stopPropagation();
      const chId = chActBtn.closest('.ns-chapter-item')?.dataset?.chapterId;
      if (chId) handleChapterItemAction(chId, chActBtn.dataset.action);
      return;
    }
    const chItem = e.target.closest('.ns-chapter-item');
    if (chItem?.dataset?.chapterId) {
      switchActiveChapter(chItem.dataset.chapterId);
    }
  });

  // 页面切后台、关闭或刷新前立刻刷盘防丢稿；流式生成进行中提醒确认
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushPendingBookSave();
    }
  });
  window.addEventListener('pagehide', () => {
    flushPendingBookSave();
  });
  window.addEventListener('beforeunload', (e) => {
    flushPendingBookSave();
    if (runtimeState.isGenerating) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.getElementById('ns-quick-snapshot-btn')?.addEventListener('click', async () => {
    await createSafetySnapshotNow('工作台手动快照');
    notify('success', '已创建本地安全快照');
  });

  // 精简后的顶栏与各处工程中心唤起入口
  document.getElementById('ns-context-pill-btn')?.addEventListener('click', () => openCenterModal('inspector'));
  document.getElementById('ns-open-center-btn')?.addEventListener('click', () =>
    openCenterModal(runtimeState.activeCenterTab || 'shelf')
  );
  document.getElementById('ns-open-shelf-btn')?.addEventListener('click', () => openCenterModal('shelf'));
  document.getElementById('ns-inline-open-threads-btn')?.addEventListener('click', () => openCenterModal('threads'));
  document.getElementById('ns-sidebar-voice-btn')?.addEventListener('click', () => openCenterModal('voice'));
  document.getElementById('ns-dock-open-inspector-btn')?.addEventListener('click', () => openCenterModal('inspector'));
  document.getElementById('ns-dock-rewrite-inspector-btn')?.addEventListener('click', () => openCenterModal('inspector'));

  // 新书 0 字快捷起步条按钮
  document.getElementById('ns-onboard-import-btn')?.addEventListener('click', () => openCenterModal('io', 'import'));
  document.getElementById('ns-onboard-preset-btn')?.addEventListener('click', () => openCenterModal('preset'));
  document.getElementById('ns-onboard-voice-btn')?.addEventListener('click', () => openCenterModal('voice'));
  document.getElementById('ns-onboard-outline-btn')?.addEventListener('click', () => {
    runtimeState.showSynopsis = true;
    runtimeState.showOutline = true;
    document.getElementById('ns-synopsis-box')?.classList.remove('ns-hidden');
    document.getElementById('ns-plan-container')?.classList.remove('ns-hidden');
    updateTopNavStatusIndicators();
    document.getElementById('ns-chapter-outline')?.focus();
  });

  // 左侧栏顶置一键切书与新建小说
  document.getElementById('ns-quick-book-select')?.addEventListener('change', async (e) => {
    if (e.target.value) await switchBookFromShelf(e.target.value);
  });
  document.getElementById('ns-quick-new-book-btn')?.addEventListener('click', createNewBookFlow);

  // 章节一键收尾、提取设定与摘要操作
  document.getElementById('ns-settle-chapter-btn')?.addEventListener('click', () => handleOneClickChapterSettle());
  document.getElementById('ns-quick-audit-threads-btn')?.addEventListener('click', () => handleRunThreadsAudit(null, false));
  document.getElementById('ns-quick-extract-wi-btn')?.addEventListener('click', async () => {
    await openCenterModal('wi');
    await handleRunWIExtraction();
  });
  document.getElementById('ns-gen-summary-btn')?.addEventListener('click', () => handleGenerateChapterSummary());
  document.getElementById('ns-archive-cur-vol-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const vol = getChapterVolume(book, getActiveChapter(book));
    if (vol) await handleGenerateVolumeSummary(vol.id);
  });

  // 底部折叠菜单中的开关与参数变更
  document.getElementById('ns-quick-inject-memory-toggle')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.injectMemorySummaries = e.target.checked;
    saveSettings();
    const settingCheckbox = document.getElementById('ns-setting-inject-summaries');
    if (settingCheckbox) settingCheckbox.checked = e.target.checked;
    updateWordStatsUI();
  });
  document.getElementById('ns-quick-inject-threads-toggle')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.injectPlotThreads = e.target.checked;
    saveSettings();
    const settingCb = document.getElementById('ns-setting-inject-threads');
    if (settingCb) settingCb.checked = e.target.checked;
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-continue-words-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.targetContinueWords = Number(e.target.value) || 0;
    saveSettings();
  });
  document.getElementById('ns-context-chars-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.maxContextChars = Number(e.target.value) || 6000;
    saveSettings();
    updateDockMountSummaryUI();
  });

  // 全书全文搜索抽屉事件（带 150ms 防抖与中文输入法组合态守卫）
  let searchDebounceTimer = null;
  let searchComposing = false;
  const triggerDebouncedSearch = () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      renderBookSearchResults();
    }, 150);
  };
  document.getElementById('ns-toggle-book-search-btn')?.addEventListener('click', () => toggleBookSearchDrawer());
  const searchInputEl = document.getElementById('ns-book-search-input');
  searchInputEl?.addEventListener('compositionstart', () => {
    searchComposing = true;
  });
  searchInputEl?.addEventListener('compositionend', () => {
    searchComposing = false;
    triggerDebouncedSearch();
  });
  searchInputEl?.addEventListener('input', () => {
    if (!searchComposing) triggerDebouncedSearch();
  });
  document.getElementById('ns-book-search-scope')?.addEventListener('change', () => renderBookSearchResults());
  document.getElementById('ns-book-search-clear-btn')?.addEventListener('click', () => {
    clearTimeout(searchDebounceTimer);
    const inp = document.getElementById('ns-book-search-input');
    if (inp) inp.value = '';
    runtimeState.bookSearchQuery = '';
    renderBookSearchResults();
    inp?.focus();
  });

  // 左侧总纲与单轨统一文风实时同步
  document.getElementById('ns-toggle-synopsis-btn')?.addEventListener('click', (e) => {
    runtimeState.showSynopsis = !runtimeState.showSynopsis;
    document.getElementById('ns-synopsis-box')?.classList.toggle('ns-hidden', !runtimeState.showSynopsis);
    e.currentTarget.textContent = runtimeState.showSynopsis ? '收起' : '总纲';
  });
  document.getElementById('ns-book-title-input')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    book.bookTitle = e.target.value;
    patchActiveBookSelectOption(book);
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-global-synopsis')?.addEventListener('input', (e) => {
    getCurrentBook().globalSynopsis = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-style-guide')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    syncBookUnifiedStyle(book, e.target.value);
    const modalAnalysisTa = document.getElementById('ns-voice-analysis-textarea');
    if (modalAnalysisTa) modalAnalysisTa.value = e.target.value;
    saveCurrentBookDebounced();
    scheduleTopNavRefresh(180);
  });

  // 分卷与章节新增
  document.getElementById('ns-add-volume-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const nextIdx = book.volumes.length + 1;
    const title = globalThis.prompt('输入新分卷标题：', `第${nextIdx}卷 新篇章`);
    if (title === null) return;
    const newVol = createEmptyVolume(nextIdx, { title: title.trim() || `第${nextIdx}卷` });
    book.volumes.push(newVol);
    const firstChInVol = createEmptyChapter(
      book.chapters.length + 1,
      { title: `第${book.chapters.length + 1}章 新卷开篇` },
      newVol.id
    );
    book.chapters.push(firstChInVol);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = firstChInVol.id;
    book.activeChapterId = firstChInVol.id;
    saveCurrentBookDebounced();
    await renderStudioAll();
  });
  document.getElementById('ns-add-chapter-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const curVolId = getActiveChapter(book)?.volumeId || book.volumes[0].id;
    const newCh = createEmptyChapter(book.chapters.length + 1, {}, curVolId);
    book.chapters.push(newCh);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = newCh.id;
    book.activeChapterId = newCh.id;
    saveCurrentBookDebounced();
    await renderStudioAll();
  });
  document.getElementById('ns-chapter-volume-select')?.addEventListener('change', async (e) => {
    const book = getCurrentBook();
    getActiveChapter(book).volumeId = e.target.value;
    reorderBookChaptersByVolumes(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
  });

  document.getElementById('ns-pull-chat-btn')?.addEventListener('click', importChaptersFromChatFloors);
  document.getElementById('ns-push-chat-btn')?.addEventListener('click', pushActiveChapterToChat);

  document.getElementById('ns-toggle-outline-btn')?.addEventListener('click', () => {
    runtimeState.showOutline = !runtimeState.showOutline;
    document.getElementById('ns-plan-container')?.classList.toggle('ns-hidden', !runtimeState.showOutline);
    updateTopNavStatusIndicators();
  });

  document.getElementById('ns-chapter-title-input')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    ch.title = e.target.value;
    const activeTitleNode = document.querySelector('#ns-chapter-list .ns-chapter-item.ns-active .ns-chapter-item-title');
    if (activeTitleNode) activeTitleNode.textContent = ch.title;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-chapter-outline')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    ch.outline = e.target.value;
    saveCurrentBookDebounced();
    patchActiveChapterListMeta(book, ch);
    scheduleTopNavRefresh(180);
  });
  document.getElementById('ns-next-beat')?.addEventListener('input', (e) => {
    getActiveChapter().nextBeat = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-next-beat')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleRunContinuation();
    }
  });
  document.getElementById('ns-chapter-summary')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    ch.summary = e.target.value;
    saveCurrentBookDebounced();
    patchActiveChapterListMeta(book, ch);
    scheduleTopNavRefresh(180);
  });

  // v2.1.0 O(1) 零卡顿正文输入热路径：不扫描其他章节、不重跑 TF-IDF、不重建目录 DOM
  const editor = document.getElementById('ns-editor-textarea');
  editor?.addEventListener('input', () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    const { chapterWords, totalWords } = updateChapterWordCacheIncremental(book, ch, editor.value);
    ch.updatedAt = Date.now();

    const badge = document.getElementById('ns-stats-badge');
    if (badge) {
      badge.textContent = `本章 ${chapterWords.toLocaleString('zh-CN')} 字 / 全书 ${formatWordCount(totalWords)}`;
    }
    const activeWordSpan = document.querySelector('#ns-chapter-list .ns-chapter-item.ns-active .ns-ch-words-span');
    if (activeWordSpan) {
      activeWordSpan.textContent = `${chapterWords.toLocaleString('zh-CN')} 字`;
    }
    const onboardEl = document.getElementById('ns-onboarding-strip');
    if (onboardEl) {
      const isFreshEmpty = book.chapters.length === 1 && totalWords === 0 && !runtimeState.zenMode;
      onboardEl.classList.toggle('ns-hidden', !isFreshEmpty);
    }

    saveCurrentBookDebounced(650);
  });

  const syncEditorSelection = () => {
    if (!editor) return;
    const ch = getActiveChapter();
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? 0;
    if (end > start && editor.value.slice(start, end).trim().length > 0) {
      runtimeState.selection = { chapterId: ch.id, start, end, text: editor.value.slice(start, end) };
    } else {
      runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
    }
    updateCommandDockModeUI();
  };
  editor?.addEventListener('select', syncEditorSelection);
  editor?.addEventListener('mouseup', syncEditorSelection);
  editor?.addEventListener('keyup', syncEditorSelection);

  document.getElementById('ns-switch-full-rewrite-btn')?.addEventListener('click', () => {
    runtimeState.forceFullRewriteMode = true;
    updateCommandDockModeUI();
    document.getElementById('ns-rewrite-instruction')?.focus();
  });
  document.getElementById('ns-clear-selection-btn')?.addEventListener('click', () => {
    runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
    runtimeState.forceFullRewriteMode = false;
    if (editor) editor.setSelectionRange(editor.selectionEnd, editor.selectionEnd);
    updateCommandDockModeUI();
  });

  // 续写、改写与多候选流式草稿审阅
  document.getElementById('ns-continue-btn')?.addEventListener('click', () => handleRunContinuation(false));
  document.getElementById('ns-rewrite-btn')?.addEventListener('click', () => handleRunRewrite(null, false));
  document.getElementById('ns-rewrite-instruction')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleRunRewrite(null, false);
    }
  });
  let reviewDiffTimer = null;
  document.getElementById('ns-review-new-text')?.addEventListener('input', () => {
    syncCurrentReviewTextareaToCandidate();
    if (runtimeState.review.showInlineDiff) {
      clearTimeout(reviewDiffTimer);
      reviewDiffTimer = setTimeout(() => renderReviewDrawerUI(), 120);
    }
  });
  document.getElementById('ns-review-diff-toggle-btn')?.addEventListener('click', () => {
    syncCurrentReviewTextareaToCandidate();
    runtimeState.review.showInlineDiff = !runtimeState.review.showInlineDiff;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-prev-cand-btn')?.addEventListener('click', () => {
    if (runtimeState.review.isStreaming) return;
    syncCurrentReviewTextareaToCandidate();
    if (runtimeState.review.activeCandidateIdx > 0) {
      runtimeState.review.activeCandidateIdx--;
      renderReviewDrawerUI();
    }
  });
  document.getElementById('ns-review-next-cand-btn')?.addEventListener('click', () => {
    if (runtimeState.review.isStreaming) return;
    syncCurrentReviewTextareaToCandidate();
    if (runtimeState.review.activeCandidateIdx < runtimeState.review.candidates.length - 1) {
      runtimeState.review.activeCandidateIdx++;
      renderReviewDrawerUI();
    }
  });
  document.getElementById('ns-review-compare-cand-btn')?.addEventListener('click', () => {
    syncCurrentReviewTextareaToCandidate();
    runtimeState.review.comparePrevCandidate = !runtimeState.review.comparePrevCandidate;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-del-cand-btn')?.addEventListener('click', () => {
    const rev = runtimeState.review;
    if (rev.isStreaming || rev.candidates.length <= 1) return;
    rev.candidates.splice(rev.activeCandidateIdx, 1);
    rev.activeCandidateIdx = Math.max(0, Math.min(rev.activeCandidateIdx, rev.candidates.length - 1));
    if (rev.candidates.length <= 1) rev.comparePrevCandidate = false;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-accept-btn')?.addEventListener('click', () => handleAcceptReview(false));
  document.getElementById('ns-review-accept-full-settle-btn')?.addEventListener('click', () => handleAcceptReview(true));
  document.getElementById('ns-review-discard-btn')?.addEventListener('click', closeReviewDrawer);
  document.getElementById('ns-review-retry-btn')?.addEventListener('click', () => {
    if (runtimeState.review.mode === 'continue') handleRunContinuation(true);
    else handleRunRewrite(runtimeState.review.lastInstruction, true);
  });
}

function toggleStudio(forceState) {
  const overlay = document.getElementById('ns-studio-overlay');
  if (!overlay) return;
  const next = typeof forceState === 'boolean' ? forceState : !runtimeState.isOpen;
  runtimeState.isOpen = next;
  overlay.classList.toggle('ns-hidden', !next);
  if (next) renderStudioAll();
}

/* ---------------- 酒馆扩展设置面板、魔法棒菜单与斜杠命令挂载 ---------------- */

async function mountExtensionSettings() {
  const settings = getSettings();
  let html = '';
  try {
    const url = new URL('./settings.html', import.meta.url);
    const resp = await fetch(url);
    if (resp.ok) html = await resp.text();
  } catch (err) {
    console.warn('[NovelStudio] 动态加载 settings.html 失败，启用内置模板:', err);
  }

  if (!html) {
    html = `<div class="novel-studio-settings"><button id="ns-open-studio-settings-btn" class="menu_button" type="button">打开小说工作台</button></div>`;
  }

  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (container) container.insertAdjacentHTML('beforeend', html);

  document.getElementById('ns-open-studio-settings-btn')?.addEventListener('click', () => toggleStudio(true));
  document.getElementById('ns-open-inspector-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openCenterModal('inspector');
  });
  document.getElementById('ns-open-consistency-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openCenterModal('consistency');
  });
  document.getElementById('ns-open-preset-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openCenterModal('preset');
  });
  document.getElementById('ns-open-router-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openCenterModal('router');
  });
  document.getElementById('ns-refresh-profiles-settings-btn')?.addEventListener('click', () => {
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
    notify('info', '已刷新模型配置档列表');
  });

  refreshSettingsProfileDropdowns();

  document.getElementById('ns-setting-prose-profile')?.addEventListener('change', (e) => {
    settings.proseProfileId = e.target.value;
    saveSettings();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-setting-utility-profile')?.addEventListener('change', (e) => {
    settings.utilityProfileId = e.target.value;
    saveSettings();
    updateTopNavStatusIndicators();
  });

  const extPresetCb = document.getElementById('ns-setting-enable-preset-bridge');
  if (extPresetCb) {
    extPresetCb.checked = Boolean(settings.presetBridge?.enabled);
    extPresetCb.addEventListener('change', () => {
      settings.presetBridge.enabled = extPresetCb.checked;
      if (extPresetCb.checked && settings.presetBridge.selectedEntryIds.length === 0) {
        const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
        const { entries } = parsePresetPromptEntries(pData);
        if (entries.length > 0) {
          settings.presetBridge.selectedEntryIds = recommendWritingEntryIds(entries);
        }
      }
      saveSettings();
      syncPresetBridgeTogglesUI();
      updateTopNavStatusIndicators();
    });
  }

  const extRegexCb = document.getElementById('ns-setting-enable-preset-regex');
  if (extRegexCb) {
    extRegexCb.checked = Boolean(settings.presetBridge?.regexEnabled);
    extRegexCb.addEventListener('change', () => {
      const ctx = getSTContext();
      settings.presetBridge.regexEnabled = extRegexCb.checked;
      if (extRegexCb.checked && settings.presetBridge.selectedRegexIds.length === 0) {
        const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
        const scripts = parsePresetRegexScripts(pData, ctx, settings.presetBridge);
        if (scripts.length > 0) {
          settings.presetBridge.selectedRegexIds = recommendProseRegexIds(scripts);
        }
      }
      saveSettings();
      syncPresetBridgeTogglesUI();
      updateTopNavStatusIndicators();
    });
  }

  const bindCheckbox = (id, key, onChange) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = Boolean(settings[key]);
    el.addEventListener('change', () => {
      settings[key] = el.checked;
      saveSettings();
      onChange?.(el.checked);
    });
  };

  const bindInput = (id, key, isNumber = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = settings[key];
    el.addEventListener('change', () => {
      if (isNumber) {
        const num = Number(el.value);
        settings[key] = Number.isNaN(num) ? DEFAULT_SETTINGS[key] : num;
      } else {
        settings[key] = el.value;
      }
      saveSettings();
    });
  };

  bindCheckbox('ns-setting-floating-btn', 'showFloatingBtn', (checked) => {
    const btn = document.getElementById('ns-quick-launch-btn');
    if (btn) btn.style.display = checked ? 'inline-flex' : 'none';
  });
  bindCheckbox('ns-setting-enable-streaming', 'enableStreaming');
  bindCheckbox('ns-setting-enable-episodic-recall', 'enableEpisodicRecall', (checked) => {
    const inspCb = document.getElementById('ns-insp-recall-cb');
    if (inspCb) inspCb.checked = checked;
    updateTopNavStatusIndicators();
  });
  bindCheckbox('ns-setting-follow-chat', 'followChatBook');
  bindCheckbox('ns-setting-include-char', 'includeCharCard');
  bindCheckbox('ns-setting-include-wi', 'includeWorldInfo', () => updateTopNavStatusIndicators());
  bindCheckbox('ns-setting-inject-summaries', 'injectMemorySummaries', (checked) => {
    const quickToggle = document.getElementById('ns-quick-inject-memory-toggle');
    if (quickToggle) quickToggle.checked = checked;
    updateWordStatsUI();
  });
  bindCheckbox('ns-setting-inject-threads', 'injectPlotThreads', (checked) => {
    const quickToggle = document.getElementById('ns-quick-inject-threads-toggle');
    if (quickToggle) quickToggle.checked = checked;
    updateTopNavStatusIndicators();
  });
  bindCheckbox('ns-setting-inject-glossary', 'injectGlossary', () => {
    syncGlossaryTogglesUI();
    updateTopNavStatusIndicators();
  });
  bindCheckbox('ns-setting-auto-fix-glossary', 'autoEnforceGlossaryOnProse', () => {
    syncGlossaryTogglesUI();
  });
  bindCheckbox('ns-setting-strip-think', 'stripThinkTags');
  bindInput('ns-setting-snapshot-mins', 'autoSnapshotMinutes', true);
  bindInput('ns-setting-max-snapshots', 'maxSnapshotsPerBook', true);
  bindInput('ns-setting-max-summary-chapters', 'maxSummaryChapters', true);
  bindInput('ns-setting-max-recall-chapters', 'maxRecallChapters', true);
  bindInput('ns-setting-context-chars', 'maxContextChars', true);
  bindInput('ns-setting-target-words', 'targetContinueWords', true);
  bindInput('ns-setting-system-prompt', 'defaultSystemPrompt', false);
  bindInput('ns-setting-summary-prompt', 'summaryPromptTemplate', false);
  bindInput('ns-setting-wi-prompt', 'wiExtractPromptTemplate', false);
}

function mountWandMenuEntry() {
  const extensionsMenu = document.getElementById('extensionsMenu');
  if (!extensionsMenu || document.getElementById('ns-wand-menu-item')) return;

  const item = document.createElement('div');
  item.id = 'ns-wand-menu-item';
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = `<div class="fa-solid fa-feather-pointed extensionsMenuExtensionButton"></div><span>小说工作台 (Novel Studio)</span>`;
  item.addEventListener('click', () => {
    toggleStudio(true);
    extensionsMenu.style.display = 'none';
  });
  extensionsMenu.appendChild(item);
}

function registerSlashCommands() {
  const ctx = getSTContext();
  if (!ctx?.SlashCommandParser || !ctx?.SlashCommand) return;
  try {
    ctx.SlashCommandParser.addCommandObject(
      ctx.SlashCommand.fromProps({
        name: 'novel',
        callback: () => {
          toggleStudio(true);
          return '';
        },
        helpString: '打开沉浸式小说续写与重写工作台（Novel Studio）',
      })
    );
  } catch (err) {
    console.warn('[NovelStudio] 注册 /novel 命令跳过:', err);
  }
}

/* ---------------- 模块回调桥接与初始化入口 ---------------- */

registerStateUICallbacks({
  onAfterSave: (savedBook) => {
    // O(1) 原地刷新下拉框当前书字数，绝不重读全书架 IndexedDB
    if (runtimeState.isOpen) patchActiveBookSelectOption(savedBook || getCurrentBook());
  },
  onUndoChanged: () => updateUndoButtonUI(),
});

registerWorkspaceActions({
  switchBookFromShelf,
  renderStudioAll,
  renderChapterList,
  patchActiveChapterListMeta,
  updateTopNavStatusIndicators,
  scheduleTopNavRefresh,
  updateCommandDockModeUI,
  setGeneratingUI,
  refreshQuickBookSelect,
  switchActiveChapter,
  handleGenerateVolumeSummary,
  handleGenerateChapterSummary,
  handleBatchGenerateSummaries,
  renderInlineThreadsBar,
});

globalThis.jQuery(async () => {
  try {
    await initOrSyncBookshelf(false);
    buildStudioDOM();
    await mountExtensionSettings();
    mountWandMenuEntry();
    registerSlashCommands();
    startAutoSnapshotLoop();

    const ctx = getSTContext();
    if (ctx?.eventSource && ctx?.event_types) {
      if (ctx.event_types.CHAT_CHANGED) {
        ctx.eventSource.on(ctx.event_types.CHAT_CHANGED, async () => {
          await initOrSyncBookshelf(true);
          if (runtimeState.isOpen) await renderStudioAll();
        });
      }
      const refreshRouterAndPresets = () => {
        refreshSettingsProfileDropdowns();
        syncPresetBridgeTogglesUI();
        if (runtimeState.isOpen) updateTopNavStatusIndicators();
        if (!document.getElementById('ns-center-modal')?.classList.contains('ns-hidden')) {
          if (runtimeState.activeCenterTab === 'router') renderRouterModalFields();
          if (runtimeState.activeCenterTab === 'preset') renderPresetBridgePane(false);
        }
      };
      if (ctx.event_types.CONNECTION_PROFILE_LOADED) {
        ctx.eventSource.on(ctx.event_types.CONNECTION_PROFILE_LOADED, refreshRouterAndPresets);
      }
      if (ctx.event_types.MAIN_API_CHANGED) {
        ctx.eventSource.on(ctx.event_types.MAIN_API_CHANGED, refreshRouterAndPresets);
      }
      if (ctx.event_types.OAI_PRESET_CHANGED_AFTER) {
        ctx.eventSource.on(ctx.event_types.OAI_PRESET_CHANGED_AFTER, refreshRouterAndPresets);
      }
    }
    console.log('[NovelStudio v2.1.4] 模块化架构与热路径减法重构版加载完成');
  } catch (err) {
    console.error('[NovelStudio] 初始化异常:', err);
  }
});
