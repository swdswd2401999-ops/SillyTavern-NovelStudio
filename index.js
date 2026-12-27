/**
 * SillyTavern - Novel Studio (v3.0.0)
 * 沉浸式三栏长篇小说创作工作台：
 * - 左栏：极简分卷章节目录 + 内置保护罩查找替换
 * - 中栏：三套文学主题稿纸编辑器 + 划词就地悬浮改写气泡 + 光标处原地插写 + 卡文3走向 + 流式行内Diff审阅
 * - 右栏：活的导演与故事板（本章节拍 Beats + 后台静默自动维护的故事圣经：人物状态卡/摘要/未解线索）
 * - 顶部按需轻量抽屉：书架与导入导出 / 世界书同步 / 术语改错名 / 酒馆预设与模型路由
 */

import {
  REWRITE_PRESETS,
  SCENE_TONE_PRESETS,
  iconSvg,
  getSTContext,
  notify,
  uid,
  countWords,
  formatWordCount,
  escapeHtml,
} from './utils.js';

import { dbListBookMetas, dbGetBook, dbSaveBook, summarizeBookMeta } from './db.js';

import {
  buildPlotBranchesRequest,
  parsePlotBranchesResult,
  buildChapterBeatsRequest,
  parseChapterBeatsResult,
  buildSilentStoryBibleUpdateRequest,
  parseSilentStoryBibleUpdateResult,
  applySilentStoryBibleUpdate,
  collectPlotThreadsPromptBlock,
} from './extractors.js';

import { describePresetBridgeStatus } from './preset-bridge.js';
import { replaceVariantsSafely } from './consistency.js';
import { searchAcrossBook, computeInlineProseDiff, stripLeadingContinuationOverlap } from './context-engine.js';
import {
  describeTaskRoute,
  getLastProseRegexReport,
  getLastProseGlossaryReport,
  getLastTransportDiagnostics,
  abortActiveRoutedRequest,
} from './llm-router.js';

import {
  DEFAULT_SETTINGS,
  runtimeState,
  registerStateUICallbacks,
  createEmptyVolume,
  createEmptyChapter,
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
  flushPendingBookSave,
  createSafetySnapshotNow,
  startAutoSnapshotLoop,
  getActiveChapter,
  getChapterVolume,
  pushUndoSnapshot,
  popUndoSnapshot,
  popRedoSnapshot,
  savePendingReviewDraft,
  loadPendingReviewDraft,
  clearPendingReviewDraft,
} from './state.js';

import {
  buildChapterSummaryRequest,
  buildVolumeSummaryRequest,
  callTavernLLM,
  buildContinuationRequest,
  buildRewriteRequest,
  buildInlineInsertRequest,
} from './prompt-builder.js';

import {
  registerDrawerWorkspaceActions,
  buildDrawerModalElement,
  openStudioDrawer,
  openForkDrawerForChapter,
  closeStudioDrawer,
  renderPresetBridgePane,
  renderRouterFields,
  refreshSettingsProfileDropdowns,
  bindDrawerModalEvents,
} from './studio-modals.js';

/* ---------------- 外观与文学排版主题实时应用 ---------------- */

function applyEditorAppearance(settings = getSettings()) {
  const overlay = document.getElementById('ns-studio-overlay');
  const drawer = document.getElementById('ns-drawer-modal');
  const theme = ['ink', 'paper', 'sage'].includes(settings.editorTheme) ? settings.editorTheme : 'ink';
  const font = settings.editorFontFamily === 'sans' ? 'sans' : 'serif';
  const size = Math.max(14, Math.min(22, Number(settings.editorFontSize) || 16));
  const lh = Math.max(1.55, Math.min(2.25, Number(settings.editorLineHeight) || 1.9));
  const width = Math.max(620, Math.min(960, Number(settings.editorMaxWidth) || 740));

  for (const root of [overlay, drawer]) {
    if (!root) continue;
    root.dataset.nsTheme = theme;
    root.dataset.nsFont = font;
    root.style.setProperty('--ns-editor-size', `${size}px`);
    root.style.setProperty('--ns-editor-lh', String(lh));
    root.style.setProperty('--ns-page-width', `${width}px`);
  }

  document.querySelectorAll('[data-theme-choice]').forEach((btn) => {
    btn.classList.toggle('ns-active', btn.dataset.themeChoice === theme);
  });
  document.querySelectorAll('[data-font-choice]').forEach((btn) => {
    btn.classList.toggle('ns-active', btn.dataset.fontChoice === font);
  });
  const sizeSlider = document.getElementById('ns-app-size-range');
  const sizeVal = document.getElementById('ns-app-size-val');
  const lhSlider = document.getElementById('ns-app-lh-range');
  const lhVal = document.getElementById('ns-app-lh-val');
  const wSlider = document.getElementById('ns-app-width-range');
  const wVal = document.getElementById('ns-app-width-val');
  if (sizeSlider) sizeSlider.value = String(size);
  if (sizeVal) sizeVal.textContent = `${size}px`;
  if (lhSlider) lhSlider.value = String(lh);
  if (lhVal) lhVal.textContent = lh.toFixed(2);
  if (wSlider) wSlider.value = String(width);
  if (wVal) wVal.textContent = `${width}px`;
}

/* ---------------- 与酒馆聊天楼层双向同步 ---------------- */

async function importChaptersFromChatFloors() {
  const ctx = getSTContext();
  if (!ctx || !Array.isArray(ctx.chat) || !ctx.chat.length) return notify('warning', '当前聊天没有可导入的楼层');
  const validFloors = ctx.chat.filter((m) => !m.is_system && String(m.mes || '').trim());
  if (!validFloors.length) return notify('warning', '未找到有效正文楼层');

  await createSafetySnapshotNow('从聊天楼层导入前自动快照');
  const book = getCurrentBook();
  const targetVolId = getActiveChapter(book).volumeId || book.volumes[0].id;
  const imported = validFloors.map((m, idx) =>
    createEmptyChapter(book.chapters.length + idx + 1, { title: `楼层 #${idx + 1} (${m.name || (m.is_user ? '用户' : '角色')})`, content: String(m.mes || '').trim() }, targetVolId)
  );
  if (book.chapters.length === 1 && !book.chapters[0].content.trim()) book.chapters = imported;
  else book.chapters.push(...imported);
  reorderBookChaptersByVolumes(book);
  recomputeBookWordCache(book);
  runtimeState.activeChapterId = imported[0].id;
  book.activeChapterId = imported[0].id;
  saveCurrentBookDebounced();
  closeStudioDrawer();
  await renderStudioAll();
  notify('success', `已载入 ${imported.length} 个聊天楼层`);
}

async function pushActiveChapterToChat() {
  const ctx = getSTContext();
  if (!ctx || !Array.isArray(ctx.chat)) return notify('warning', '请先在酒馆选择角色或聊天存档');
  const book = getCurrentBook();
  const ch = getActiveChapter(book);
  if (!ch.content.trim()) return notify('warning', '当前章正文为空');

  try {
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
    notify('success', `已推送「${ch.title}」至聊天末尾`);
  } catch (err) {
    notify('error', `推送章节至聊天失败：${err?.message || err}`);
  }
}

/* ---------------- 三栏沉浸写作工作台 DOM 构建 ---------------- */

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
        <button id="ns-toggle-sidebar-btn" class="ns-icon-btn" type="button" title="展开/收起左侧目录">${iconSvg('sidebar')}</button>
        <select id="ns-quick-book-select" class="ns-book-select-bare" title="切换本地书架作品"></select>
        <button id="ns-fork-origin-pill" class="ns-fork-badge ns-hidden" type="button" title="魔改分叉世界线（点击查看大纲与分叉前提）">
          ${iconSvg('gitBranch', true)}<span>魔改线</span>
        </button>
        <span id="ns-stats-badge" class="ns-telemetry-text">本章 0 字 · 全书 0 字</span>
        <span id="ns-silent-bible-pill" class="ns-silent-pill ns-hidden"></span>
      </div>

      <div id="ns-status-banner" class="ns-status-banner ns-hidden">
        <span class="ns-dot ns-dot-pulse"></span>
        <span id="ns-status-line">正在处理...</span>
        <button id="ns-abort-req-btn" class="ns-text-link ns-hidden" type="button" style="color:#ffb3b0; font-weight:600;">中止</button>
        <button id="ns-stop-batch-btn" class="ns-text-link ns-hidden" type="button" style="color:#ffb3b0; font-weight:600;">停止批量</button>
      </div>

      <div class="ns-topbar-right">
        <button id="ns-top-ingest-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="全书一键拆书：批量提取每章摘要、细纲、人物与全书世界书">
          ${iconSvg('layers', true)}<span>全书拆书</span><span id="ns-ingest-pending-dot" class="ns-dot ns-dot-gold ns-hidden"></span>
        </button>
        <button id="ns-top-planner-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="全书大纲时间轴、AI 续写后续章节与任意章节魔改分叉">
          ${iconSvg('map', true)}<span>大纲/魔改</span>
        </button>
        <button id="ns-top-shelf-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="书架、去重快照与本地导入导出">书架/导入</button>
        <button id="ns-top-wi-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="提取设定并同步至酒馆世界书">世界书</button>
        <button id="ns-top-cons-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="扫描全书错名并保护罩批量替换">改错名</button>

        <span class="ns-divider-v"></span>

        <button id="ns-route-status-btn" class="ns-route-pill" type="button" title="点击配置酒馆预设、正则与模型路由">
          <span id="ns-router-dot" class="ns-dot"></span>
          <span id="ns-route-status-text">主连接 · 酒馆预设</span>
        </button>
        <button id="ns-top-settings-btn" class="ns-icon-btn" type="button" title="预设、模型路由与笔触偏好设置">${iconSvg('sliders')}</button>

        <button id="ns-mobile-tools-btn" class="ns-btn ns-btn-subtle ns-btn-sm ns-mobile-only" type="button" title="打开工具抽屉（拆书/大纲/书架/世界书/改错名/设置）">
          ${iconSvg('layers', true)}<span>工具</span>
        </button>

        <details id="ns-appearance-popover" class="ns-popover">
          <summary class="ns-icon-btn" title="切换稿纸主题与排版">${iconSvg('palette')}</summary>
          <div class="ns-popover-menu ns-appearance-menu">
            <div class="ns-popover-title">文学稿纸配色</div>
            <div class="ns-theme-swatches">
              <button type="button" class="ns-swatch-btn" data-theme-choice="ink">暗夜墨黑</button>
              <button type="button" class="ns-swatch-btn" data-theme-choice="paper">暖杏纸页</button>
              <button type="button" class="ns-swatch-btn" data-theme-choice="sage">护眼松烟</button>
            </div>
            <div class="ns-popover-title" style="margin-top:4px;">正文字体</div>
            <div class="ns-theme-swatches">
              <button type="button" class="ns-swatch-btn" data-font-choice="serif">衬线宋体</button>
              <button type="button" class="ns-swatch-btn" data-font-choice="sans">现代黑体</button>
            </div>
            <label class="ns-slider-row"><span>字号 <b id="ns-app-size-val">16px</b></span><input id="ns-app-size-range" type="range" min="14" max="22" step="1" /></label>
            <label class="ns-slider-row"><span>行距 <b id="ns-app-lh-val">1.90</b></span><input id="ns-app-lh-range" type="range" min="1.55" max="2.25" step="0.05" /></label>
            <label class="ns-slider-row"><span>版心 <b id="ns-app-width-val">740px</b></span><input id="ns-app-width-range" type="range" min="620" max="960" step="20" /></label>
          </div>
        </details>

        <span class="ns-divider-v"></span>

        <button id="ns-undo-btn" class="ns-icon-btn" type="button" disabled title="撤销 (焦点在输入框外 Ctrl+Z)">${iconSvg('undo')}</button>
        <button id="ns-redo-btn" class="ns-icon-btn" type="button" disabled title="重做 (焦点在输入框外 Ctrl+Shift+Z)">${iconSvg('redo')}</button>
        <button id="ns-zen-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="纯净专注写作视图 (Esc 退出)">专注</button>
        <button id="ns-toggle-right-btn" class="ns-icon-btn ns-active" type="button" title="展开/收起右侧导演与故事板">${iconSvg('panelRight')}</button>
        <button id="ns-toggle-mode-btn" class="ns-icon-btn" type="button" title="全屏 / 侧停靠模式切换">${iconSvg('dock')}</button>
        <button id="ns-close-studio-btn" class="ns-icon-btn" type="button" title="关闭工作台">${iconSvg('close')}</button>
      </div>
    </header>

    <div class="ns-studio-grid">
      <!-- 左栏：极简目录 + 查找替换 -->
      <aside id="ns-sidebar" class="ns-sidebar">
        <div class="ns-sidebar-top">
          <input id="ns-book-title-input" class="ns-book-title-inline" type="text" placeholder="小说书名..." />
          <div class="ns-sidebar-actions">
            <span id="ns-chapter-count-label" style="font-size:11px; color:var(--ns-text-muted);">1卷 · 1章</span>
            <div style="display:flex; gap:3px;">
              <button id="ns-toggle-book-search-btn" class="ns-icon-btn" type="button" title="全书查找与替换 (Ctrl+Shift+F)">${iconSvg('search', true)}</button>
              <button id="ns-add-volume-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button">+卷</button>
              <button id="ns-add-chapter-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button">+章</button>
            </div>
          </div>
        </div>

        <div id="ns-book-search-panel" class="ns-book-search-panel ns-hidden">
          <div style="display:flex; gap:4px; align-items:center;">
            <input id="ns-book-search-input" class="ns-input" type="text" placeholder="查找关键词..." style="padding:4px 7px; font-size:12px;" />
            <button id="ns-book-search-clear-btn" class="ns-text-link" type="button">清</button>
          </div>
          <div style="display:flex; gap:4px; align-items:center;">
            <input id="ns-book-replace-input" class="ns-input" type="text" placeholder="替换为（可选）..." style="padding:4px 7px; font-size:12px;" />
            <button id="ns-book-replace-cur-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button" title="替换当前章">换本章</button>
            <button id="ns-book-replace-all-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button" title="替换全书（自动留快照）">换全书</button>
          </div>
          <div class="ns-row-between" style="font-size:11px; color:var(--ns-text-muted);">
            <select id="ns-book-search-scope" class="ns-compact-select" style="font-size:11px;">
              <option value="all" selected>全部字段</option>
              <option value="prose">仅正文</option>
              <option value="meta">细纲/摘要</option>
            </select>
            <span id="ns-book-search-stats">输入关键词检索</span>
          </div>
          <div id="ns-book-search-results" class="ns-book-search-results"></div>
        </div>

        <div id="ns-chapter-list" class="ns-chapter-list"></div>
      </aside>

      <!-- 移动端抽屉半透明遮罩（点击外部立即收起左右抽屉） -->
      <div id="ns-mobile-scrim" class="ns-mobile-scrim ns-hidden"></div>

      <!-- 中栏：沉浸文学稿纸主场 -->
      <main class="ns-editor-stage">
        <div class="ns-paper-header">
          <div class="ns-paper-column ns-paper-title-row">
            <div class="ns-chapter-title-group">
              <select id="ns-chapter-volume-select" class="ns-vol-pill-select" title="切换本章所属分卷"></select>
              <input id="ns-chapter-title-input" class="ns-chapter-title-clean" type="text" placeholder="输入章节标题..." />
            </div>
            <div style="display:flex; align-items:center; gap:5px; flex-shrink:0;">
              <button id="ns-prev-chapter-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="切换上一章">‹ 上章</button>
              <button id="ns-next-chapter-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="切换下一章">下章 ›</button>
              <button id="ns-toggle-read-mode-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="切换纯净阅读模式（防手机滑读误弹键盘）">${iconSvg('eye', true)}<span>阅读</span></button>
              <button id="ns-open-inline-insert-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="在正文当前光标处补写过渡或细节描写">${iconSvg('insert', true)}<span>光标插写</span></button>
              <button id="ns-chapter-fork-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="从此章创建独立魔改分叉平行世界线">${iconSvg('gitBranch', true)}<span>魔改分叉</span></button>
              <button id="ns-full-rewrite-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="对整章正文执行改写润色">整章改写</button>
            </div>
          </div>
        </div>

        <div id="ns-onboarding-strip" class="ns-onboarding-strip ns-hidden">
          <span style="font-size:12.5px; color:var(--ns-text-secondary);">空白新章 · 快速起步：</span>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button id="ns-onboard-import-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">导入本地 TXT / MD 小说</button>
            <button id="ns-onboard-preset-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">检查我的酒馆预设</button>
            <button id="ns-onboard-beats-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">先写细纲并拆解节拍</button>
          </div>
        </div>

        <!-- 光标处插写轻量条 -->
        <div id="ns-inline-insert-bar" class="ns-inline-insert-bar ns-hidden">
          <div class="ns-paper-column ns-inline-insert-inner">
            <div class="ns-row-between" style="gap:8px; flex-wrap:wrap;">
              <span id="ns-inline-insert-ctx" style="font-size:12px; color:var(--ns-text-secondary);">将在正文当前光标处插入新段落</span>
              <div style="display:flex; gap:6px; align-items:center;">
                <select id="ns-inline-insert-words" class="ns-compact-select">
                  <option value="200">约 200 字</option>
                  <option value="350" selected>约 350 字</option>
                  <option value="600">约 600 字</option>
                </select>
                <button id="ns-close-inline-insert-btn" class="ns-icon-btn" type="button">${iconSvg('close', true)}</button>
              </div>
            </div>
            <div style="display:flex; gap:8px;">
              <input id="ns-inline-insert-input" class="ns-dock-input" type="text" placeholder="说明要在光标处补充什么细节、动作或心理过渡（按 Enter 生成）..." />
              <button id="ns-run-inline-insert-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">生成插写</button>
            </div>
          </div>
        </div>

        <section class="ns-editor-scroll">
          <textarea id="ns-editor-textarea" placeholder="在此落笔写作……&#10;&#10;· 导入整本小说后可一键「全书拆书」提取每章摘要、细纲与全部世界书&#10;· 拖选任意段落，选区旁即刻浮出「就地改写气泡」&#10;· 点击底部「出场/基调」或「3走向」导演下一段剧情 · Ctrl+S 存快照"></textarea>
          <div id="ns-editor-reader" class="ns-editor-reader ns-hidden"></div>
        </section>

        <!-- 划词就地悬浮改写气泡 -->
        <div id="ns-float-rewrite-bar" class="ns-float-rewrite-bar ns-hidden">
          <div class="ns-float-rewrite-chips">
            <span id="ns-float-sel-count" class="ns-float-sel-badge">0字</span>
            <div id="ns-float-preset-chips" class="ns-float-preset-chips"></div>
            <button id="ns-float-custom-toggle" class="ns-float-chip ns-float-chip-accent" type="button">自定义…</button>
            <button id="ns-float-close-btn" class="ns-icon-btn" type="button" title="收起">${iconSvg('close', true)}</button>
          </div>
          <div id="ns-float-custom-row" class="ns-float-custom-row ns-hidden">
            <input id="ns-rewrite-instruction" class="ns-input" type="text" placeholder="输入改写要求（按 Enter 直接流式改写）..." style="padding:4px 8px; font-size:12px;" />
            <button id="ns-rewrite-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">改写</button>
          </div>
        </div>

        <!-- 流式审阅与行内 Diff 抽屉 -->
        <section id="ns-review-drawer" class="ns-review-drawer ns-hidden">
          <div class="ns-review-inner">
            <div class="ns-review-header">
              <div class="ns-review-header-top">
                <div class="ns-review-title-group">
                  <span id="ns-review-stream-dot" class="ns-dot ns-dot-pulse ns-hidden"></span>
                  <strong id="ns-review-title" class="ns-review-title">草稿审阅</strong>
                </div>
                <div class="ns-review-head-tools">
                  <button id="ns-review-diff-toggle-btn" class="ns-btn ns-btn-ghost ns-btn-xs ns-hidden" type="button">高亮对照</button>
                  <button id="ns-review-edit-toggle-btn" class="ns-btn ns-btn-ghost ns-btn-xs" type="button" title="切换纯净阅读预览 / 文本微调编辑">
                    ${iconSvg('edit', true)}<span>微调</span>
                  </button>
                  <button id="ns-review-expand-btn" class="ns-btn ns-btn-ghost ns-btn-xs" type="button" title="切换全屏沉浸预览 / 半屏对比">
                    ${iconSvg('maximize', true)}<span>全屏</span>
                  </button>
                </div>
              </div>
              <div id="ns-review-cand-bar" class="ns-review-cand-bar ns-hidden">
                <button id="ns-review-prev-cand-btn" class="ns-text-link" type="button">上一版</button>
                <span id="ns-review-cand-indicator" style="font-weight:600;">1 / 1</span>
                <button id="ns-review-next-cand-btn" class="ns-text-link" type="button">下一版</button>
                <button id="ns-review-compare-cand-btn" class="ns-text-link" type="button">对照他版</button>
                <button id="ns-review-del-cand-btn" class="ns-text-link" type="button" style="color:#e58380;">删</button>
              </div>
            </div>

            <div class="ns-review-body-wrap">
              <div id="ns-review-body-scroll" class="ns-review-body">
                <div id="ns-review-columns" class="ns-review-columns">
                  <div id="ns-review-orig-col" class="ns-review-col">
                    <div class="ns-field-label">
                      <span id="ns-review-orig-label">原文对照</span>
                      <span id="ns-review-diff-stats" class="ns-diff-stats ns-hidden"></span>
                    </div>
                    <textarea id="ns-review-orig-text" class="ns-textarea" readonly></textarea>
                    <div id="ns-review-diff-view" class="ns-review-diff-view ns-hidden"></div>
                  </div>
                  <div class="ns-review-col ns-review-new-col">
                    <div id="ns-review-new-label-row" class="ns-field-label"><span id="ns-review-new-label">新生成正文（采纳前可直接微调）</span></div>
                    <div id="ns-review-context-lead" class="ns-review-context-lead ns-hidden"></div>
                    <div id="ns-review-prose-view" class="ns-review-prose-view ns-hidden" aria-live="polite"></div>
                    <textarea id="ns-review-new-text" class="ns-textarea"></textarea>
                  </div>
                </div>
              </div>
              <button id="ns-review-scroll-bottom-btn" class="ns-review-jump-bottom ns-hidden" type="button">
                ${iconSvg('arrowDown', true)}<span>回到最新生成</span>
              </button>
            </div>

            <div id="ns-review-refine-bar" class="ns-review-refine-bar ns-hidden">
              <input id="ns-review-refine-input" class="ns-dock-input" type="text" placeholder="输入修正意见后重抽一版（如：对话更简短、氛围更压抑、暂不揭底牌…）" />
              <button id="ns-review-refine-run-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">带意见重抽</button>
            </div>

            <div class="ns-review-footer">
              <button id="ns-review-discard-btn" class="ns-btn ns-btn-danger ns-btn-sm" type="button">放弃</button>
              <button id="ns-review-abort-btn" class="ns-btn ns-btn-danger ns-btn-sm ns-hidden" type="button">中止生成</button>
              <button id="ns-review-refine-toggle-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="附带修正意见重新生成一版">改意见</button>
              <button id="ns-review-strict-retry-btn" class="ns-btn ns-btn-ghost ns-btn-sm" type="button" title="临时叠加「严格破限〖严〗(4条联动)+ 断稿接笔」重抽一版">⚡ 严格破限重抽</button>
              <button id="ns-review-retry-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">再来一版</button>
              <button id="ns-review-accept-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button">采纳写入</button>
            </div>
          </div>
        </section>

        <!-- 底部极简导演坞 + 卡文 3 走向提案 -->
        <footer class="ns-director-dock-wrap">
          <div class="ns-paper-column ns-director-dock">
            <div id="ns-branches-tray" class="ns-branches-tray ns-hidden">
              <div class="ns-row-between" style="margin-bottom:6px;">
                <span style="font-size:12px; font-weight:600; color:var(--ns-text-secondary);">剧情走向提案（点选填入指令或直接开写）</span>
                <div style="display:flex; gap:8px;">
                  <button id="ns-branches-regen-btn" class="ns-text-link" type="button">换 3 个方向</button>
                  <button id="ns-branches-close-btn" class="ns-icon-btn" type="button">${iconSvg('close', true)}</button>
                </div>
              </div>
              <div id="ns-branches-grid" class="ns-branches-grid"></div>
            </div>

            <div id="ns-scene-director-tray" class="ns-scene-director-tray ns-hidden">
              <div class="ns-director-chip-row">
                <span class="ns-director-chip-label">本段出场</span>
                <div id="ns-director-cast-chips" class="ns-director-chips-wrap"></div>
                <button id="ns-director-clear-btn" class="ns-text-link" type="button" style="flex-shrink:0;">清空</button>
              </div>
              <div class="ns-director-chip-row">
                <span class="ns-director-chip-label">场景基调</span>
                <div id="ns-director-tone-chips" class="ns-director-chips-wrap"></div>
              </div>
            </div>

            <div class="ns-director-bar">
              <button id="ns-toggle-director-chips-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="写前点选本段重点出场角色与场景情绪节奏基调">
                ${iconSvg('sliders', true)}<span>导演</span><span id="ns-director-active-count" class="ns-pill-tag ns-pill-accent ns-hidden">0</span>
              </button>
              <button id="ns-gen-branches-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="卡文救星：AI 构思 3 个差异化剧情走向供选择">
                ${iconSvg('sparkles', true)}<span>3走向</span>
              </button>
              <input id="ns-next-beat" class="ns-dock-input" type="text" placeholder="输入下一段剧情走向，或点右侧某条场景节拍（留空则顺前文自然续写，Enter 发送）..." />
              <select id="ns-continue-words-select" class="ns-compact-select" title="单次续写目标字数">
                <option value="500">500字</option>
                <option value="1000" selected>1000字</option>
                <option value="1500">1500字</option>
                <option value="2500">2500字</option>
                <option value="0">不限</option>
              </select>
              <button id="ns-continue-btn" class="ns-btn ns-btn-primary" type="button">续写正文</button>
            </div>
          </div>
        </footer>
      </main>

      <!-- 右栏：活的导演与故事板（本章节拍 + 静默故事圣经） -->
      <aside id="ns-right-panel" class="ns-right-panel">
        <div class="ns-right-tabs">
          <button id="ns-rtab-beats" class="ns-rtab-btn ns-active" type="button">本章节拍</button>
          <button id="ns-rtab-bible" class="ns-rtab-btn" type="button">故事圣经</button>
        </div>

        <!-- 右栏页 1：本章节拍（Beats） -->
        <div id="ns-rpane-beats" class="ns-rpane">
          <div class="ns-rsection">
            <div class="ns-field-label"><span>本章细纲</span></div>
            <textarea id="ns-chapter-outline" class="ns-textarea" rows="3" placeholder="简述本章核心冲突与目标，点下方「AI拆节拍」自动拆出 3~5 个推进场景..."></textarea>
          </div>
          <div class="ns-rsection" style="flex:1; min-height:0; display:flex; flex-direction:column;">
            <div class="ns-row-between" style="margin-bottom:6px;">
              <span class="ns-rsection-title">场景节拍 (Beats)</span>
              <div style="display:flex; gap:6px;">
                <button id="ns-gen-beats-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button">${iconSvg('sparkles', true)} AI拆节拍</button>
                <button id="ns-add-beat-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button">+ 一拍</button>
              </div>
            </div>
            <div id="ns-beats-list" class="ns-beats-list"></div>
          </div>
        </div>

        <!-- 右栏页 2：故事圣经（人物实时状态 + 静默摘要 + 未解线索） -->
        <div id="ns-rpane-bible" class="ns-rpane ns-hidden">
          <div class="ns-bible-auto-bar">
            <label class="ns-inline-check" style="font-size:12px;">
              <input id="ns-auto-bible-cb" type="checkbox" checked />
              <span>写完自动静默维护</span>
            </label>
            <button id="ns-refresh-bible-btn" class="ns-btn ns-btn-subtle ns-btn-xs" type="button" title="立即用副通道提炼本章摘要、更新出场角色状态与线索">
              ${iconSvg('refresh', true)} 刷新本章
            </button>
          </div>

          <details class="ns-rdetails">
            <summary class="ns-rdetails-sum">全书总纲与核心设定</summary>
            <textarea id="ns-global-synopsis" class="ns-textarea" rows="3" style="margin-top:6px;" placeholder="概括核心主线、主角目标与世界观..."></textarea>
          </details>

          <div class="ns-rsection">
            <div class="ns-row-between" style="margin-bottom:6px;">
              <span class="ns-rsection-title">人物实时状态卡</span>
              <button id="ns-add-char-card-btn" class="ns-text-link" type="button">+ 加角色</button>
            </div>
            <div id="ns-char-cards-list" class="ns-stack-sm"></div>
          </div>

          <div class="ns-rsection">
            <div class="ns-row-between" style="margin-bottom:4px;">
              <span class="ns-rsection-title">本章前情摘要</span>
              <button id="ns-batch-prior-summary-btn" class="ns-text-link" type="button">补全前序缺漏</button>
            </div>
            <textarea id="ns-chapter-summary" class="ns-textarea" rows="3" placeholder="采纳正文后由后台静默更新，也可随时手改..."></textarea>
          </div>

          <div class="ns-rsection">
            <div class="ns-row-between" style="margin-bottom:6px;">
              <span class="ns-rsection-title">未解悬念与线索</span>
              <button id="ns-add-thread-quick-btn" class="ns-text-link" type="button">+ 记一条</button>
            </div>
            <div id="ns-bible-threads-list" class="ns-stack-sm"></div>
          </div>
        </div>
      </aside>
    </div>
  `;

  document.body.appendChild(overlay);
  document.body.appendChild(buildDrawerModalElement());

  renderFloatPresetChips();
  applyEditorAppearance(settings);
  bindStudioEvents();
  bindDrawerModalEvents();
}

function renderFloatPresetChips() {
  const wrap = document.getElementById('ns-float-preset-chips');
  if (!wrap) return;
  wrap.innerHTML = REWRITE_PRESETS.slice(0, 4)
    .map((p, idx) => `<button type="button" class="ns-float-chip" data-fpreset="${idx}">${escapeHtml(p.label)}</button>`)
    .join('');
  wrap.querySelectorAll('[data-fpreset]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const preset = REWRITE_PRESETS[Number(btn.dataset.fpreset)];
      if (preset) {
        hideFloatRewriteBar();
        handleRunRewrite(preset.prompt, false);
      }
    })
  );
}

/* ---------------- 移动端视口适配、抽屉互斥与划词改写条 ---------------- */

function isMobileViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 768;
}

function isNarrowOverlayViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 960;
}

function syncVisualViewportMetrics() {
  if (typeof window === 'undefined') return;
  const vv = window.visualViewport;
  const heightPx = vv ? Math.round(vv.height) : window.innerHeight;
  const topPx = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;
  for (const id of ['ns-studio-overlay', 'ns-drawer-modal']) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (vv && window.innerWidth <= 960) {
      el.style.setProperty('--ns-vv-height', `${heightPx}px`);
      el.style.setProperty('--ns-vv-top', `${topPx}px`);
    } else {
      el.style.removeProperty('--ns-vv-height');
      el.style.removeProperty('--ns-vv-top');
    }
  }
}

function syncMobileScrim() {
  const scrim = document.getElementById('ns-mobile-scrim');
  if (!scrim) return;
  const hasOverlayDrawer =
    isNarrowOverlayViewport() &&
    !runtimeState.zenMode &&
    (!runtimeState.sidebarCollapsed || runtimeState.rightPanelOpen);
  scrim.classList.toggle('ns-hidden', !hasOverlayDrawer);
}

function closeMobileDrawers() {
  runtimeState.sidebarCollapsed = true;
  runtimeState.rightPanelOpen = false;
  document.getElementById('ns-sidebar')?.classList.add('ns-collapsed');
  document.getElementById('ns-right-panel')?.classList.add('ns-collapsed');
  document.getElementById('ns-toggle-right-btn')?.classList.remove('ns-active');
  syncMobileScrim();
}

let lastPointerPos = { x: 0, y: 0 };

function showFloatRewriteBar() {
  const bar = document.getElementById('ns-float-rewrite-bar');
  const countEl = document.getElementById('ns-float-sel-count');
  const customRow = document.getElementById('ns-float-custom-row');
  if (!bar) return;

  const sel = runtimeState.selection;
  if (!sel.text?.trim() || runtimeState.isGenerating || runtimeState.review.active) {
    bar.classList.add('ns-hidden');
    return;
  }

  if (countEl) countEl.textContent = `${countWords(sel.text)}字`;
  customRow?.classList.add('ns-hidden');
  bar.classList.remove('ns-hidden');

  // 手机端：底部吸附在导演坞上方（彻底避开 iOS/Android 系统原生复制/全选弹窗）
  if (isMobileViewport()) {
    bar.style.left = '';
    bar.style.top = '';
    return;
  }

  const vw = window.innerWidth || 1200;
  const vh = window.innerHeight || 800;
  const barRect = bar.getBoundingClientRect();
  const bw = barRect.width || 380;
  const bh = barRect.height || 42;

  const editorRect = document.getElementById('ns-editor-textarea')?.getBoundingClientRect();
  const baseX = lastPointerPos.x || (editorRect ? editorRect.left + editorRect.width / 2 : vw / 2);
  const baseY = lastPointerPos.y || (editorRect ? editorRect.top + 80 : 140);

  const left = Math.max(12, Math.min(vw - bw - 12, Math.round(baseX - bw / 2)));
  const top = Math.max(54, Math.min(vh - bh - 90, Math.round(baseY - bh - 14)));
  bar.style.left = `${left}px`;
  bar.style.top = `${top}px`;
}

function hideFloatRewriteBar() {
  document.getElementById('ns-float-rewrite-bar')?.classList.add('ns-hidden');
}

/* ---------------- 顶栏、字数与状态同步 ---------------- */

function setStatusText(msg = '') {
  const banner = document.getElementById('ns-status-banner');
  const line = document.getElementById('ns-status-line');
  if (line) line.textContent = msg;
  if (banner) banner.classList.toggle('ns-hidden', !msg);
}

function showSilentBiblePill(text = '', autoHideMs = 0) {
  const el = document.getElementById('ns-silent-bible-pill');
  if (!el) return;
  if (!text) {
    el.classList.add('ns-hidden');
    return;
  }
  el.textContent = text;
  el.classList.remove('ns-hidden');
  if (autoHideMs > 0) {
    setTimeout(() => {
      if (el.textContent === text) el.classList.add('ns-hidden');
    }, autoHideMs);
  }
}

function updateUndoButtonUI() {
  const undoBtn = document.getElementById('ns-undo-btn');
  const redoBtn = document.getElementById('ns-redo-btn');
  if (undoBtn) undoBtn.disabled = runtimeState.undoStack.length === 0 || runtimeState.isGenerating;
  if (redoBtn) redoBtn.disabled = runtimeState.redoStack.length === 0 || runtimeState.isGenerating;
}

function patchActiveBookSelectOption(book = getCurrentBook()) {
  const sel = document.getElementById('ns-quick-book-select');
  if (!sel || !book) return;
  const opt = [...sel.options].find((o) => o.value === book.bookId);
  if (!opt) return;
  const m = summarizeBookMeta(book);
  opt.textContent = `《${m.bookTitle}》`;
}

async function refreshQuickBookSelect() {
  const sel = document.getElementById('ns-quick-book-select');
  if (!sel) return;
  const cur = getCurrentBook();
  const metas = await dbListBookMetas();
  const list = metas.length ? metas : [summarizeBookMeta(cur)];
  sel.innerHTML = list
    .map((m) => `<option value="${escapeHtml(m.bookId)}" ${m.bookId === cur.bookId ? 'selected' : ''}>《${escapeHtml(m.bookTitle || '未命名小说')}》</option>`)
    .join('');
}

function updateTopNavStatusIndicators(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const ctx = getSTContext();
  const settings = getSettings();
  const route = describeTaskRoute(ctx, settings, 'continue');
  const preset = describePresetBridgeStatus(ctx, settings);

  const dot = document.getElementById('ns-router-dot');
  const text = document.getElementById('ns-route-status-text');
  if (dot) dot.className = preset.active || route.mode !== 'main' ? 'ns-dot ns-dot-active' : 'ns-dot';
  if (text) {
    const rLabel = route.mode === 'main' ? '主连接' : (route.profile?.name || '配置档').slice(0, 10);
    text.textContent = `${rLabel} · ${preset.active ? preset.label : '内置兜底'}`;
  }

  const onboardEl = document.getElementById('ns-onboarding-strip');
  if (onboardEl) {
    const isFresh = book.chapters.length === 1 && getBookTotalWordsFast(book) === 0 && !runtimeState.zenMode;
    onboardEl.classList.toggle('ns-hidden', !isFresh);
  }

  const forkPill = document.getElementById('ns-fork-origin-pill');
  if (forkPill) {
    const hasFork = Boolean(book.forkOrigin?.sourceBookTitle);
    forkPill.classList.toggle('ns-hidden', !hasFork);
    if (hasFork) {
      forkPill.title = `魔改分叉自《${book.forkOrigin.sourceBookTitle}》第${book.forkOrigin.forkChapterIndex || 1}章：${book.forkOrigin.divergencePremise || ''}`;
    }
  }

  const pendingDot = document.getElementById('ns-ingest-pending-dot');
  if (pendingDot) {
    const hasPendingPool = (book.ingestPool || []).length > 0;
    const unIngestedMulti =
      book.chapters.length >= 2 &&
      book.chapters.filter((c) => getChapterWordsFast(c) >= 60 && (!c.summary?.trim() || !c.outline?.trim())).length > 0;
    pendingDot.classList.toggle('ns-hidden', !(hasPendingPool || unIngestedMulti));
  }
}

function renderSceneDirectorChips(book = getCurrentBook()) {
  const sd = runtimeState.sceneDirector;
  const cards = Array.isArray(book.characterCards) ? book.characterCards : [];
  const validIds = new Set(cards.map((c) => c.id));
  sd.selectedCharacterIds = (sd.selectedCharacterIds || []).filter((id) => validIds.has(id));

  const castWrap = document.getElementById('ns-director-cast-chips');
  if (castWrap) {
    castWrap.innerHTML = cards.length
      ? cards
          .slice(0, 14)
          .map((c) => {
            const active = sd.selectedCharacterIds.includes(c.id);
            return `<button type="button" class="ns-dir-chip ${active ? 'ns-active' : ''}" data-cast-id="${escapeHtml(c.id)}" title="${escapeHtml(c.state || c.role || '')}">${escapeHtml(c.name)}</button>`;
          })
          .join('')
      : '<span style="font-size:11.5px; color:var(--ns-text-muted);">暂无角色卡（运行全书拆书或在右栏故事圣经添加后即可一键点选）</span>';
    castWrap.querySelectorAll('[data-cast-id]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const cid = btn.dataset.castId;
        const idx = sd.selectedCharacterIds.indexOf(cid);
        if (idx === -1) sd.selectedCharacterIds.push(cid);
        else sd.selectedCharacterIds.splice(idx, 1);
        renderSceneDirectorChips(book);
      })
    );
  }

  const toneWrap = document.getElementById('ns-director-tone-chips');
  if (toneWrap) {
    toneWrap.innerHTML = SCENE_TONE_PRESETS.map((t) => {
      const active = (sd.toneTags || []).includes(t);
      return `<button type="button" class="ns-dir-chip ${active ? 'ns-active' : ''}" data-tone-tag="${escapeHtml(t)}">${escapeHtml(t)}</button>`;
    }).join('');
    toneWrap.querySelectorAll('[data-tone-tag]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const tag = btn.dataset.toneTag;
        const idx = sd.toneTags.indexOf(tag);
        if (idx === -1) sd.toneTags.push(tag);
        else sd.toneTags.splice(idx, 1);
        renderSceneDirectorChips(book);
      })
    );
  }

  const countBadge = document.getElementById('ns-director-active-count');
  const totalSelected = sd.selectedCharacterIds.length + sd.toneTags.length;
  if (countBadge) {
    countBadge.textContent = String(totalSelected);
    countBadge.classList.toggle('ns-hidden', totalSelected === 0);
  }
  document.getElementById('ns-toggle-director-chips-btn')?.classList.toggle('ns-active', sd.open || totalSelected > 0);
  document.getElementById('ns-scene-director-tray')?.classList.toggle('ns-hidden', !sd.open);
}

function updateWordStatsUI(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const badge = document.getElementById('ns-stats-badge');
  if (badge) {
    badge.textContent = `本章 ${getChapterWordsFast(chapter).toLocaleString('zh-CN')} 字 · 全书 ${formatWordCount(getBookTotalWordsFast(book))}`;
  }
  updateTopNavStatusIndicators(book, chapter);
}

function updateCommandDockModeUI() {
  if (runtimeState.selection.text?.trim()) showFloatRewriteBar();
  else hideFloatRewriteBar();
}

/* ---------------- 左侧目录与全书查找替换 ---------------- */

function renderChapterList(book = getCurrentBook()) {
  const listEl = document.getElementById('ns-chapter-list');
  const countEl = document.getElementById('ns-chapter-count-label');
  if (!listEl) return;

  const prevScroll = listEl.scrollTop;
  const active = getActiveChapter(book);
  if (countEl) countEl.textContent = `${book.volumes.length}卷 · ${book.chapters.length}章`;

  const byVol = new Map();
  for (const ch of book.chapters) {
    let arr = byVol.get(ch.volumeId);
    if (!arr) {
      arr = [];
      byVol.set(ch.volumeId, arr);
    }
    arr.push(ch);
  }

  listEl.innerHTML = book.volumes
    .map((vol) => {
      const chs = byVol.get(vol.id) || [];
      return `
        <div class="ns-volume-group" data-vol-id="${escapeHtml(vol.id)}">
          <div class="ns-volume-header" data-vol-id="${escapeHtml(vol.id)}">
            <div class="ns-volume-title-wrap">
              ${iconSvg(vol.collapsed ? 'chevronRight' : 'chevronDown', true)}
              <span>${escapeHtml(vol.title)}</span>
              <span style="color:var(--ns-text-muted); font-weight:400;">(${chs.length})</span>
            </div>
            <div class="ns-vol-hover-actions">
              <button class="ns-icon-btn" type="button" data-vol-action="archive" title="合成本卷宏观归档">归档</button>
              <button class="ns-icon-btn" type="button" data-vol-action="add_ch" title="本卷新建章">${iconSvg('plus', true)}</button>
              <button class="ns-icon-btn" type="button" data-vol-action="rename" title="改卷名">改</button>
              ${book.volumes.length > 1 ? `<button class="ns-icon-btn" type="button" data-vol-action="delete" title="删卷">${iconSvg('trash', true)}</button>` : ''}
            </div>
          </div>
          <div class="ns-volume-children ${vol.collapsed ? 'ns-hidden' : ''}">
            ${chs
              .map(
                (ch) => `
              <div class="ns-chapter-item ${ch.id === active.id ? 'ns-active' : ''}" data-chapter-id="${escapeHtml(ch.id)}">
                <div class="ns-chapter-item-top">
                  <span class="ns-chapter-item-title">${escapeHtml(ch.title)}</span>
                  <div class="ns-chapter-item-actions">
                    <button class="ns-icon-btn" type="button" data-action="fork" title="从此章创建魔改分叉新书">${iconSvg('gitBranch', true)}</button>
                    <button class="ns-icon-btn" type="button" data-action="up" title="上移">${iconSvg('arrowUp', true)}</button>
                    <button class="ns-icon-btn" type="button" data-action="down" title="下移">${iconSvg('arrowDown', true)}</button>
                    <button class="ns-icon-btn" type="button" data-action="delete" title="删除">${iconSvg('trash', true)}</button>
                  </div>
                </div>
                <div class="ns-chapter-item-meta">
                  <span class="ns-ch-words-span">${getChapterWordsFast(ch).toLocaleString('zh-CN')} 字</span>
                  ${ch.summary?.trim() ? '<span class="ns-dot ns-dot-active" title="已有记忆摘要"></span>' : ''}
                </div>
              </div>
            `
              )
              .join('')}
          </div>
        </div>
      `;
    })
    .join('');

  listEl.scrollTop = prevScroll;
}

function toggleBookSearchDrawer(forceState) {
  const panel = document.getElementById('ns-book-search-panel');
  const btn = document.getElementById('ns-toggle-book-search-btn');
  if (!panel) return;
  if (forceState === true) {
    if (runtimeState.zenMode) toggleZenMode(false);
    if (runtimeState.sidebarCollapsed) {
      runtimeState.sidebarCollapsed = false;
      document.getElementById('ns-sidebar')?.classList.remove('ns-collapsed');
    }
  }
  const next = typeof forceState === 'boolean' ? forceState : !runtimeState.showBookSearch;
  runtimeState.showBookSearch = next;
  panel.classList.toggle('ns-hidden', !next);
  btn?.classList.toggle('ns-active', next);
  if (next) {
    const inp = document.getElementById('ns-book-search-input');
    inp?.focus();
    inp?.select();
    renderBookSearchResults();
  }
}

function renderBookSearchResults() {
  const inp = document.getElementById('ns-book-search-input');
  const scopeSel = document.getElementById('ns-book-search-scope');
  const statsEl = document.getElementById('ns-book-search-stats');
  const resultsEl = document.getElementById('ns-book-search-results');
  if (!resultsEl || !statsEl) return;

  const query = (inp?.value ?? '').trim();
  const fieldScope = scopeSel?.value || 'all';
  if (!query) {
    statsEl.textContent = '输入关键词检索';
    resultsEl.innerHTML = '';
    return;
  }

  const res = searchAcrossBook(getCurrentBook(), query, { fieldScope, maxSnippetsPerField: 4 });
  statsEl.textContent = res.totalHits ? `${res.totalHits} 处 · ${res.matchedChapterCount} 章` : '无匹配';
  if (!res.results.length) {
    resultsEl.innerHTML = `<div style="font-size:11.5px; color:var(--ns-text-muted); padding:8px; text-align:center;">未找到「${escapeHtml(query)}」</div>`;
    return;
  }

  resultsEl.innerHTML = res.results
    .map(
      (g) => `
      <div class="ns-search-res-card">
        <div class="ns-row-between" style="font-size:11px;">
          <strong style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(g.chapterTitle)}</strong>
          <span class="ns-pill-tag">${escapeHtml(g.fieldLabel)} ${g.fieldHits}</span>
        </div>
        ${g.matches
          .map(
            (m) => `
          <button type="button" class="ns-search-snippet-btn" data-chid="${escapeHtml(g.chapterId)}" data-field="${escapeHtml(g.field)}" data-offset="${m.offset}" data-len="${m.length}">
            ${escapeHtml(m.prefixEllipsis)}${escapeHtml(m.before)}<mark class="ns-search-hit">${escapeHtml(m.match)}</mark>${escapeHtml(m.after)}${escapeHtml(m.suffixEllipsis)}
          </button>
        `
          )
          .join('')}
      </div>
    `
    )
    .join('');

  resultsEl.querySelectorAll('.ns-search-snippet-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const chId = btn.dataset.chid;
      const field = btn.dataset.field;
      const offset = Number(btn.dataset.offset) || 0;
      const len = Number(btn.dataset.len) || 0;
      switchActiveChapter(chId);
      const target =
        field === 'content'
          ? document.getElementById('ns-editor-textarea')
          : field === 'title'
          ? document.getElementById('ns-chapter-title-input')
          : field === 'outline'
          ? document.getElementById('ns-chapter-outline')
          : document.getElementById('ns-chapter-summary');
      if (target) {
        target.focus();
        target.setSelectionRange(offset, offset + len);
        if (target.tagName === 'TEXTAREA' && target.value.length) {
          target.scrollTop = Math.max(0, Math.floor(target.scrollHeight * (offset / target.value.length) - 120));
        }
      }
    })
  );
}

async function handleQuickFindReplace(allBook = false) {
  const findStr = (document.getElementById('ns-book-search-input')?.value || '').trim();
  const repStr = document.getElementById('ns-book-replace-input')?.value ?? '';
  if (!findStr) return notify('warning', '请先输入要查找的词');
  if (findStr === repStr) return notify('info', '查找词与替换词相同');

  const book = getCurrentBook();
  const activeCh = getActiveChapter(book);
  const targets = allBook ? book.chapters : [activeCh];
  if (allBook && !globalThis.confirm(`确定将全书所有章节正文中的「${findStr}」替换为「${repStr}」吗？（替换前自动存快照）`)) return;

  if (allBook) await createSafetySnapshotNow(`全书替换「${findStr}→${repStr}」前快照`);
  pushUndoSnapshot(activeCh);

  let total = 0;
  let touched = 0;
  const rules = [{ id: 'quick_rep', canonical: repStr, variants: [findStr], aliasesAllowed: [] }];
  for (const ch of targets) {
    const r = replaceVariantsSafely(ch.content || '', rules, repStr ? [repStr] : []);
    if (r.replacedCount > 0) {
      ch.content = r.text;
      ch.updatedAt = Date.now();
      total += r.replacedCount;
      touched++;
    }
  }
  if (!total) return notify('info', '未发现可替换的匹配处');
  recomputeBookWordCache(book);
  saveCurrentBookDebounced();
  await renderStudioAll();
  renderBookSearchResults();
  notify('success', `已替换 ${total} 处（涉及 ${touched} 章）`);
}

/* ---------------- 右栏：本章节拍（Beats）与故事圣经（Story Bible） ---------------- */

function switchRightPanelTab(tab = 'beats') {
  runtimeState.rightPanelTab = tab === 'bible' ? 'bible' : 'beats';
  const isBeats = runtimeState.rightPanelTab === 'beats';
  document.getElementById('ns-rtab-beats')?.classList.toggle('ns-active', isBeats);
  document.getElementById('ns-rtab-bible')?.classList.toggle('ns-active', !isBeats);
  document.getElementById('ns-rpane-beats')?.classList.toggle('ns-hidden', !isBeats);
  document.getElementById('ns-rpane-bible')?.classList.toggle('ns-hidden', isBeats);
}

function renderBeatsList(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const listEl = document.getElementById('ns-beats-list');
  if (!listEl) return;
  if (!Array.isArray(chapter.beats)) chapter.beats = [];

  if (!chapter.beats.length) {
    listEl.innerHTML =
      '<div class="ns-empty-box">暂无场景节拍。<br/>写两句本章细纲后点上方「AI拆节拍」，或点「+ 一拍」手动规划，写完每一拍自动打勾防跑偏。</div>';
    return;
  }

  listEl.innerHTML = chapter.beats
    .map(
      (b, idx) => `
      <div class="ns-beat-card ${b.done ? 'ns-beat-done' : ''} ${runtimeState.activeBeatId === b.id ? 'ns-beat-active' : ''}" data-bid="${escapeHtml(b.id)}">
        <div class="ns-row-between" style="gap:6px;">
          <label class="ns-inline-check" style="font-size:11.5px; color:var(--ns-text-muted);">
            <input type="checkbox" class="ns-beat-done-cb" data-bid="${escapeHtml(b.id)}" ${b.done ? 'checked' : ''} />
            <span>第 ${idx + 1} 拍</span>
          </label>
          <div style="display:flex; gap:4px; align-items:center;">
            <button class="ns-btn ns-btn-subtle ns-btn-xs ns-beat-write-btn" type="button" data-bid="${escapeHtml(b.id)}" title="以这一拍为指令直接续写正文">写这一拍</button>
            <button class="ns-icon-btn ns-beat-del-btn" type="button" data-bid="${escapeHtml(b.id)}">${iconSvg('close', true)}</button>
          </div>
        </div>
        <textarea class="ns-beat-textarea" rows="2" data-bid="${escapeHtml(b.id)}" placeholder="描述这一拍要发生的核心动作、冲突或信息...">${escapeHtml(b.text)}</textarea>
      </div>
    `
    )
    .join('');

  listEl.querySelectorAll('.ns-beat-done-cb').forEach((cb) =>
    cb.addEventListener('change', () => {
      const b = chapter.beats.find((x) => x.id === cb.dataset.bid);
      if (b) {
        b.done = cb.checked;
        saveCurrentBookDebounced();
        renderBeatsList(book, chapter);
      }
    })
  );
  listEl.querySelectorAll('.ns-beat-textarea').forEach((ta) =>
    ta.addEventListener('input', () => {
      const b = chapter.beats.find((x) => x.id === ta.dataset.bid);
      if (b) {
        b.text = ta.value;
        saveCurrentBookDebounced();
      }
    })
  );
  listEl.querySelectorAll('.ns-beat-del-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const i = chapter.beats.findIndex((x) => x.id === btn.dataset.bid);
      if (i !== -1) {
        chapter.beats.splice(i, 1);
        if (runtimeState.activeBeatId === btn.dataset.bid) runtimeState.activeBeatId = '';
        saveCurrentBookDebounced();
        renderBeatsList(book, chapter);
      }
    })
  );
  listEl.querySelectorAll('.ns-beat-write-btn').forEach((btn) =>
    btn.addEventListener('click', () => {
      const b = chapter.beats.find((x) => x.id === btn.dataset.bid);
      if (!b || !b.text.trim()) return notify('warning', '请先填写这一拍的情节内容');
      runtimeState.activeBeatId = b.id;
      chapter.nextBeat = b.text.trim();
      const inp = document.getElementById('ns-next-beat');
      if (inp) inp.value = chapter.nextBeat;
      renderBeatsList(book, chapter);
      if (isMobileViewport()) closeMobileDrawers();
      handleRunContinuation(false);
    })
  );
}

function renderStoryBiblePanel(book = getCurrentBook(), chapter = getActiveChapter(book)) {
  const autoCb = document.getElementById('ns-auto-bible-cb');
  if (autoCb) autoCb.checked = getSettings().autoSilentStoryBible !== false;

  const charList = document.getElementById('ns-char-cards-list');
  if (charList) {
    const cards = Array.isArray(book.characterCards) ? book.characterCards : [];
    charList.innerHTML = cards.length
      ? cards
          .map(
            (c) => `
          <div class="ns-char-card" data-cid="${escapeHtml(c.id)}">
            <div class="ns-row-between" style="gap:6px;">
              <input class="ns-char-name-inp" type="text" data-cid="${escapeHtml(c.id)}" value="${escapeHtml(c.name)}" placeholder="角色名" />
              <input class="ns-char-role-inp" type="text" data-cid="${escapeHtml(c.id)}" value="${escapeHtml(c.role)}" placeholder="定位" />
              <button class="ns-icon-btn ns-char-del-btn" type="button" data-cid="${escapeHtml(c.id)}">${iconSvg('close', true)}</button>
            </div>
            <input class="ns-char-state-inp" type="text" data-cid="${escapeHtml(c.id)}" value="${escapeHtml(c.state)}" placeholder="当下位置、伤势、情绪或目标..." />
            <input class="ns-char-rel-inp" type="text" data-cid="${escapeHtml(c.id)}" value="${escapeHtml(c.relations)}" placeholder="关键关系变化（可选）..." />
          </div>
        `
          )
          .join('')
      : '<div class="ns-empty-box" style="padding:10px;">写完正文后自动提炼登场角色状态卡，也可点右上「+ 加角色」。</div>';

    const findC = (cid) => (book.characterCards || []).find((x) => x.id === cid);
    charList.querySelectorAll('.ns-char-name-inp').forEach((el) =>
      el.addEventListener('input', () => {
        const c = findC(el.dataset.cid);
        if (c) {
          c.name = el.value;
          saveCurrentBookDebounced();
          renderSceneDirectorChips(book);
        }
      })
    );
    charList.querySelectorAll('.ns-char-role-inp').forEach((el) =>
      el.addEventListener('input', () => {
        const c = findC(el.dataset.cid);
        if (c) {
          c.role = el.value;
          saveCurrentBookDebounced();
        }
      })
    );
    charList.querySelectorAll('.ns-char-state-inp').forEach((el) =>
      el.addEventListener('input', () => {
        const c = findC(el.dataset.cid);
        if (c) {
          c.state = el.value;
          saveCurrentBookDebounced();
        }
      })
    );
    charList.querySelectorAll('.ns-char-rel-inp').forEach((el) =>
      el.addEventListener('input', () => {
        const c = findC(el.dataset.cid);
        if (c) {
          c.relations = el.value;
          saveCurrentBookDebounced();
        }
      })
    );
    charList.querySelectorAll('.ns-char-del-btn').forEach((el) =>
      el.addEventListener('click', () => {
        const idx = (book.characterCards || []).findIndex((x) => x.id === el.dataset.cid);
        if (idx !== -1) {
          book.characterCards.splice(idx, 1);
          saveCurrentBookDebounced();
          renderStoryBiblePanel(book, chapter);
          renderSceneDirectorChips(book);
        }
      })
    );
  }

  const thrList = document.getElementById('ns-bible-threads-list');
  if (thrList) {
    const info = collectPlotThreadsPromptBlock(book, chapter.id, true);
    const activeThreads = info.visibleThreads;
    thrList.innerHTML = activeThreads.length
      ? activeThreads
          .slice(0, 15)
          .map((t) => {
            const isAdv = t.injectMode === 'advance';
            return `
              <div class="ns-bible-thread-row ${isAdv ? 'ns-thread-adv' : ''}">
                <div class="ns-row-between" style="gap:4px;">
                  <strong style="font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(t.title)}</strong>
                  <div style="display:flex; gap:4px; flex-shrink:0;">
                    <button class="ns-text-link ns-thr-mode-btn" type="button" data-tid="${escapeHtml(t.id)}" style="color:${isAdv ? 'var(--ns-gold)' : ''};">${isAdv ? '本段推进' : '保温'}</button>
                    <button class="ns-text-link ns-thr-res-btn" type="button" data-tid="${escapeHtml(t.id)}">回收</button>
                  </div>
                </div>
                ${t.latestNote ? `<div style="font-size:11px; color:var(--ns-text-muted); line-height:1.45;">${escapeHtml(t.latestNote)}</div>` : ''}
              </div>
            `;
          })
          .join('')
      : '<div class="ns-empty-box" style="padding:10px;">暂无未解悬念线索。</div>';

    thrList.querySelectorAll('.ns-thr-mode-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        const t = (book.plotThreads || []).find((x) => x.id === btn.dataset.tid);
        if (t) {
          t.injectMode = t.injectMode === 'advance' ? 'guard' : 'advance';
          saveCurrentBookDebounced();
          renderStoryBiblePanel(book, chapter);
        }
      })
    );
    thrList.querySelectorAll('.ns-thr-res-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        const t = (book.plotThreads || []).find((x) => x.id === btn.dataset.tid);
        if (t) {
          t.status = 'resolved';
          t.resolvedChapterTitle = chapter.title;
          saveCurrentBookDebounced();
          renderStoryBiblePanel(book, chapter);
        }
      })
    );
  }
}

/* ---------------- 卡文 3 走向 / 拆解节拍 / 后台静默更新故事圣经 ---------------- */

async function handleGeneratePlotBranches() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const route = describeTaskRoute(getSTContext(), getSettings(), 'branches');

  setGeneratingUI(true, `[${route.badgeText}] 正在构思 3 个差异化剧情走向...`);
  try {
    const req = buildPlotBranchesRequest(book, chapter);
    const raw = await callTavernLLM(req, 'branches');
    const branches = parsePlotBranchesResult(raw);
    runtimeState.plotBranches = branches;
    renderPlotBranchesTray();
  } catch (err) {
    notify('error', `构思剧情走向失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

function renderPlotBranchesTray() {
  const tray = document.getElementById('ns-branches-tray');
  const grid = document.getElementById('ns-branches-grid');
  if (!tray || !grid) return;

  const list = runtimeState.plotBranches || [];
  if (!list.length) {
    tray.classList.add('ns-hidden');
    return;
  }

  grid.innerHTML = list
    .map(
      (b, idx) => `
      <div class="ns-branch-card" data-bridx="${idx}">
        <div class="ns-row-between">
          <span class="ns-pill-tag ns-pill-gold">${escapeHtml(b.tag)}</span>
          <button class="ns-text-link ns-branch-go-btn" type="button" data-bridx="${idx}">直接开写 →</button>
        </div>
        <div class="ns-branch-title">${escapeHtml(b.title)}</div>
        <div class="ns-branch-desc">${escapeHtml(b.summary || b.instruction)}</div>
      </div>
    `
    )
    .join('');

  grid.querySelectorAll('.ns-branch-card').forEach((card) =>
    card.addEventListener('click', (e) => {
      if (e.target.closest('.ns-branch-go-btn')) return;
      const item = list[Number(card.dataset.bridx)];
      if (!item) return;
      const ch = getActiveChapter();
      ch.nextBeat = item.instruction;
      const inp = document.getElementById('ns-next-beat');
      if (inp) {
        inp.value = item.instruction;
        inp.focus();
      }
      saveCurrentBookDebounced();
    })
  );
  grid.querySelectorAll('.ns-branch-go-btn').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = list[Number(btn.dataset.bridx)];
      if (!item) return;
      const ch = getActiveChapter();
      ch.nextBeat = item.instruction;
      const inp = document.getElementById('ns-next-beat');
      if (inp) inp.value = item.instruction;
      tray.classList.add('ns-hidden');
      handleRunContinuation(false);
    })
  );

  tray.classList.remove('ns-hidden');
}

async function handleGenerateChapterBeats() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  if (!chapter.outline?.trim() && getChapterWordsFast(chapter) < 50 && !book.globalSynopsis?.trim()) {
    return notify('warning', '请先在上方填写几句本章细纲（或全书总纲），再让 AI 拆解节拍');
  }
  const route = describeTaskRoute(getSTContext(), getSettings(), 'beats');
  setGeneratingUI(true, `[${route.badgeText}] 正在拆解本章场景节拍...`);
  try {
    const req = buildChapterBeatsRequest(book, chapter);
    const raw = await callTavernLLM(req, 'beats');
    const newBeats = parseChapterBeatsResult(raw, uid);
    chapter.beats = [...(chapter.beats || []).filter((b) => b.done), ...newBeats];
    saveCurrentBookDebounced();
    renderBeatsList(book, chapter);
    notify('success', `已生成 ${newBeats.length} 个场景节拍，点「写这一拍」即可逐拍推进`);
  } catch (err) {
    notify('error', `拆解节拍失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

const lastSilentBibleWordMark = new Map();

async function runStoryBibleUpdate(chapterId = null, manual = false) {
  const book = getCurrentBook();
  const targetBookId = book.bookId;
  const chapter = chapterId ? book.chapters.find((c) => c.id === chapterId) : getActiveChapter(book);
  if (!chapter) return;

  const words = getChapterWordsFast(chapter);
  if (words < 80) {
    if (manual) notify('warning', '当前章正文不足 80 字，暂无需更新故事圣经');
    return;
  }

  if (!manual) {
    if (getSettings().autoSilentStoryBible === false) return;
    if (runtimeState.isGenerating || runtimeState.silentBibleBusy) return;
    const prevMark = lastSilentBibleWordMark.get(chapter.id) || 0;
    if (chapter.summary?.trim() && Math.abs(words - prevMark) < 280) return;
    const ctx = getSTContext();
    if (typeof ctx?.isGenerating === 'function' && ctx.isGenerating()) return;
  } else if (runtimeState.isGenerating || runtimeState.silentBibleBusy) {
    return;
  }

  runtimeState.silentBibleBusy = true;
  if (manual) setGeneratingUI(true, '正在更新本章摘要、角色状态卡与线索...');
  else showSilentBiblePill('静默同步故事圣经…');

  try {
    const req = buildSilentStoryBibleUpdateRequest(book, chapter, getSettings().summaryDetailLevel);
    const raw = await callTavernLLM(req, 'summary');
    const parsed = parseSilentStoryBibleUpdateResult(raw);
    const stats = applySilentStoryBibleUpdate(book, chapter, parsed, uid);
    lastSilentBibleWordMark.set(chapter.id, words);

    const stillCurrentBook = getCurrentBook()?.bookId === targetBookId;
    if (stillCurrentBook) {
      saveCurrentBookDebounced();
      if (chapter.id === getActiveChapter(book).id) {
        const sumEl = document.getElementById('ns-chapter-summary');
        if (sumEl) sumEl.value = chapter.summary || '';
        renderStoryBiblePanel(book, chapter);
      }
      renderChapterList(book);
      if (manual) {
        notify('success', `故事圣经已更新：角色 ${stats.charactersUpdated} 张 · 新线索 ${stats.threadsAdded} 条`);
      } else {
        showSilentBiblePill(`圣经已同步 (${stats.charactersUpdated}角色)`, 2800);
      }
    } else {
      // 用户在后台提炼期间已切换至另一本书：直接静默落盘原书，绝不污染当前书的界面与目录
      await dbSaveBook(book);
      showSilentBiblePill('');
    }
  } catch (err) {
    if (manual) notify('error', `更新故事圣经失败：${err.message}`);
    else showSilentBiblePill('');
  } finally {
    runtimeState.silentBibleBusy = false;
    if (manual) setGeneratingUI(false, '');
  }
}

/* ---------------- 流式多候选审阅抽屉（支持续写 / 改写 / 光标插写 + 行内 Diff） ---------------- */

let streamRafId = null;
let streamPendingScroll = false;
let streamUserScrolledUp = false;
let isProgrammaticReviewScroll = false;
let lastRenderedProseKey = '';
let lastRenderedContextLeadKey = '';

function getActiveReviewScrollContainer() {
  const proseView = document.getElementById('ns-review-prose-view');
  const bodyScroll = document.getElementById('ns-review-body-scroll');
  const ta = document.getElementById('ns-review-new-text');
  if (proseView && !proseView.classList.contains('ns-hidden')) return bodyScroll;
  if (isMobileViewport() || runtimeState.review.expanded) return bodyScroll;
  return ta || bodyScroll;
}

function updateReviewJumpBottomUI() {
  const btn = document.getElementById('ns-review-scroll-bottom-btn');
  if (!btn) return;
  const show = Boolean(runtimeState.review.active && runtimeState.review.isStreaming && streamUserScrolledUp);
  btn.classList.toggle('ns-hidden', !show);
}

function scrollReviewToBottom(smooth = false) {
  const scroller = getActiveReviewScrollContainer();
  if (!scroller) return;
  isProgrammaticReviewScroll = true;
  if (smooth && typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  } else {
    scroller.scrollTop = scroller.scrollHeight;
  }
  setTimeout(() => {
    isProgrammaticReviewScroll = false;
  }, smooth ? 320 : 40);
}

function handleReviewScrollCheck(el) {
  if (!el || isProgrammaticReviewScroll || !runtimeState.review.active) return;
  const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  const scrolledUp = distFromBottom > 60;
  if (scrolledUp !== streamUserScrolledUp) {
    streamUserScrolledUp = scrolledUp;
    updateReviewJumpBottomUI();
  }
}

function splitProseParagraphs(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

function buildReviewProseHtml(text, isStreaming, thinkingActive, thinkingChars, selectedParaIdx = -1) {
  const raw = String(text || '');
  if (isStreaming && !raw.trim()) {
    const msg = thinkingActive
      ? `模型正在构思剧情与人物细节（已思考 ${thinkingChars || 0} 字）…`
      : '正在连接模型并生成正文，请稍候…';
    return `<div class="ns-review-thinking-box"><span class="ns-dot ns-dot-pulse"></span><span>${escapeHtml(msg)}</span></div>`;
  }
  if (!raw.trim()) {
    return '<div class="ns-review-empty-hint">暂无预览内容</div>';
  }
  const paragraphs = splitProseParagraphs(raw);
  if (!paragraphs.length) {
    return '<div class="ns-review-empty-hint">暂无预览内容</div>';
  }
  const caret = isStreaming ? '<span class="ns-stream-caret" aria-hidden="true"></span>' : '';
  const canPickCutoff = !isStreaming && paragraphs.length >= 2;
  const html = paragraphs
    .map((p, i) => {
      const isSelected = canPickCutoff && selectedParaIdx === i;
      const isDimmed = canPickCutoff && selectedParaIdx >= 0 && i > selectedParaIdx;
      const cls = [
        'ns-review-para',
        canPickCutoff ? 'ns-review-para-pickable' : '',
        isSelected ? 'ns-para-selected' : '',
        isDimmed ? 'ns-para-dimmed' : '',
      ]
        .filter(Boolean)
        .join(' ');
      let bar = '';
      if (isSelected) {
        const prefixText = paragraphs.slice(0, i + 1).join('\n\n');
        const prefixWords = countWords(prefixText);
        bar = `
          <div class="ns-review-para-bar" data-para-bar="${i}">
            <span class="ns-review-para-hint">前 ${i + 1}/${paragraphs.length} 段 · ${prefixWords} 字</span>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              ${i < paragraphs.length - 1 ? `<button type="button" class="ns-btn ns-btn-subtle ns-btn-xs ns-para-trim-btn" data-para-idx="${i}">删去后续段落</button>` : ''}
              <button type="button" class="ns-btn ns-btn-success ns-btn-xs ns-para-accept-btn" data-para-idx="${i}">仅采纳至此段</button>
            </div>
          </div>
        `;
      }
      return `<p class="${cls}" data-para-idx="${i}">${escapeHtml(p)}${i === paragraphs.length - 1 ? caret : ''}</p>${bar}`;
    })
    .join('');

  if (canPickCutoff && selectedParaIdx < 0) {
    return `${html}<div class="ns-review-cutoff-tip">轻点任意段落可截断后续内容或仅采纳前半段</div>`;
  }
  return html;
}

function persistActiveReviewDraft() {
  const rev = runtimeState.review;
  const book = getCurrentBook();
  if (!book?.bookId || !rev.active || rev.isStreaming) return;
  savePendingReviewDraft(book.bookId, rev);
}

function restorePendingReviewDraftIfMatches(book = getCurrentBook()) {
  if (!book?.bookId || runtimeState.review.active || runtimeState.isGenerating) return false;
  const draft = loadPendingReviewDraft(book.bookId);
  if (!draft) return false;
  const targetCh = book.chapters.find((c) => c.id === draft.chapterId);
  if (!targetCh) {
    clearPendingReviewDraft();
    return false;
  }
  if (runtimeState.activeChapterId !== targetCh.id) {
    runtimeState.activeChapterId = targetCh.id;
    book.activeChapterId = targetCh.id;
  }
  const rev = runtimeState.review;
  rev.active = true;
  rev.isStreaming = false;
  rev.mode = draft.mode || 'continue';
  rev.chapterId = targetCh.id;
  rev.rangeStart = Number(draft.rangeStart) || 0;
  rev.rangeEnd = Number(draft.rangeEnd) || 0;
  rev.insertCursorPos = draft.insertCursorPos ?? null;
  rev.originalText = String(draft.originalText || '');
  rev.lastInstruction = String(draft.lastInstruction || '');
  rev.candidates = draft.candidates;
  rev.activeCandidateIdx = Math.max(0, Math.min(Number(draft.activeCandidateIdx) || 0, rev.candidates.length - 1));
  rev.comparePrevCandidate = false;
  rev.showInlineDiff = rev.mode === 'rewrite';
  rev.expanded = isMobileViewport();
  rev.editMode = !isMobileViewport();
  rev.userToggledEditMode = false;
  rev.selectedParaIdx = -1;
  rev.refineOpen = false;
  lastRenderedProseKey = '';
  lastRenderedContextLeadKey = '';
  renderReviewDrawerUI();
  notify('info', `已自动恢复上次未采纳的续写草稿（${rev.candidates.length} 版）`);
  return true;
}

async function applyReviewParagraphCutoff(paraIdx, acceptImmediately = false) {
  const rev = runtimeState.review;
  if (!rev.active || rev.isStreaming) return;
  const cur = rev.candidates[rev.activeCandidateIdx];
  if (!cur) return;
  const paragraphs = splitProseParagraphs(cur.text);
  if (paraIdx < 0 || paraIdx >= paragraphs.length) return;
  const trimmed = paragraphs.slice(0, paraIdx + 1).join('\n\n');
  cur.text = trimmed;
  rev.generatedText = trimmed;
  rev.selectedParaIdx = -1;
  const ta = document.getElementById('ns-review-new-text');
  if (ta) ta.value = trimmed;
  lastRenderedProseKey = '';
  if (acceptImmediately) {
    await handleAcceptReview();
    return;
  }
  persistActiveReviewDraft();
  renderReviewDrawerUI();
  notify('success', `已截断保留前 ${paraIdx + 1} 段（${countWords(trimmed)} 字）`);
}

function scheduleStreamReviewRender(autoScroll = false) {
  if (autoScroll) streamPendingScroll = true;
  if (streamRafId !== null) return;
  const sched = typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame : (cb) => setTimeout(cb, 16);
  streamRafId = sched(() => {
    streamRafId = null;
    renderReviewDrawerUI();
    if (streamPendingScroll) {
      streamPendingScroll = false;
      if (!streamUserScrolledUp) {
        scrollReviewToBottom(false);
      } else {
        updateReviewJumpBottomUI();
      }
    }
  });
}

function cancelPendingStreamRender() {
  if (streamRafId !== null) {
    if (typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(streamRafId);
    else clearTimeout(streamRafId);
    streamRafId = null;
  }
  streamPendingScroll = false;
}

function syncCurrentReviewTextareaToCandidate() {
  const rev = runtimeState.review;
  if (!rev.active || rev.isStreaming) return;
  const cur = rev.candidates[rev.activeCandidateIdx];
  const ta = document.getElementById('ns-review-new-text');
  if (cur && ta) {
    cur.text = ta.value;
    rev.generatedText = cur.text;
    persistActiveReviewDraft();
  }
}

function renderReviewDrawerUI() {
  const rev = runtimeState.review;
  const drawer = document.getElementById('ns-review-drawer');
  const stageEl = document.querySelector('.ns-editor-stage');
  const titleEl = document.getElementById('ns-review-title');
  const streamDot = document.getElementById('ns-review-stream-dot');
  const candBar = document.getElementById('ns-review-cand-bar');
  const colsEl = document.getElementById('ns-review-columns');
  const origCol = document.getElementById('ns-review-orig-col');
  const origLabel = document.getElementById('ns-review-orig-label');
  const origTextEl = document.getElementById('ns-review-orig-text');
  const diffToggleBtn = document.getElementById('ns-review-diff-toggle-btn');
  const diffViewEl = document.getElementById('ns-review-diff-view');
  const diffStatsEl = document.getElementById('ns-review-diff-stats');
  const newLabelRow = document.getElementById('ns-review-new-label-row');
  const contextLeadEl = document.getElementById('ns-review-context-lead');
  const proseViewEl = document.getElementById('ns-review-prose-view');
  const newTextEl = document.getElementById('ns-review-new-text');
  const editToggleBtn = document.getElementById('ns-review-edit-toggle-btn');
  const expandBtn = document.getElementById('ns-review-expand-btn');
  const refineBar = document.getElementById('ns-review-refine-bar');
  const refineToggleBtn = document.getElementById('ns-review-refine-toggle-btn');
  const acceptBtn = document.getElementById('ns-review-accept-btn');
  const retryBtn = document.getElementById('ns-review-retry-btn');
  const strictRetryBtn = document.getElementById('ns-review-strict-retry-btn');
  const abortBtn = document.getElementById('ns-review-abort-btn');
  const discardBtn = document.getElementById('ns-review-discard-btn');
  if (!drawer || !newTextEl || !titleEl) return;

  if (!rev.active) {
    drawer.classList.add('ns-hidden');
    drawer.classList.remove('ns-review-expanded', 'ns-review-reading-mode');
    stageEl?.classList.remove('ns-review-open');
    refineBar?.classList.add('ns-hidden');
    updateReviewJumpBottomUI();
    return;
  }

  stageEl?.classList.add('ns-review-open');
  drawer.classList.toggle('ns-review-expanded', Boolean(rev.expanded));

  const totalCands = rev.candidates.length;
  const idx = Math.max(0, Math.min(rev.activeCandidateIdx, Math.max(0, totalCands - 1)));
  rev.activeCandidateIdx = idx;
  const activeCand = rev.candidates[idx] || { text: '', regexHits: 0, glossaryFixes: 0, overlapStrippedChars: 0 };
  rev.generatedText = activeCand.text;

  // 流式阶段统一使用纯净文学阅读视图；完成后移动端默认保持阅读视图（防点触弹键盘），桌面端可一键切换
  const useEditTextarea = !rev.isStreaming && Boolean(rev.editMode);
  drawer.classList.toggle('ns-review-reading-mode', !useEditTextarea);

  if (streamDot) streamDot.classList.toggle('ns-hidden', !rev.isStreaming);

  if (editToggleBtn) {
    editToggleBtn.classList.toggle('ns-hidden', rev.isStreaming);
    editToggleBtn.innerHTML = useEditTextarea
      ? `${iconSvg('eye', true)}<span>预览</span>`
      : `${iconSvg('edit', true)}<span>微调</span>`;
    editToggleBtn.classList.toggle('ns-active', useEditTextarea);
  }

  if (expandBtn) {
    expandBtn.innerHTML = rev.expanded
      ? `${iconSvg('minimize', true)}<span>${isMobileViewport() ? '半屏' : '还原'}</span>`
      : `${iconSvg('maximize', true)}<span>全屏</span>`;
    expandBtn.classList.toggle('ns-active', Boolean(rev.expanded));
  }

  if (refineToggleBtn) {
    refineToggleBtn.classList.toggle('ns-hidden', Boolean(rev.isStreaming));
    refineToggleBtn.classList.toggle('ns-active', Boolean(rev.refineOpen));
  }
  if (refineBar) {
    refineBar.classList.toggle('ns-hidden', Boolean(rev.isStreaming) || !rev.refineOpen);
  }

  if (candBar) {
    candBar.classList.toggle('ns-hidden', totalCands <= 1);
    const ind = document.getElementById('ns-review-cand-indicator');
    if (ind) ind.textContent = `${idx + 1} / ${Math.max(1, totalCands)}`;
    const prevBtn = document.getElementById('ns-review-prev-cand-btn');
    const nextBtn = document.getElementById('ns-review-next-cand-btn');
    const delBtn = document.getElementById('ns-review-del-cand-btn');
    const cmpBtn = document.getElementById('ns-review-compare-cand-btn');
    if (prevBtn) prevBtn.disabled = rev.isStreaming || idx <= 0;
    if (nextBtn) nextBtn.disabled = rev.isStreaming || idx >= totalCands - 1;
    if (delBtn) delBtn.disabled = rev.isStreaming || totalCands <= 1;
    if (cmpBtn) {
      cmpBtn.classList.toggle('ns-hidden', totalCands <= 1);
      cmpBtn.textContent = rev.comparePrevCandidate ? '关闭对照' : '对照他版';
    }
  }

  const lastDiag = getLastTransportDiagnostics();
  const refusalFlag = Boolean(!rev.isStreaming && lastDiag?.refusalDetected);

  if (acceptBtn) {
    acceptBtn.disabled = rev.isStreaming || !activeCand.text?.trim();
    acceptBtn.textContent = rev.mode === 'continue' ? '采纳追加正文' : rev.mode === 'insert' ? '插入至光标处' : '替换原选段';
  }
  if (retryBtn) {
    retryBtn.classList.toggle('ns-hidden', Boolean(rev.isStreaming));
  }
  if (strictRetryBtn) {
    strictRetryBtn.classList.toggle('ns-hidden', Boolean(rev.isStreaming));
    strictRetryBtn.classList.toggle('ns-btn-danger', refusalFlag);
    strictRetryBtn.classList.toggle('ns-btn-ghost', !refusalFlag);
    strictRetryBtn.title = refusalFlag
      ? `检测到疑似拒答（${lastDiag?.refusalReason || ''}），点此立即叠加「严格破限〖严〗+ 断稿接笔」重抽`
      : '临时叠加「严格破限〖严〗(4条联动)+ 断稿接笔」重抽一版';
  }
  if (abortBtn) {
    abortBtn.classList.toggle('ns-hidden', !rev.isStreaming);
  }
  if (discardBtn) {
    discardBtn.disabled = Boolean(rev.isStreaming);
  }

  const rxParts = [];
  if (lastDiag?.strictEscalated && !rev.isStreaming) rxParts.push('严格破限');
  if (refusalFlag) rxParts.push('疑似拒答');
  if (activeCand.regexHits > 0) rxParts.push(`正则${activeCand.regexHits}`);
  if (activeCand.glossaryFixes > 0) rxParts.push(`词表${activeCand.glossaryFixes}`);
  if (activeCand.overlapStrippedChars > 0) rxParts.push(`去复读${activeCand.overlapStrippedChars}字`);
  const suffix = rxParts.length ? ` · ${rxParts.join('/')}` : '';
  const wordCount = countWords(activeCand.text);

  if (rev.isStreaming) {
    titleEl.textContent =
      activeCand.thinkingActive && !activeCand.text
        ? `构思中 · ${activeCand.thinkingChars || 0} 字`
        : `续写生成中 · ${wordCount} 字`;
  } else if (rev.mode === 'continue') {
    titleEl.textContent = `续写预览 · ${wordCount} 字${suffix}`;
  } else if (rev.mode === 'insert') {
    titleEl.textContent = `光标插写 · ${wordCount} 字${suffix}`;
  } else {
    titleEl.textContent = `改写对照 · ${countWords(rev.originalText)}→${wordCount} 字${suffix}`;
  }

  const hasOther = totalCands >= 2;
  const compareIdx = idx > 0 ? idx - 1 : 1;
  let baseCompareText = '';
  let showLeft = false;
  if (rev.comparePrevCandidate && hasOther && rev.candidates[compareIdx]) {
    showLeft = true;
    baseCompareText = rev.candidates[compareIdx].text || '';
    if (origLabel) origLabel.textContent = `候选版 #${compareIdx + 1}`;
  } else if (rev.mode === 'rewrite') {
    showLeft = true;
    baseCompareText = rev.originalText || '';
    if (origLabel) origLabel.textContent = '原选段对照';
  }

  const canDiff = showLeft && !rev.isStreaming && Boolean(baseCompareText || activeCand.text);
  if (diffToggleBtn) {
    diffToggleBtn.classList.toggle('ns-hidden', !canDiff);
    diffToggleBtn.textContent = rev.showInlineDiff ? '纯文本' : 'Diff';
    diffToggleBtn.style.color = rev.showInlineDiff ? 'var(--ns-gold)' : '';
  }

  if (showLeft) {
    colsEl.classList.remove('ns-single-col');
    origCol.style.display = 'flex';
    if (rev.showInlineDiff && canDiff && diffViewEl) {
      const diff = computeInlineProseDiff(baseCompareText, activeCand.text || '');
      diffViewEl.innerHTML = diff.tokens
        .map((t) => {
          const safe = escapeHtml(t.text);
          if (t.type === 'del') return `<del class="ns-diff-del">${safe}</del>`;
          if (t.type === 'ins') return `<ins class="ns-diff-ins">${safe}</ins>`;
          return safe;
        })
        .join('');
      origTextEl?.classList.add('ns-hidden');
      diffViewEl.classList.remove('ns-hidden');
      if (diffStatsEl) {
        diffStatsEl.textContent = `删 ${diff.deletedChars} / 增 ${diff.insertedChars}`;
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

  // 续写阅读预览时展示简短的「衔接上文」引导，手机全屏预览也能一眼校验过渡是否顺滑
  if (contextLeadEl) {
    const showLead = !useEditTextarea && rev.mode === 'continue' && !showLeft;
    if (showLead) {
      const book = getCurrentBook();
      const ch = book.chapters.find((c) => c.id === rev.chapterId) || getActiveChapter(book);
      const rawTail = (ch?.content || '').trimEnd();
      if (rawTail) {
        const snippetLen = 140;
        const truncated = rawTail.length > snippetLen;
        const snippet = truncated ? `……${rawTail.slice(-snippetLen).replace(/^\s+/, '')}` : rawTail;
        const leadKey = `${ch.id}:${rawTail.length}:${snippet.slice(-24)}`;
        if (leadKey !== lastRenderedContextLeadKey) {
          lastRenderedContextLeadKey = leadKey;
          contextLeadEl.innerHTML = `
            <div class="ns-review-lead-badge">衔接上文</div>
            <div class="ns-review-lead-text">${escapeHtml(snippet)}</div>
            <div class="ns-review-lead-divider"><span>新续写正文</span></div>
          `;
        }
        contextLeadEl.classList.remove('ns-hidden');
      } else {
        contextLeadEl.classList.add('ns-hidden');
      }
    } else {
      contextLeadEl.classList.add('ns-hidden');
    }
  }

  if (newLabelRow) {
    newLabelRow.classList.toggle('ns-hidden', !useEditTextarea && !showLeft);
  }

  if (proseViewEl) {
    proseViewEl.classList.toggle('ns-hidden', useEditTextarea);
    if (!useEditTextarea) {
      const proseKey = `${rev.isStreaming ? 1 : 0}|${activeCand.thinkingActive ? 1 : 0}|${activeCand.thinkingChars || 0}|${rev.selectedParaIdx}|${activeCand.text || ''}`;
      if (proseKey !== lastRenderedProseKey) {
        lastRenderedProseKey = proseKey;
        proseViewEl.innerHTML = buildReviewProseHtml(
          activeCand.text,
          rev.isStreaming,
          activeCand.thinkingActive,
          activeCand.thinkingChars,
          rev.selectedParaIdx
        );
      }
    }
  }

  newTextEl.classList.toggle('ns-hidden', !useEditTextarea);
  newTextEl.readOnly = Boolean(rev.isStreaming);
  const nextVal = activeCand.text || '';
  if (newTextEl.value !== nextVal) newTextEl.value = nextVal;

  drawer.classList.remove('ns-hidden');
  updateReviewJumpBottomUI();
}

function beginReviewSession({ mode, chapterId, rangeStart = 0, rangeEnd = 0, insertCursorPos = null, originalText = '', lastInstruction = '', appendCandidate = false }) {
  cancelPendingStreamRender();
  hideFloatRewriteBar();
  // 手机端提交续写/改写时主动收起软键盘，让出整块屏幕给正文流式预览
  if (isMobileViewport() && document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  const rev = runtimeState.review;
  const same = appendCandidate && rev.active && rev.mode === mode && rev.chapterId === chapterId && rev.rangeStart === rangeStart && rev.rangeEnd === rangeEnd && rev.insertCursorPos === insertCursorPos;
  if (same) syncCurrentReviewTextareaToCandidate();
  else {
    rev.candidates = [];
    rev.comparePrevCandidate = false;
    rev.showInlineDiff = mode === 'rewrite';
    rev.expanded = isMobileViewport();
    rev.editMode = false;
    rev.userToggledEditMode = false;
  }
  rev.active = true;
  rev.isStreaming = true;
  rev.mode = mode;
  rev.chapterId = chapterId;
  rev.rangeStart = rangeStart;
  rev.rangeEnd = rangeEnd;
  rev.insertCursorPos = insertCursorPos;
  rev.originalText = originalText;
  rev.lastInstruction = lastInstruction;
  rev.selectedParaIdx = -1;
  rev.refineOpen = false;

  streamUserScrolledUp = false;
  lastRenderedProseKey = '';
  lastRenderedContextLeadKey = '';

  const slot = { text: '', thinkingActive: false, thinkingChars: 0, regexHits: 0, glossaryFixes: 0, overlapStrippedChars: 0 };
  rev.candidates.push(slot);
  rev.activeCandidateIdx = rev.candidates.length - 1;
  renderReviewDrawerUI();
  scrollReviewToBottom(false);
  return slot;
}

function closeReviewDrawer() {
  cancelPendingStreamRender();
  clearPendingReviewDraft();
  const rev = runtimeState.review;
  rev.active = false;
  rev.isStreaming = false;
  rev.candidates = [];
  rev.activeCandidateIdx = 0;
  rev.comparePrevCandidate = false;
  rev.showInlineDiff = false;
  rev.expanded = false;
  rev.editMode = false;
  rev.userToggledEditMode = false;
  rev.selectedParaIdx = -1;
  rev.refineOpen = false;
  streamUserScrolledUp = false;
  lastRenderedProseKey = '';
  lastRenderedContextLeadKey = '';
  const drawer = document.getElementById('ns-review-drawer');
  drawer?.classList.add('ns-hidden');
  drawer?.classList.remove('ns-review-expanded', 'ns-review-reading-mode');
  document.querySelector('.ns-editor-stage')?.classList.remove('ns-review-open');
  updateReviewJumpBottomUI();
}

async function runStreamingProseTask(taskType, reqBuilder, sessionOpts) {
  if (runtimeState.isGenerating) return;
  const route = describeTaskRoute(getSTContext(), getSettings(), taskType);
  setGeneratingUI(true, `[${route.badgeText}] 正在生成正文...`);
  let slot = null;
  try {
    const req = await reqBuilder();
    slot = beginReviewSession(sessionOpts);
    const output = await callTavernLLM(req, taskType, (st) => {
      if (!slot) return;
      slot.thinkingActive = Boolean(st.reasoningActive);
      slot.thinkingChars = st.thinkingChars || 0;
      if (st.previewText) slot.text = st.previewText;
      scheduleStreamReviewRender(Boolean(st.previewText));
    });
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    streamUserScrolledUp = false;
    if (!output) {
      if (runtimeState.review.candidates.length <= 1) closeReviewDrawer();
      else {
        runtimeState.review.candidates.pop();
        runtimeState.review.activeCandidateIdx = Math.max(0, runtimeState.review.candidates.length - 1);
        persistActiveReviewDraft();
        renderReviewDrawerUI();
      }
      return notify('warning', '模型返回内容为空');
    }
    let finalOutput = output;
    let overlapStrippedChars = 0;
    if (taskType === 'continue') {
      const book = getCurrentBook();
      const ch = book.chapters.find((c) => c.id === sessionOpts.chapterId) || getActiveChapter(book);
      const dedup = stripLeadingContinuationOverlap(ch?.content || '', output);
      finalOutput = dedup.text;
      overlapStrippedChars = dedup.strippedChars;
    }
    slot.text = finalOutput;
    slot.thinkingActive = false;
    slot.regexHits = getLastProseRegexReport()?.hitCount || 0;
    slot.glossaryFixes = getLastProseGlossaryReport()?.fixedHits || 0;
    slot.overlapStrippedChars = overlapStrippedChars;
    // 桌面端生成完毕自动切回可直接编辑模式；手机端保持纯净阅读模式，避免点按滑动误弹软键盘
    if (!isMobileViewport() && !runtimeState.review.userToggledEditMode) {
      runtimeState.review.editMode = true;
    }
    persistActiveReviewDraft();
    renderReviewDrawerUI();
  } catch (err) {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    streamUserScrolledUp = false;
    if (slot && countWords(slot.text) >= 10) {
      slot.thinkingActive = false;
      if (!isMobileViewport() && !runtimeState.review.userToggledEditMode) {
        runtimeState.review.editMode = true;
      }
      persistActiveReviewDraft();
      renderReviewDrawerUI();
      notify('info', `${err.message || '请求中断'}（已保留流式草稿 ${countWords(slot.text)} 字）`);
    } else {
      if (slot && runtimeState.review.candidates.includes(slot)) runtimeState.review.candidates.pop();
      if (!runtimeState.review.candidates.length) closeReviewDrawer();
      else {
        runtimeState.review.activeCandidateIdx = runtimeState.review.candidates.length - 1;
        persistActiveReviewDraft();
        renderReviewDrawerUI();
      }
      notify('error', err.message || '请求失败');
    }
  } finally {
    cancelPendingStreamRender();
    runtimeState.review.isStreaming = false;
    setGeneratingUI(false, '');
  }
}

async function handleRunContinuation(
  appendCandidate = false,
  retryFeedback = '',
  forceStrictEscalation = false
) {
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const settings = getSettings();
  const targetWords = Number(document.getElementById('ns-continue-words-select')?.value ?? settings.targetContinueWords);
  const maxCtx = Number(settings.maxContextChars) || 6000;
  await runStreamingProseTask(
    'continue',
    () =>
      buildContinuationRequest(book, chapter, targetWords, maxCtx, {
        retryFeedback,
        forceStrictEscalation,
      }),
    { mode: 'continue', chapterId: chapter.id, rangeStart: chapter.content.length, rangeEnd: chapter.content.length, lastInstruction: retryFeedback, appendCandidate }
  );
}

async function handleRunRewrite(
  overrideInstruction = null,
  appendCandidate = false,
  forceFullChapter = false,
  forceStrictEscalation = false
) {
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const fullText = chapter.content || '';
  if (!fullText.trim()) return notify('warning', '当前章尚无正文可供改写');

  let rStart = 0;
  let rEnd = fullText.length;
  if (appendCandidate && runtimeState.review.active && runtimeState.review.mode === 'rewrite') {
    rStart = runtimeState.review.rangeStart;
    rEnd = runtimeState.review.rangeEnd;
  } else if (!forceFullChapter && runtimeState.selection.chapterId === chapter.id && runtimeState.selection.end > runtimeState.selection.start) {
    rStart = runtimeState.selection.start;
    rEnd = runtimeState.selection.end;
  }

  const instr = (overrideInstruction ?? document.getElementById('ns-rewrite-instruction')?.value ?? '').trim();
  await runStreamingProseTask(
    'rewrite',
    () => buildRewriteRequest(book, chapter, rStart, rEnd, instr, { forceStrictEscalation }),
    { mode: 'rewrite', chapterId: chapter.id, rangeStart: rStart, rangeEnd: rEnd, originalText: fullText.slice(rStart, rEnd), lastInstruction: instr, appendCandidate }
  );
}

async function handleRunInlineInsert(
  appendCandidate = false,
  overrideInstruction = null,
  forceStrictEscalation = false
) {
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const editor = document.getElementById('ns-editor-textarea');
  const cursorPos =
    appendCandidate && runtimeState.review.mode === 'insert' && runtimeState.review.insertCursorPos !== null
      ? runtimeState.review.insertCursorPos
      : editor?.selectionStart ?? chapter.content.length;
  const instr = (overrideInstruction ?? document.getElementById('ns-inline-insert-input')?.value ?? '').trim();
  const targetWords = Number(document.getElementById('ns-inline-insert-words')?.value || 350);

  document.getElementById('ns-inline-insert-bar')?.classList.add('ns-hidden');
  await runStreamingProseTask(
    'insert',
    () =>
      buildInlineInsertRequest(book, chapter, cursorPos, instr, targetWords, {
        forceStrictEscalation,
      }),
    { mode: 'insert', chapterId: chapter.id, insertCursorPos: cursorPos, lastInstruction: instr, appendCandidate }
  );
}

async function handleAcceptReview() {
  if (!runtimeState.review.active || runtimeState.review.isStreaming) return;
  syncCurrentReviewTextareaToCandidate();
  const book = getCurrentBook();
  const chapter = book.chapters.find((c) => c.id === runtimeState.review.chapterId);
  if (!chapter) return;

  let newText = (document.getElementById('ns-review-new-text')?.value ?? '').trim();
  if (!newText) return notify('warning', '采纳内容不能为空');

  pushUndoSnapshot(chapter);
  const mode = runtimeState.review.mode;

  if (mode === 'continue') {
    const base = chapter.content.trimEnd();
    const dedup = stripLeadingContinuationOverlap(base, newText);
    newText = dedup.text.trim();
    chapter.content = base ? `${base}\n\n${newText}` : newText;
    chapter.nextBeat = '';
    if (runtimeState.activeBeatId && Array.isArray(chapter.beats)) {
      const b = chapter.beats.find((x) => x.id === runtimeState.activeBeatId);
      if (b) b.done = true;
      runtimeState.activeBeatId = '';
    }
  } else if (mode === 'insert') {
    const pos = Math.max(0, Math.min(runtimeState.review.insertCursorPos ?? chapter.content.length, chapter.content.length));
    const before = chapter.content.slice(0, pos).trimEnd();
    const after = chapter.content.slice(pos).trimStart();
    chapter.content = [before, newText, after].filter(Boolean).join('\n\n');
  } else {
    const { rangeStart, rangeEnd } = runtimeState.review;
    chapter.content = `${chapter.content.slice(0, rangeStart)}${newText}${chapter.content.slice(rangeEnd)}`;
    runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
  }

  chapter.updatedAt = Date.now();
  recomputeBookWordCache(book);
  closeReviewDrawer();
  saveCurrentBookDebounced();
  await renderStudioAll();
  if (mode === 'continue') {
    const ed = document.getElementById('ns-editor-textarea');
    if (ed) ed.scrollTop = ed.scrollHeight;
    const reader = document.getElementById('ns-editor-reader');
    if (reader && runtimeState.editorReadMode) reader.scrollTop = reader.scrollHeight;
  }
  notify('success', '已写入正文（可点击顶栏撤销回退）');

  // 后台静默维护故事圣经（不弹窗、不打断）
  if (mode === 'continue' || mode === 'insert') {
    setTimeout(() => runStoryBibleUpdate(chapter.id, false), 500);
  }
}

/* ---------------- 批量补全摘要、分卷归档与章节操作 ---------------- */

let lastBatchSummaryError = '';

async function handleGenerateChapterSummary(targetChapterId = null, silent = false) {
  if (runtimeState.isGenerating && !runtimeState.isBatchSummarizing) return false;
  const book = getCurrentBook();
  const chapter = targetChapterId ? book.chapters.find((c) => c.id === targetChapterId) : getActiveChapter(book);
  if (!chapter || getChapterWordsFast(chapter) < 30) return false;
  try {
    const summaryText = await callTavernLLM(buildChapterSummaryRequest(book, chapter), 'summary');
    if (!summaryText) {
      lastBatchSummaryError = '返回为空';
      return false;
    }
    chapter.summary = summaryText;
    chapter.updatedAt = Date.now();
    saveCurrentBookDebounced();
    return true;
  } catch (err) {
    lastBatchSummaryError = err?.message || '提炼失败';
    if (!silent) notify('error', lastBatchSummaryError);
    return false;
  }
}

async function handleBatchGenerateSummaries(scope = 'prior') {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const activeIdx = book.chapters.findIndex((c) => c.id === getActiveChapter(book).id);
  const range = scope === 'prior' ? book.chapters.slice(0, activeIdx) : book.chapters;
  const targets = range.filter((c) => !c.summary?.trim() && getChapterWordsFast(c) >= 50);
  if (!targets.length) return notify('info', '前序有效章节均已有摘要');
  if (targets.length > 3 && !globalThis.confirm(`将为 ${targets.length} 章补全记忆摘要，是否开始？`)) return;

  runtimeState.isBatchSummarizing = true;
  runtimeState.cancelBatchRequested = false;
  lastBatchSummaryError = '';
  let done = 0;
  let fail = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      if (runtimeState.cancelBatchRequested) break;
      setGeneratingUI(true, `批量补齐摘要 (${i + 1}/${targets.length})：${targets[i].title}...`);
      if (await handleGenerateChapterSummary(targets[i].id, true)) done++;
      else fail++;
    }
    if (!runtimeState.cancelBatchRequested) {
      if (done === 0 && fail > 0) notify('error', `批量提炼全部失败（${fail}章）：${lastBatchSummaryError}`);
      else if (fail > 0) notify('warning', `完成 ${done} 章，失败 ${fail} 章`);
      else notify('success', `已补全 ${done} 章摘要`);
    }
  } finally {
    runtimeState.isBatchSummarizing = false;
    runtimeState.cancelBatchRequested = false;
    setGeneratingUI(false, '');
    await renderStudioAll();
  }
}

async function handleGenerateVolumeSummary(volumeId) {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const vol = book.volumes.find((v) => v.id === volumeId);
  if (!vol) return;
  setGeneratingUI(true, `正在合成「${vol.title}」分卷宏观归档...`);
  try {
    const out = await callTavernLLM(buildVolumeSummaryRequest(book, vol), 'volume_summary');
    if (out) {
      vol.volumeSummary = out;
      vol.archivedInPrompt = true;
      saveCurrentBookDebounced();
      notify('success', `已合成「${vol.title}」卷归档（${countWords(out)} 字）`);
    }
  } catch (err) {
    notify('error', `卷归档失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

async function handleVolumeHeaderAction(volumeId, action) {
  const book = getCurrentBook();
  const vIdx = book.volumes.findIndex((v) => v.id === volumeId);
  if (vIdx === -1) return;
  const vol = book.volumes[vIdx];

  if (action === 'archive') return handleGenerateVolumeSummary(volumeId);
  if (action === 'add_ch') {
    vol.collapsed = false;
    const ch = createEmptyChapter(book.chapters.length + 1, {}, vol.id);
    book.chapters.push(ch);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = ch.id;
    book.activeChapterId = ch.id;
    saveCurrentBookDebounced();
    return renderStudioAll();
  }
  if (action === 'rename') {
    const t = globalThis.prompt('修改分卷标题：', vol.title);
    if (t?.trim()) {
      vol.title = t.trim();
      saveCurrentBookDebounced();
      return renderStudioAll();
    }
    return;
  }
  if (action === 'delete' && book.volumes.length > 1) {
    const fallback = book.volumes[vIdx > 0 ? vIdx - 1 : 1];
    if (!globalThis.confirm(`移除分卷「${vol.title}」？（卷内章节并入「${fallback.title}」）`)) return;
    await createSafetySnapshotNow(`移除分卷「${vol.title}」前快照`);
    book.chapters.forEach((c) => {
      if (c.volumeId === vol.id) c.volumeId = fallback.id;
    });
    book.volumes.splice(vIdx, 1);
    reorderBookChaptersByVolumes(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
  }
}

async function handleChapterItemAction(chapterId, action) {
  const book = getCurrentBook();
  const idx = book.chapters.findIndex((c) => c.id === chapterId);
  if (idx === -1) return;
  if (action === 'fork') {
    return openForkDrawerForChapter(chapterId);
  }
  const ch = book.chapters[idx];
  if (action === 'up' && idx > 0) {
    if (book.chapters[idx - 1].volumeId !== ch.volumeId) ch.volumeId = book.chapters[idx - 1].volumeId;
    else [book.chapters[idx - 1], book.chapters[idx]] = [book.chapters[idx], book.chapters[idx - 1]];
    reorderBookChaptersByVolumes(book);
  } else if (action === 'down' && idx < book.chapters.length - 1) {
    if (book.chapters[idx + 1].volumeId !== ch.volumeId) ch.volumeId = book.chapters[idx + 1].volumeId;
    else [book.chapters[idx + 1], book.chapters[idx]] = [book.chapters[idx], book.chapters[idx + 1]];
    reorderBookChaptersByVolumes(book);
  } else if (action === 'delete') {
    if (ch.content?.trim() && !globalThis.confirm(`确定删除「${ch.title}」？（删除前自动存快照）`)) return;
    await createSafetySnapshotNow(`删除「${ch.title}」前快照`);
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

/* ---------------- 渲染同步、切章与撤销重做 ---------------- */

function setGeneratingUI(busy, statusMsg = '') {
  runtimeState.isGenerating = busy;
  const ids = [
    'ns-continue-btn',
    'ns-gen-branches-btn',
    'ns-gen-beats-btn',
    'ns-run-inline-insert-btn',
    'ns-full-rewrite-btn',
    'ns-rewrite-btn',
    'ns-review-retry-btn',
    'ns-review-strict-retry-btn',
    'ns-refresh-bible-btn',
    'ns-wi-run-extract-btn',
    'ns-wi-sync-confirm-btn',
    'ns-ing-start-btn',
    'ns-ing-polish-wi-btn',
    'ns-ing-sync-wi-btn',
    'ns-plan-gen-synopsis-btn',
    'ns-plan-archive-vols-btn',
    'ns-plan-gen-next-btn',
    'ns-cons-ai-audit-btn',
    'ns-cons-apply-batch-btn',
    'ns-voice-run-extract-btn',
  ];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = busy;
  });
  document.getElementById('ns-stop-batch-btn')?.classList.toggle('ns-hidden', !runtimeState.isBatchSummarizing);
  if (!busy) document.getElementById('ns-abort-req-btn')?.classList.add('ns-hidden');
  setStatusText(statusMsg);
  updateUndoButtonUI();
}

function renderEditorReaderView(book = getCurrentBook(), ch = getActiveChapter(book)) {
  const readerEl = document.getElementById('ns-editor-reader');
  const taEl = document.getElementById('ns-editor-textarea');
  const toggleBtn = document.getElementById('ns-toggle-read-mode-btn');
  const prevBtn = document.getElementById('ns-prev-chapter-btn');
  const nextBtn = document.getElementById('ns-next-chapter-btn');

  const chIdx = book.chapters.findIndex((c) => c.id === ch.id);
  const hasPrev = chIdx > 0;
  const hasNext = chIdx >= 0 && chIdx < book.chapters.length - 1;
  if (prevBtn) prevBtn.disabled = !hasPrev;
  if (nextBtn) nextBtn.disabled = !hasNext;

  const isRead = Boolean(runtimeState.editorReadMode);
  if (toggleBtn) {
    toggleBtn.innerHTML = isRead
      ? `${iconSvg('edit', true)}<span>编辑</span>`
      : `${iconSvg('eye', true)}<span>阅读</span>`;
    toggleBtn.classList.toggle('ns-active', isRead);
  }
  taEl?.classList.toggle('ns-hidden', isRead);
  readerEl?.classList.toggle('ns-hidden', !isRead);
  if (!isRead || !readerEl) return;

  const paragraphs = splitProseParagraphs(ch.content || '');
  const bodyHtml = paragraphs.length
    ? paragraphs.map((p) => `<p class="ns-reader-para">${escapeHtml(p)}</p>`).join('')
    : '<div class="ns-review-empty-hint">本章尚无正文内容，可点击「切换编辑」手写或直接在下方点「续写正文」。</div>';

  readerEl.innerHTML = `
    <article class="ns-reader-article">
      <div class="ns-reader-meta">${escapeHtml(ch.title || '未命名章节')} · ${getChapterWordsFast(ch).toLocaleString('zh-CN')} 字（第 ${chIdx + 1} / ${book.chapters.length} 章）</div>
      <div class="ns-reader-body">${bodyHtml}</div>
      <div class="ns-reader-nav-footer">
        <button type="button" class="ns-btn ns-btn-subtle ns-btn-sm ns-reader-prev-btn" ${hasPrev ? '' : 'disabled'}>‹ 上一章</button>
        <button type="button" class="ns-btn ns-btn-ghost ns-btn-sm ns-reader-edit-btn">${iconSvg('edit', true)}<span>切换编辑</span></button>
        ${
          hasNext
            ? '<button type="button" class="ns-btn ns-btn-subtle ns-btn-sm ns-reader-next-btn">下一章 ›</button>'
            : '<button type="button" class="ns-btn ns-btn-primary ns-btn-sm ns-reader-add-next-btn">+ 新建下一章</button>'
        }
      </div>
    </article>
  `;
}

function setEditorReadMode(enabled) {
  runtimeState.editorReadMode = Boolean(enabled);
  if (runtimeState.editorReadMode) {
    hideFloatRewriteBar();
    if (document.activeElement && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
  }
  renderEditorReaderView();
}

function stepActiveChapter(delta) {
  const book = getCurrentBook();
  const cur = getActiveChapter(book);
  const idx = book.chapters.findIndex((c) => c.id === cur.id);
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= book.chapters.length) return;
  switchActiveChapter(book.chapters[nextIdx].id);
}

function renderActiveChapterFields(book = getCurrentBook()) {
  const ch = getActiveChapter(book);
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = v ?? '';
  };
  setVal('ns-book-title-input', book.bookTitle);
  setVal('ns-global-synopsis', book.globalSynopsis);
  setVal('ns-chapter-title-input', ch.title);
  setVal('ns-chapter-outline', ch.outline);
  setVal('ns-next-beat', ch.nextBeat);
  setVal('ns-chapter-summary', ch.summary);
  setVal('ns-editor-textarea', ch.content);

  const volSel = document.getElementById('ns-chapter-volume-select');
  if (volSel) {
    volSel.innerHTML = book.volumes
      .map((v) => `<option value="${escapeHtml(v.id)}" ${v.id === ch.volumeId ? 'selected' : ''}>${escapeHtml(v.title)}</option>`)
      .join('');
  }
  updateWordStatsUI(book, ch);
  renderEditorReaderView(book, ch);
  renderBeatsList(book, ch);
  renderStoryBiblePanel(book, ch);
  renderSceneDirectorChips(book);
  updateUndoButtonUI();
}

async function renderStudioAll() {
  const book = getCurrentBook();
  const settings = getSettings();
  recomputeBookWordCache(book);
  applyEditorAppearance(settings);
  const wSel = document.getElementById('ns-continue-words-select');
  if (wSel && [...wSel.options].some((o) => Number(o.value) === Number(settings.targetContinueWords))) {
    wSel.value = String(settings.targetContinueWords);
  }
  await refreshQuickBookSelect();
  renderChapterList(book);
  renderActiveChapterFields(book);
  restorePendingReviewDraftIfMatches(book);
}

function switchActiveChapter(chapterId) {
  const book = getCurrentBook();
  const prevCh = getActiveChapter(book);
  const targetCh = book.chapters.find((c) => c.id === chapterId);
  if (!targetCh) return;

  // 切走前若有未摘要的实质性正文，静默后台更新上一章圣经
  if (prevCh && prevCh.id !== targetCh.id && getChapterWordsFast(prevCh) >= 280 && !prevCh.summary?.trim()) {
    setTimeout(() => runStoryBibleUpdate(prevCh.id, false), 400);
  }

  runtimeState.activeChapterId = chapterId;
  book.activeChapterId = chapterId;
  runtimeState.activeBeatId = '';
  runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
  hideFloatRewriteBar();
  if (runtimeState.review.active) closeReviewDrawer();
  saveCurrentBookDebounced();

  const targetVol = book.volumes.find((v) => v.id === targetCh.volumeId);
  const listEl = document.getElementById('ns-chapter-list');
  if (targetVol?.collapsed || !listEl || !listEl.children.length) {
    if (targetVol) targetVol.collapsed = false;
    renderChapterList(book);
  } else {
    listEl.querySelectorAll('.ns-chapter-item.ns-active').forEach((el) => el.classList.remove('ns-active'));
    const nextEl = [...listEl.querySelectorAll('.ns-chapter-item')].find((el) => el.dataset.chapterId === chapterId);
    if (nextEl) {
      nextEl.classList.add('ns-active');
      nextEl.scrollIntoView?.({ block: 'nearest' });
    } else renderChapterList(book);
  }
  renderActiveChapterFields(book);
  const ed = document.getElementById('ns-editor-textarea');
  if (ed) ed.scrollTop = 0;
  const reader = document.getElementById('ns-editor-reader');
  if (reader) reader.scrollTop = 0;
  if (isMobileViewport()) closeMobileDrawers();
}

async function switchBookFromShelf(bookId) {
  if (!bookId) return;
  if (runtimeState.isGenerating || runtimeState.ingest.running) {
    const sel = document.getElementById('ns-quick-book-select');
    if (sel && runtimeState.currentBook) sel.value = runtimeState.currentBook.bookId;
    return notify('warning', '正在执行生成或拆书任务，请先暂停或中止后再切换书籍');
  }
  await flushPendingBookSave();
  if (runtimeState.currentBook) await dbSaveBook(runtimeState.currentBook);
  const loaded = await dbGetBook(bookId);
  if (!loaded) return notify('error', '未找到该书籍');
  const norm = normalizeBookStructure(loaded);
  runtimeState.currentBook = norm;
  runtimeState.activeChapterId = norm.activeChapterId;
  runtimeState.activeBeatId = '';
  runtimeState.plotBranches = [];
  runtimeState.plannedChapters = [];
  runtimeState.sceneDirector.selectedCharacterIds = [];
  runtimeState.ingest.failedChapterIds = [];
  runtimeState.ingest.logs = [];
  runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
  runtimeState.undoStack = [];
  runtimeState.redoStack = [];
  runtimeState.wiCandidates = [];
  runtimeState.consistencyFindings = [];
  runtimeState.dirtySinceSnapshot = false;
  runtimeState.lastSnapshotWordHash = computeBookDigestSignature(norm);

  getSettings().activeBookId = norm.bookId;
  saveSettings();
  hideFloatRewriteBar();
  closeReviewDrawer();
  await renderStudioAll();
  notify('success', `已切换至《${norm.bookTitle}》`);
}

function applyHistorySnapshot(snap, msg) {
  if (!snap) return;
  const book = getCurrentBook();
  const ch = book.chapters.find((c) => c.id === snap.chapterId);
  if (ch) {
    ch.title = snap.title;
    ch.content = snap.content;
    ch.outline = snap.outline;
    ch.nextBeat = snap.nextBeat;
    ch.summary = snap.summary ?? '';
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = ch.id;
    book.activeChapterId = ch.id;
    saveCurrentBookDebounced();
    renderStudioAll();
    notify('info', msg);
  }
  updateUndoButtonUI();
}

function handleUndo() {
  const book = getCurrentBook();
  const peek = runtimeState.undoStack[runtimeState.undoStack.length - 1];
  const cur = peek ? book.chapters.find((c) => c.id === peek.chapterId) : getActiveChapter(book);
  applyHistorySnapshot(popUndoSnapshot(cur), '已撤销至上一步');
}

function handleRedo() {
  const book = getCurrentBook();
  const peek = runtimeState.redoStack[runtimeState.redoStack.length - 1];
  const cur = peek ? book.chapters.find((c) => c.id === peek.chapterId) : getActiveChapter(book);
  applyHistorySnapshot(popRedoSnapshot(cur), '已重做恢复修改');
}

function toggleZenMode(force) {
  const overlay = document.getElementById('ns-studio-overlay');
  const btn = document.getElementById('ns-zen-btn');
  if (!overlay) return;
  runtimeState.zenMode = typeof force === 'boolean' ? force : !runtimeState.zenMode;
  overlay.classList.toggle('ns-zen-mode', runtimeState.zenMode);
  if (btn) {
    btn.classList.toggle('ns-active', runtimeState.zenMode);
    btn.textContent = runtimeState.zenMode ? '退出专注' : '专注';
  }
  updateTopNavStatusIndicators();
}

let didInitialResponsiveCheck = false;

function toggleStudio(forceState) {
  const overlay = document.getElementById('ns-studio-overlay');
  if (!overlay) return;
  const next = typeof forceState === 'boolean' ? forceState : !runtimeState.isOpen;
  runtimeState.isOpen = next;
  overlay.classList.toggle('ns-hidden', !next);
  document.body?.classList.toggle('ns-body-lock', next);
  if (!next) {
    hideFloatRewriteBar();
    return;
  }
  syncVisualViewportMetrics();
  if (!didInitialResponsiveCheck && typeof window !== 'undefined') {
    if (window.innerWidth <= 768) {
      didInitialResponsiveCheck = true;
      closeMobileDrawers();
    } else if (window.innerWidth <= 1080) {
      didInitialResponsiveCheck = true;
      runtimeState.rightPanelOpen = false;
      document.getElementById('ns-right-panel')?.classList.add('ns-collapsed');
      document.getElementById('ns-toggle-right-btn')?.classList.remove('ns-active');
    }
  }
  syncMobileScrim();
  renderStudioAll();
}

/* ---------------- 事件绑定 ---------------- */

function bindStudioEvents() {
  document.addEventListener('keydown', async (e) => {
    if (!runtimeState.isOpen) return;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      return toggleBookSearchDrawer(true);
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      await createSafetySnapshotNow('快捷键快照 (Ctrl+S)');
      return notify('success', '已保存并存入本地去重快照');
    }
    const tag = String(document.activeElement?.tagName || '').toUpperCase();
    const inEdit = tag === 'INPUT' || tag === 'TEXTAREA' || Boolean(document.activeElement?.isContentEditable);
    if (!inEdit && (e.ctrlKey || e.metaKey) && !runtimeState.isGenerating) {
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey && runtimeState.undoStack.length) {
        e.preventDefault();
        return handleUndo();
      }
      if (((k === 'z' && e.shiftKey) || k === 'y') && runtimeState.redoStack.length) {
        e.preventDefault();
        return handleRedo();
      }
    }
    if (e.key === 'Escape') {
      const appPop = document.getElementById('ns-appearance-popover');
      if (appPop?.hasAttribute('open')) return appPop.removeAttribute('open');
      if (runtimeState.activeDrawer) return closeStudioDrawer();
      if (!document.getElementById('ns-inline-insert-bar')?.classList.contains('ns-hidden')) {
        return document.getElementById('ns-inline-insert-bar')?.classList.add('ns-hidden');
      }
      if (!document.getElementById('ns-float-rewrite-bar')?.classList.contains('ns-hidden')) {
        return hideFloatRewriteBar();
      }
      if (runtimeState.review.active && runtimeState.review.expanded && !isMobileViewport()) {
        runtimeState.review.expanded = false;
        return renderReviewDrawerUI();
      }
      if (runtimeState.zenMode) toggleZenMode(false);
    }
  });

  document.addEventListener('click', (e) => {
    const pop = document.getElementById('ns-appearance-popover');
    if (pop?.hasAttribute('open') && !pop.contains(e.target)) pop.removeAttribute('open');
    const floatBar = document.getElementById('ns-float-rewrite-bar');
    const editor = document.getElementById('ns-editor-textarea');
    if (floatBar && !floatBar.classList.contains('ns-hidden') && !floatBar.contains(e.target) && e.target !== editor) {
      hideFloatRewriteBar();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingBookSave();
  });
  window.addEventListener('pagehide', () => flushPendingBookSave());
  window.addEventListener('beforeunload', (e) => {
    flushPendingBookSave();
    if (runtimeState.isGenerating) {
      e.preventDefault();
      e.returnValue = '';
    }
  });

  window.addEventListener('resize', () => {
    if (!runtimeState.isOpen) return;
    syncVisualViewportMetrics();
    syncMobileScrim();
  });
  if (typeof window !== 'undefined' && window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      if (runtimeState.isOpen) syncVisualViewportMetrics();
    });
    window.visualViewport.addEventListener('scroll', () => {
      if (runtimeState.isOpen) syncVisualViewportMetrics();
    });
  }

  document.getElementById('ns-mobile-scrim')?.addEventListener('click', closeMobileDrawers);
  document.getElementById('ns-mobile-tools-btn')?.addEventListener('click', () => {
    if (isMobileViewport()) closeMobileDrawers();
    const book = getCurrentBook();
    const defaultDrawer =
      (book.ingestPool || []).length > 0 || (book.chapters.length >= 2 && book.chapters.some((c) => !c.summary?.trim()))
        ? 'ingest'
        : 'shelf';
    openStudioDrawer(runtimeState.activeDrawer || defaultDrawer);
  });

  // 顶栏按钮
  document.getElementById('ns-abort-req-btn')?.addEventListener('click', () => {
    if (abortActiveRoutedRequest()) {
      runtimeState.cancelBatchRequested = true;
      notify('info', '已中止请求');
    }
  });
  document.getElementById('ns-stop-batch-btn')?.addEventListener('click', () => {
    runtimeState.cancelBatchRequested = true;
    abortActiveRoutedRequest();
  });
  document.getElementById('ns-toggle-sidebar-btn')?.addEventListener('click', () => {
    if (runtimeState.zenMode) toggleZenMode(false);
    runtimeState.sidebarCollapsed = !runtimeState.sidebarCollapsed;
    document.getElementById('ns-sidebar')?.classList.toggle('ns-collapsed', runtimeState.sidebarCollapsed);
    if (!runtimeState.sidebarCollapsed && isNarrowOverlayViewport()) {
      runtimeState.rightPanelOpen = false;
      document.getElementById('ns-right-panel')?.classList.add('ns-collapsed');
      document.getElementById('ns-toggle-right-btn')?.classList.remove('ns-active');
    }
    syncMobileScrim();
  });
  document.getElementById('ns-toggle-right-btn')?.addEventListener('click', (e) => {
    if (runtimeState.zenMode) toggleZenMode(false);
    runtimeState.rightPanelOpen = !runtimeState.rightPanelOpen;
    document.getElementById('ns-right-panel')?.classList.toggle('ns-collapsed', !runtimeState.rightPanelOpen);
    e.currentTarget.classList.toggle('ns-active', runtimeState.rightPanelOpen);
    if (runtimeState.rightPanelOpen && isNarrowOverlayViewport()) {
      runtimeState.sidebarCollapsed = true;
      document.getElementById('ns-sidebar')?.classList.add('ns-collapsed');
    }
    syncMobileScrim();
  });
  document.getElementById('ns-quick-book-select')?.addEventListener('change', (e) => {
    if (e.target.value) switchBookFromShelf(e.target.value);
  });
  document.getElementById('ns-fork-origin-pill')?.addEventListener('click', () => openStudioDrawer('planner', 'outline'));
  document.getElementById('ns-top-ingest-btn')?.addEventListener('click', () => openStudioDrawer('ingest'));
  document.getElementById('ns-top-planner-btn')?.addEventListener('click', () => openStudioDrawer('planner', 'outline'));
  document.getElementById('ns-route-status-btn')?.addEventListener('click', () => openStudioDrawer('settings', 'preset'));
  document.getElementById('ns-top-shelf-btn')?.addEventListener('click', () => openStudioDrawer('shelf', 'books'));
  document.getElementById('ns-top-wi-btn')?.addEventListener('click', () => openStudioDrawer('wi'));
  document.getElementById('ns-top-cons-btn')?.addEventListener('click', () => openStudioDrawer('consistency'));
  document.getElementById('ns-top-settings-btn')?.addEventListener('click', () => openStudioDrawer('settings', 'preset'));
  document.getElementById('ns-chapter-fork-btn')?.addEventListener('click', () => openForkDrawerForChapter(getActiveChapter().id));
  document.getElementById('ns-undo-btn')?.addEventListener('click', handleUndo);
  document.getElementById('ns-redo-btn')?.addEventListener('click', handleRedo);
  document.getElementById('ns-zen-btn')?.addEventListener('click', () => toggleZenMode());
  document.getElementById('ns-toggle-mode-btn')?.addEventListener('click', () => {
    const s = getSettings();
    const ov = document.getElementById('ns-studio-overlay');
    s.studioMode = s.studioMode === 'fullscreen' ? 'sidebar' : 'fullscreen';
    ov?.classList.toggle('ns-mode-fullscreen', s.studioMode === 'fullscreen');
    ov?.classList.toggle('ns-mode-sidebar', s.studioMode === 'sidebar');
    saveSettings();
  });
  document.getElementById('ns-close-studio-btn')?.addEventListener('click', () => toggleStudio(false));

  // 外观配色与排版滑块
  document.querySelectorAll('[data-theme-choice]').forEach((btn) =>
    btn.addEventListener('click', () => {
      getSettings().editorTheme = btn.dataset.themeChoice;
      saveSettings();
      applyEditorAppearance();
    })
  );
  document.querySelectorAll('[data-font-choice]').forEach((btn) =>
    btn.addEventListener('click', () => {
      getSettings().editorFontFamily = btn.dataset.fontChoice;
      saveSettings();
      applyEditorAppearance();
    })
  );
  document.getElementById('ns-app-size-range')?.addEventListener('input', (e) => {
    getSettings().editorFontSize = Number(e.target.value);
    saveSettings();
    applyEditorAppearance();
  });
  document.getElementById('ns-app-lh-range')?.addEventListener('input', (e) => {
    getSettings().editorLineHeight = Number(e.target.value);
    saveSettings();
    applyEditorAppearance();
  });
  document.getElementById('ns-app-width-range')?.addEventListener('input', (e) => {
    getSettings().editorMaxWidth = Number(e.target.value);
    saveSettings();
    applyEditorAppearance();
  });

  // 0字起步条
  document.getElementById('ns-onboard-import-btn')?.addEventListener('click', () => openStudioDrawer('shelf', 'import'));
  document.getElementById('ns-onboard-preset-btn')?.addEventListener('click', () => openStudioDrawer('settings', 'preset'));
  document.getElementById('ns-onboard-beats-btn')?.addEventListener('click', () => {
    runtimeState.rightPanelOpen = true;
    document.getElementById('ns-right-panel')?.classList.remove('ns-collapsed');
    document.getElementById('ns-toggle-right-btn')?.classList.add('ns-active');
    if (isNarrowOverlayViewport()) {
      runtimeState.sidebarCollapsed = true;
      document.getElementById('ns-sidebar')?.classList.add('ns-collapsed');
    }
    syncMobileScrim();
    switchRightPanelTab('beats');
    document.getElementById('ns-chapter-outline')?.focus();
  });

  // 左栏目录事件委托
  document.getElementById('ns-chapter-list')?.addEventListener('click', (e) => {
    const book = getCurrentBook();
    const volAct = e.target.closest('[data-vol-action]');
    if (volAct) {
      e.stopPropagation();
      const volId = volAct.closest('.ns-volume-header')?.dataset?.volId;
      if (volId) handleVolumeHeaderAction(volId, volAct.dataset.volAction);
      return;
    }
    const volHead = e.target.closest('.ns-volume-header');
    if (volHead) {
      const vol = book.volumes.find((v) => v.id === volHead.dataset.volId);
      if (vol) {
        vol.collapsed = !vol.collapsed;
        saveCurrentBookDebounced();
        renderChapterList(book);
      }
      return;
    }
    const chAct = e.target.closest('[data-action]');
    if (chAct) {
      e.stopPropagation();
      const chId = chAct.closest('.ns-chapter-item')?.dataset?.chapterId;
      if (chId) handleChapterItemAction(chId, chAct.dataset.action);
      return;
    }
    const chItem = e.target.closest('.ns-chapter-item');
    if (chItem?.dataset?.chapterId) switchActiveChapter(chItem.dataset.chapterId);
  });

  document.getElementById('ns-book-title-input')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    book.bookTitle = e.target.value;
    patchActiveBookSelectOption(book);
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-add-volume-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const t = globalThis.prompt('输入新分卷标题：', `第${book.volumes.length + 1}卷 新篇章`);
    if (t === null) return;
    const v = createEmptyVolume(book.volumes.length + 1, { title: t.trim() || `第${book.volumes.length + 1}卷` });
    book.volumes.push(v);
    const ch = createEmptyChapter(book.chapters.length + 1, {}, v.id);
    book.chapters.push(ch);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = ch.id;
    book.activeChapterId = ch.id;
    saveCurrentBookDebounced();
    await renderStudioAll();
  });
  document.getElementById('ns-add-chapter-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const ch = createEmptyChapter(book.chapters.length + 1, {}, getActiveChapter(book)?.volumeId || book.volumes[0].id);
    book.chapters.push(ch);
    reorderBookChaptersByVolumes(book);
    recomputeBookWordCache(book);
    runtimeState.activeChapterId = ch.id;
    book.activeChapterId = ch.id;
    saveCurrentBookDebounced();
    await renderStudioAll();
  });

  // 左栏搜索与保护罩快捷替换
  let searchTimer = null;
  let composing = false;
  const schedSearch = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderBookSearchResults, 150);
  };
  document.getElementById('ns-toggle-book-search-btn')?.addEventListener('click', () => toggleBookSearchDrawer());
  const sInp = document.getElementById('ns-book-search-input');
  sInp?.addEventListener('compositionstart', () => (composing = true));
  sInp?.addEventListener('compositionend', () => {
    composing = false;
    schedSearch();
  });
  sInp?.addEventListener('input', () => {
    if (!composing) schedSearch();
  });
  document.getElementById('ns-book-search-scope')?.addEventListener('change', renderBookSearchResults);
  document.getElementById('ns-book-search-clear-btn')?.addEventListener('click', () => {
    if (sInp) sInp.value = '';
    renderBookSearchResults();
  });
  document.getElementById('ns-book-replace-cur-btn')?.addEventListener('click', () => handleQuickFindReplace(false));
  document.getElementById('ns-book-replace-all-btn')?.addEventListener('click', () => handleQuickFindReplace(true));

  // 中栏：章节标题、卷切换、光标插写、正文 O(1) 输入热路径与划词悬浮气泡
  document.getElementById('ns-chapter-volume-select')?.addEventListener('change', async (e) => {
    const book = getCurrentBook();
    getActiveChapter(book).volumeId = e.target.value;
    reorderBookChaptersByVolumes(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
  });
  document.getElementById('ns-chapter-title-input')?.addEventListener('input', (e) => {
    const ch = getActiveChapter();
    ch.title = e.target.value;
    const node = document.querySelector('#ns-chapter-list .ns-chapter-item.ns-active .ns-chapter-item-title');
    if (node) node.textContent = ch.title;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-full-rewrite-btn')?.addEventListener('click', () => {
    const instr = globalThis.prompt('输入整章改写要求（留空则默认去AI味润色）：', '润色文笔，去除AI腔和总结陈词，强化画面与动作质感');
    if (instr === null) return;
    handleRunRewrite(instr.trim(), false, true);
  });

  // 光标插写
  document.getElementById('ns-open-inline-insert-btn')?.addEventListener('click', () => {
    const bar = document.getElementById('ns-inline-insert-bar');
    const ctxEl = document.getElementById('ns-inline-insert-ctx');
    const ed = document.getElementById('ns-editor-textarea');
    if (!bar) return;
    const pos = ed?.selectionStart ?? (getActiveChapter().content || '').length;
    const txt = ed?.value || '';
    const beforeSnippet = txt.slice(Math.max(0, pos - 16), pos).replace(/\s+/g, ' ');
    const afterSnippet = txt.slice(pos, Math.min(txt.length, pos + 16)).replace(/\s+/g, ' ');
    if (ctxEl) {
      ctxEl.textContent = `光标插写位置：「…${beforeSnippet || '章首'} ｜ ${afterSnippet || '章末'}…」`;
    }
    bar.classList.remove('ns-hidden');
    document.getElementById('ns-inline-insert-input')?.focus();
  });
  document.getElementById('ns-close-inline-insert-btn')?.addEventListener('click', () =>
    document.getElementById('ns-inline-insert-bar')?.classList.add('ns-hidden')
  );
  document.getElementById('ns-run-inline-insert-btn')?.addEventListener('click', () => handleRunInlineInsert(false));
  document.getElementById('ns-inline-insert-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleRunInlineInsert(false);
    }
  });

  // 正文 O(1) 零卡顿输入热路径 + 划词悬浮改写气泡
  const editor = document.getElementById('ns-editor-textarea');
  editor?.addEventListener('input', () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    const { chapterWords, totalWords } = updateChapterWordCacheIncremental(book, ch, editor.value);
    ch.updatedAt = Date.now();
    const badge = document.getElementById('ns-stats-badge');
    if (badge) badge.textContent = `本章 ${chapterWords.toLocaleString('zh-CN')} 字 · 全书 ${formatWordCount(totalWords)}`;
    const activeW = document.querySelector('#ns-chapter-list .ns-chapter-item.ns-active .ns-ch-words-span');
    if (activeW) activeW.textContent = `${chapterWords.toLocaleString('zh-CN')} 字`;
    const onboard = document.getElementById('ns-onboarding-strip');
    if (onboard) onboard.classList.toggle('ns-hidden', !(book.chapters.length === 1 && totalWords === 0 && !runtimeState.zenMode));
    saveCurrentBookDebounced(650);
  });
  const syncEditorSelection = () => {
    if (!editor) return;
    const ch = getActiveChapter();
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? 0;
    if (end > start && editor.value.slice(start, end).trim().length > 0) {
      runtimeState.selection = { chapterId: ch.id, start, end, text: editor.value.slice(start, end) };
      showFloatRewriteBar();
    } else {
      runtimeState.selection = { chapterId: null, start: 0, end: 0, text: '' };
      hideFloatRewriteBar();
    }
  };
  let mobileSelTimer = null;
  editor?.addEventListener('mouseup', (e) => {
    lastPointerPos = { x: e.clientX, y: e.clientY };
    syncEditorSelection();
  });
  editor?.addEventListener('touchend', () => {
    clearTimeout(mobileSelTimer);
    mobileSelTimer = setTimeout(syncEditorSelection, 120);
  });
  document.addEventListener('selectionchange', () => {
    if (!runtimeState.isOpen || document.activeElement !== editor) return;
    clearTimeout(mobileSelTimer);
    mobileSelTimer = setTimeout(syncEditorSelection, 140);
  });
  editor?.addEventListener('keyup', (e) => {
    if (e.shiftKey || e.key.startsWith('Arrow')) syncEditorSelection();
  });
  editor?.addEventListener('scroll', () => {
    if (!isMobileViewport()) hideFloatRewriteBar();
  });

  document.getElementById('ns-float-custom-toggle')?.addEventListener('click', () => {
    const row = document.getElementById('ns-float-custom-row');
    row?.classList.toggle('ns-hidden');
    if (row && !row.classList.contains('ns-hidden')) document.getElementById('ns-rewrite-instruction')?.focus();
  });
  document.getElementById('ns-float-close-btn')?.addEventListener('click', hideFloatRewriteBar);
  document.getElementById('ns-rewrite-btn')?.addEventListener('click', () => {
    hideFloatRewriteBar();
    handleRunRewrite(null, false);
  });
  document.getElementById('ns-rewrite-instruction')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      hideFloatRewriteBar();
      handleRunRewrite(null, false);
    }
  });

  // 底部导演坞（出场角色/场景基调条 + 卡文 3 走向）
  document.getElementById('ns-toggle-director-chips-btn')?.addEventListener('click', () => {
    runtimeState.sceneDirector.open = !runtimeState.sceneDirector.open;
    renderSceneDirectorChips(getCurrentBook());
  });
  document.getElementById('ns-director-clear-btn')?.addEventListener('click', () => {
    runtimeState.sceneDirector.selectedCharacterIds = [];
    runtimeState.sceneDirector.toneTags = [];
    renderSceneDirectorChips(getCurrentBook());
  });
  document.getElementById('ns-gen-branches-btn')?.addEventListener('click', handleGeneratePlotBranches);
  document.getElementById('ns-branches-regen-btn')?.addEventListener('click', handleGeneratePlotBranches);
  document.getElementById('ns-branches-close-btn')?.addEventListener('click', () =>
    document.getElementById('ns-branches-tray')?.classList.add('ns-hidden')
  );
  document.getElementById('ns-next-beat')?.addEventListener('input', (e) => {
    getActiveChapter().nextBeat = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-next-beat')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleRunContinuation(false);
    }
  });
  document.getElementById('ns-continue-words-select')?.addEventListener('change', (e) => {
    getSettings().targetContinueWords = Number(e.target.value) || 0;
    saveSettings();
  });
  document.getElementById('ns-continue-btn')?.addEventListener('click', () => handleRunContinuation(false));

  // 审阅抽屉按钮与滚动状态监听
  // 主稿纸阅读模式与上下章快捷翻页
  document.getElementById('ns-prev-chapter-btn')?.addEventListener('click', () => stepActiveChapter(-1));
  document.getElementById('ns-next-chapter-btn')?.addEventListener('click', () => stepActiveChapter(1));
  document.getElementById('ns-toggle-read-mode-btn')?.addEventListener('click', () => setEditorReadMode(!runtimeState.editorReadMode));
  document.getElementById('ns-editor-reader')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    if (btn.classList.contains('ns-reader-prev-btn')) return stepActiveChapter(-1);
    if (btn.classList.contains('ns-reader-next-btn')) return stepActiveChapter(1);
    if (btn.classList.contains('ns-reader-edit-btn')) {
      setEditorReadMode(false);
      document.getElementById('ns-editor-textarea')?.focus();
      return;
    }
    if (btn.classList.contains('ns-reader-add-next-btn')) {
      const book = getCurrentBook();
      const active = getActiveChapter(book);
      const nextCh = createEmptyChapter(book.chapters.length + 1, {}, active.volumeId);
      book.chapters.push(nextCh);
      reorderBookChaptersByVolumes(book);
      recomputeBookWordCache(book);
      switchActiveChapter(nextCh.id);
      notify('success', `已新建「${nextCh.title}」`);
    }
  });

  // 审阅抽屉按钮、分段截断与带意见重抽监听
  let diffDebounce = null;
  document.getElementById('ns-review-body-scroll')?.addEventListener('scroll', (e) => {
    handleReviewScrollCheck(e.currentTarget);
  });
  document.getElementById('ns-review-new-text')?.addEventListener('scroll', (e) => {
    handleReviewScrollCheck(e.currentTarget);
  });
  document.getElementById('ns-review-prose-view')?.addEventListener('click', (e) => {
    const rev = runtimeState.review;
    if (!rev.active || rev.isStreaming || rev.editMode) return;
    const trimBtn = e.target?.closest?.('.ns-para-trim-btn');
    if (trimBtn) {
      e.stopPropagation();
      applyReviewParagraphCutoff(Number(trimBtn.dataset.paraIdx), false);
      return;
    }
    const acceptParaBtn = e.target?.closest?.('.ns-para-accept-btn');
    if (acceptParaBtn) {
      e.stopPropagation();
      applyReviewParagraphCutoff(Number(acceptParaBtn.dataset.paraIdx), true);
      return;
    }
    const paraEl = e.target?.closest?.('p.ns-review-para-pickable');
    if (!paraEl) return;
    const pIdx = Number(paraEl.dataset.paraIdx);
    if (!Number.isFinite(pIdx)) return;
    rev.selectedParaIdx = rev.selectedParaIdx === pIdx ? -1 : pIdx;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-scroll-bottom-btn')?.addEventListener('click', () => {
    streamUserScrolledUp = false;
    updateReviewJumpBottomUI();
    scrollReviewToBottom(true);
  });
  document.getElementById('ns-review-edit-toggle-btn')?.addEventListener('click', () => {
    const rev = runtimeState.review;
    if (!rev.active || rev.isStreaming) return;
    if (rev.editMode) syncCurrentReviewTextareaToCandidate();
    rev.editMode = !rev.editMode;
    rev.userToggledEditMode = true;
    rev.selectedParaIdx = -1;
    renderReviewDrawerUI();
    if (rev.editMode) {
      const ta = document.getElementById('ns-review-new-text');
      if (ta) {
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      }
    }
  });
  document.getElementById('ns-review-expand-btn')?.addEventListener('click', () => {
    const rev = runtimeState.review;
    if (!rev.active) return;
    if (rev.editMode) syncCurrentReviewTextareaToCandidate();
    rev.expanded = !rev.expanded;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-refine-toggle-btn')?.addEventListener('click', () => {
    const rev = runtimeState.review;
    if (!rev.active || rev.isStreaming) return;
    rev.refineOpen = !rev.refineOpen;
    renderReviewDrawerUI();
    if (rev.refineOpen) {
      const inp = document.getElementById('ns-review-refine-input');
      if (inp) {
        inp.focus();
        inp.select();
      }
    }
  });
  const triggerRefineReroll = () => {
    const rev = runtimeState.review;
    if (!rev.active || rev.isStreaming) return;
    const inp = document.getElementById('ns-review-refine-input');
    const feedback = (inp?.value || '').trim();
    if (inp) inp.value = '';
    rev.refineOpen = false;
    const m = rev.mode;
    if (m === 'continue') {
      handleRunContinuation(true, feedback);
    } else if (m === 'insert') {
      const merged = [rev.lastInstruction, feedback].filter(Boolean).join('；额外修正：');
      handleRunInlineInsert(true, merged);
    } else {
      const merged = [rev.lastInstruction, feedback].filter(Boolean).join('；额外修正：');
      handleRunRewrite(merged, true);
    }
  };
  document.getElementById('ns-review-refine-run-btn')?.addEventListener('click', triggerRefineReroll);
  document.getElementById('ns-review-refine-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      triggerRefineReroll();
    }
  });
  document.getElementById('ns-review-new-text')?.addEventListener('input', () => {
    syncCurrentReviewTextareaToCandidate();
    if (runtimeState.review.showInlineDiff) {
      clearTimeout(diffDebounce);
      diffDebounce = setTimeout(renderReviewDrawerUI, 120);
    }
  });
  document.getElementById('ns-review-diff-toggle-btn')?.addEventListener('click', () => {
    syncCurrentReviewTextareaToCandidate();
    runtimeState.review.showInlineDiff = !runtimeState.review.showInlineDiff;
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-prev-cand-btn')?.addEventListener('click', () => {
    if (runtimeState.review.isStreaming || runtimeState.review.activeCandidateIdx <= 0) return;
    syncCurrentReviewTextareaToCandidate();
    runtimeState.review.activeCandidateIdx--;
    runtimeState.review.selectedParaIdx = -1;
    persistActiveReviewDraft();
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-next-cand-btn')?.addEventListener('click', () => {
    if (runtimeState.review.isStreaming || runtimeState.review.activeCandidateIdx >= runtimeState.review.candidates.length - 1) return;
    syncCurrentReviewTextareaToCandidate();
    runtimeState.review.activeCandidateIdx++;
    runtimeState.review.selectedParaIdx = -1;
    persistActiveReviewDraft();
    renderReviewDrawerUI();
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
    rev.selectedParaIdx = -1;
    persistActiveReviewDraft();
    renderReviewDrawerUI();
  });
  document.getElementById('ns-review-abort-btn')?.addEventListener('click', () => {
    if (abortActiveRoutedRequest()) {
      notify('info', '已中止生成');
    }
  });
  document.getElementById('ns-review-accept-btn')?.addEventListener('click', handleAcceptReview);
  document.getElementById('ns-review-discard-btn')?.addEventListener('click', closeReviewDrawer);
  document.getElementById('ns-review-retry-btn')?.addEventListener('click', () => {
    const m = runtimeState.review.mode;
    if (m === 'continue') handleRunContinuation(true, runtimeState.review.lastInstruction || '');
    else if (m === 'insert') handleRunInlineInsert(true, runtimeState.review.lastInstruction || '');
    else handleRunRewrite(runtimeState.review.lastInstruction, true);
  });
  document.getElementById('ns-review-strict-retry-btn')?.addEventListener('click', () => {
    const m = runtimeState.review.mode;
    notify('info', '已临时叠加「严格破限〖严〗+ 断稿接笔」重抽一版…');
    if (m === 'continue') handleRunContinuation(true, runtimeState.review.lastInstruction || '', true);
    else if (m === 'insert') handleRunInlineInsert(true, runtimeState.review.lastInstruction || '', true);
    else handleRunRewrite(runtimeState.review.lastInstruction, true, false, true);
  });

  // 右栏导演与故事板事件
  document.getElementById('ns-rtab-beats')?.addEventListener('click', () => switchRightPanelTab('beats'));
  document.getElementById('ns-rtab-bible')?.addEventListener('click', () => switchRightPanelTab('bible'));
  document.getElementById('ns-chapter-outline')?.addEventListener('input', (e) => {
    getActiveChapter().outline = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-gen-beats-btn')?.addEventListener('click', handleGenerateChapterBeats);
  document.getElementById('ns-add-beat-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    if (!Array.isArray(ch.beats)) ch.beats = [];
    ch.beats.push({ id: uid('beat'), text: '', done: false });
    saveCurrentBookDebounced();
    renderBeatsList(book, ch);
    const lastTa = document.querySelector('#ns-beats-list .ns-beat-card:last-child .ns-beat-textarea');
    lastTa?.focus();
  });

  document.getElementById('ns-auto-bible-cb')?.addEventListener('change', (e) => {
    getSettings().autoSilentStoryBible = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-refresh-bible-btn')?.addEventListener('click', () => runStoryBibleUpdate(null, true));
  document.getElementById('ns-global-synopsis')?.addEventListener('input', (e) => {
    getCurrentBook().globalSynopsis = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-chapter-summary')?.addEventListener('input', (e) => {
    getActiveChapter().summary = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-batch-prior-summary-btn')?.addEventListener('click', () => handleBatchGenerateSummaries('prior'));
  document.getElementById('ns-add-char-card-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    if (!Array.isArray(book.characterCards)) book.characterCards = [];
    book.characterCards.unshift({ id: uid('chr'), name: '', role: '角色', state: '', relations: '', updatedAt: Date.now() });
    saveCurrentBookDebounced();
    renderStoryBiblePanel(book, getActiveChapter(book));
    renderSceneDirectorChips(book);
    document.querySelector('#ns-char-cards-list .ns-char-name-inp')?.focus();
  });
  document.getElementById('ns-add-thread-quick-btn')?.addEventListener('click', () => {
    const title = globalThis.prompt('输入新伏笔或未解线索标题：', '');
    if (!title?.trim()) return;
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    if (!Array.isArray(book.plotThreads)) book.plotThreads = [];
    book.plotThreads.unshift({
      id: uid('thr'),
      type: 'foreshadow',
      title: title.trim(),
      status: 'active',
      injectMode: 'guard',
      plantedChapterId: ch.id,
      plantedChapterTitle: ch.title,
      resolvedChapterTitle: '',
      latestNote: '',
      updatedAt: Date.now(),
    });
    saveCurrentBookDebounced();
    renderStoryBiblePanel(book, ch);
  });
}

/* ---------------- 酒馆扩展设置面板、魔法棒菜单与斜杠命令 ---------------- */

async function mountExtensionSettings() {
  const settings = getSettings();
  let html = '';
  try {
    const resp = await fetch(new URL('./settings.html', import.meta.url));
    if (resp.ok) html = await resp.text();
  } catch {
    // fallback below
  }
  if (!html) {
    html = '<div class="novel-studio-settings"><button id="ns-open-studio-settings-btn" class="menu_button" type="button">打开小说工作台</button></div>';
  }
  const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
  if (container) container.insertAdjacentHTML('beforeend', html);

  document.getElementById('ns-open-studio-settings-btn')?.addEventListener('click', () => toggleStudio(true));
  document.getElementById('ns-open-preset-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openStudioDrawer('settings', 'preset');
  });
  document.getElementById('ns-open-router-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openStudioDrawer('settings', 'router');
  });
  document.getElementById('ns-open-consistency-settings-btn')?.addEventListener('click', () => {
    toggleStudio(true);
    openStudioDrawer('consistency');
  });
  document.getElementById('ns-refresh-profiles-settings-btn')?.addEventListener('click', () => {
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
    notify('info', '已刷新配置档列表');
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

  const bindCb = (id, key, onChange) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = Boolean(settings[key]);
    el.addEventListener('change', () => {
      settings[key] = el.checked;
      saveSettings();
      onChange?.(el.checked);
    });
  };
  bindCb('ns-setting-floating-btn', 'showFloatingBtn', (v) => {
    const btn = document.getElementById('ns-quick-launch-btn');
    if (btn) btn.style.display = v ? 'inline-flex' : 'none';
  });
  bindCb('ns-setting-enable-streaming', 'enableStreaming');
  bindCb('ns-setting-asst-continuation', 'assistantContinuationMode');
  bindCb('ns-setting-auto-bible', 'autoSilentStoryBible');
  bindCb('ns-setting-follow-chat', 'followChatBook');
  bindCb('ns-setting-strip-think', 'stripThinkTags');
}

function mountWandMenuEntry() {
  const menu = document.getElementById('extensionsMenu');
  if (!menu || document.getElementById('ns-wand-menu-item')) return;
  const item = document.createElement('div');
  item.id = 'ns-wand-menu-item';
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = '<div class="fa-solid fa-feather-pointed extensionsMenuExtensionButton"></div><span>小说工作台 (Novel Studio)</span>';
  item.addEventListener('click', () => {
    toggleStudio(true);
    menu.style.display = 'none';
  });
  menu.appendChild(item);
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
        helpString: '打开沉浸式小说工作台 (Novel Studio v3.0)',
      })
    );
  } catch {
    // ignore
  }
}

/* ---------------- 模块回调桥接与初始化入口 ---------------- */

registerStateUICallbacks({
  onAfterSave: (savedBook) => {
    if (runtimeState.isOpen) patchActiveBookSelectOption(savedBook || getCurrentBook());
  },
  onUndoChanged: () => updateUndoButtonUI(),
});

registerDrawerWorkspaceActions({
  switchBookFromShelf,
  renderStudioAll,
  updateTopNavStatusIndicators,
  updateCommandDockModeUI,
  setGeneratingUI,
  refreshQuickBookSelect,
  switchActiveChapter,
  importChaptersFromChatFloors,
  pushActiveChapterToChat,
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
          if (runtimeState.isGenerating || runtimeState.ingest.running) return;
          await initOrSyncBookshelf(true);
          if (runtimeState.isOpen) await renderStudioAll();
        });
      }
      const refreshRoutes = () => {
        refreshSettingsProfileDropdowns();
        if (runtimeState.isOpen) updateTopNavStatusIndicators();
        if (runtimeState.activeDrawer === 'settings') {
          renderRouterFields();
          renderPresetBridgePane(false);
        }
      };
      if (ctx.event_types.CONNECTION_PROFILE_LOADED) ctx.eventSource.on(ctx.event_types.CONNECTION_PROFILE_LOADED, refreshRoutes);
      if (ctx.event_types.MAIN_API_CHANGED) ctx.eventSource.on(ctx.event_types.MAIN_API_CHANGED, refreshRoutes);
    }
    console.log('[NovelStudio] v4.0.0 沉浸式小说拆书与魔改工作台已就绪');
  } catch (err) {
    console.error('[NovelStudio] 初始化失败:', err);
  }
});
