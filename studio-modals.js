/**
 * SillyTavern - Novel Studio (v3.0.0)
 * 轻量按需抽屉模块：仅保留 4 个高频工具抽屉（书架与导入导出 / 世界书同步 / 改错名与标准词表 / 预设路由与偏好）
 * 彻底取代旧版 10-Tab 全屏后台弹窗，平时零存在感，打开即用。
 */

import {
  iconSvg,
  getSTContext,
  notify,
  uid,
  countWords,
  formatWordCount,
  formatTime,
  escapeHtml,
  validateImportableFile,
  decodeFileSmart,
  copyTextToClipboard,
  triggerBrowserDownload,
} from './utils.js';

import {
  dbListBookMetas,
  dbGetBook,
  dbSaveBook,
  dbDeleteBook,
  dbListSnapshots,
  dbGetSnapshot,
  dbDeleteSnapshot,
  dbCreateSnapshot,
  summarizeBookMeta,
} from './db.js';

import {
  DEFAULT_BOILERPLATE_STYLE,
  parseRobustLLMJson,
  buildVoiceExtractionRequest,
  parseVoiceExtractionResult,
  resolveUnifiedStyleText,
} from './extractors.js';

import {
  PRESET_SOURCE_BUILTIN,
  PRESET_SOURCE_UPLOADED,
  normalizePresetBridgeConfig,
  resolveEffectivePresetSource,
  resolveEffectiveEntryIds,
  resolveActiveModelForPreset,
  resolveAutoMatchedTailEntryId,
  listTavernPresets,
  loadTavernPresetData,
  parsePresetPromptEntries,
  recommendWritingEntryIds,
  extractStandaloneRegexArrayFromJson,
  parsePresetRegexScripts,
  recommendProseRegexIds,
  applyBorrowedRegexScripts,
  getEffectiveUploadedRegexScripts,
  saveUploadedPresetAsset,
  saveUploadedRegexAsset,
  clearUploadedRegexAsset,
} from './preset-bridge.js';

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

import { estimateTokens, normalizeWIOverrides } from './context-engine.js';

import {
  TASK_META,
  isConnectionManagerAvailable,
  listConnectionProfiles,
  describeTaskRoute,
  testProfileConnectivity,
  abortActiveRoutedRequest,
} from './llm-router.js';

import {
  buildChapterIngestRequest,
  parseChapterIngestResult,
  applyChapterIngestResult,
  normalizeIngestPool,
  buildWorldInfoPolishRequest,
  parseWorldInfoPolishResult,
  buildSynopsisAndArcPlanRequest,
  parseArcPlanResult,
  createWhatIfForkBook,
} from './book-pipeline.js';

import {
  runtimeState,
  createEmptyVolume,
  createEmptyChapter,
  createDefaultVoiceProfile,
  createDefaultBook,
  syncBookUnifiedStyle,
  normalizeBookStructure,
  reorderBookChaptersByVolumes,
  recomputeBookWordCache,
  getChapterWordsFast,
  getBookTotalWordsFast,
  getSettings,
  saveSettings,
  getDefaultBoundWorldName,
  getCurrentBook,
  saveCurrentBookDebounced,
  cancelPendingBookSave,
  createSafetySnapshotNow,
  getActiveChapter,
  getChapterVolume,
  pushUndoSnapshot,
  listAvailableWorldBooks,
  loadWorldBookData,
  saveWorldBookData,
  createStandardWIEntry,
  findMatchingExistingWIEntry,
  loadBoundWorldEntriesForConsistency,
  splitNovelIntoChapters,
  formatNovelExport,
  listCloudSyncedBooks,
  uploadBookToTavernServer,
  downloadBookFromTavernServer,
  removeCloudSyncEntry,
} from './state.js';

import {
  buildWIExtractionRequest,
  buildVolumeSummaryRequest,
  callTavernLLM,
  computeCurrentInspectorReport,
} from './prompt-builder.js';

const workspaceActions = {
  switchBookFromShelf: null,
  renderStudioAll: null,
  updateTopNavStatusIndicators: null,
  updateCommandDockModeUI: null,
  setGeneratingUI: null,
  refreshQuickBookSelect: null,
  switchActiveChapter: null,
  importChaptersFromChatFloors: null,
  pushActiveChapterToChat: null,
};

export function registerDrawerWorkspaceActions(actions = {}) {
  Object.assign(workspaceActions, actions);
}

const switchBookFromShelf = (...a) => workspaceActions.switchBookFromShelf?.(...a);
const renderStudioAll = (...a) => workspaceActions.renderStudioAll?.(...a);
const updateTopNavStatusIndicators = (...a) => workspaceActions.updateTopNavStatusIndicators?.(...a);
const updateCommandDockModeUI = (...a) => workspaceActions.updateCommandDockModeUI?.(...a);
const setGeneratingUI = (...a) => workspaceActions.setGeneratingUI?.(...a);
const refreshQuickBookSelect = (...a) => workspaceActions.refreshQuickBookSelect?.(...a);
const switchActiveChapter = (...a) => workspaceActions.switchActiveChapter?.(...a);
const importChaptersFromChatFloors = (...a) => workspaceActions.importChaptersFromChatFloors?.(...a);
const pushActiveChapterToChat = (...a) => workspaceActions.pushActiveChapterToChat?.(...a);

const DRAWER_TITLES = Object.freeze({
  ingest: '全书一键拆书向导（摘要 · 细纲 · 世界书 · 人物）',
  planner: '大纲规划与任意章节魔改分叉',
  shelf: '书架、快照与导入导出',
  wi: '世界书提取与同步',
  consistency: '术语一致与批量改错名',
  settings: '预设、模型路由与写作偏好',
});

/* ---------------- 轻量抽屉容器 DOM ---------------- */

export function buildDrawerModalElement() {
  const modal = document.createElement('div');
  modal.id = 'ns-drawer-modal';
  modal.className = 'ns-modal-backdrop ns-hidden';
  modal.innerHTML = `
    <div class="ns-sheet-dialog" role="dialog" aria-modal="true">
      <header class="ns-sheet-header">
        <div class="ns-sheet-header-left">
          <span id="ns-sheet-title" class="ns-sheet-title">工具抽屉</span>
          <div class="ns-sheet-switcher">
            <button class="ns-sheet-pill" type="button" data-open-drawer="ingest">全书拆书</button>
            <button class="ns-sheet-pill" type="button" data-open-drawer="planner">大纲/魔改</button>
            <button class="ns-sheet-pill" type="button" data-open-drawer="shelf">书架导入</button>
            <button class="ns-sheet-pill" type="button" data-open-drawer="wi">世界书</button>
            <button class="ns-sheet-pill" type="button" data-open-drawer="consistency">改错名</button>
            <button class="ns-sheet-pill" type="button" data-open-drawer="settings">预设/设置</button>
          </div>
        </div>
        <button id="ns-close-drawer-btn" class="ns-icon-btn" type="button" title="关闭 (Esc)">
          ${iconSvg('close')}
        </button>
      </header>

      <div class="ns-sheet-body">
        <!-- 抽屉 0：全书一键拆书向导（导入后自动打开 / 随时重开断点续跑） -->
        <section id="ns-drawer-ingest" class="ns-drawer-pane ns-hidden" data-drawer-pane="ingest">
          <div class="ns-card ns-stack-sm">
            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
              <div>
                <strong style="font-size:13.5px;">单章合并提炼流水线（1 章仅 1 次请求，省 75%+ 额度）</strong>
                <div id="ns-ing-book-overview" style="font-size:12px; color:var(--ns-text-muted); margin-top:2px;"></div>
              </div>
              <span id="ns-ing-route-badge" class="ns-pill-tag ns-pill-accent">副通道</span>
            </div>

            <div class="ns-three-col">
              <div>
                <div class="ns-field-label"><span>拆书章节范围</span></div>
                <select id="ns-ing-scope-select" class="ns-select">
                  <option value="all">全部有效章节</option>
                  <option value="imported">刚导入的章节</option>
                  <option value="missing">仅缺失摘要或细纲的章节</option>
                  <option value="custom">自定义章节区间</option>
                </select>
              </div>
              <div id="ns-ing-custom-range-wrap" class="ns-hidden">
                <div class="ns-field-label"><span>起止章号（含首尾）</span></div>
                <div style="display:flex; gap:6px; align-items:center;">
                  <input id="ns-ing-from-ch" class="ns-input" type="number" min="1" value="1" />
                  <span style="color:var(--ns-text-muted);">~</span>
                  <input id="ns-ing-to-ch" class="ns-input" type="number" min="1" value="20" />
                </div>
              </div>
              <div>
                <div class="ns-field-label"><span>摘要详略档位（同步全局摘要）</span></div>
                <select id="ns-ing-detail-select" class="ns-select">
                  <option value="compact">精简（200~350字 · 省上下文）</option>
                  <option value="detailed" selected>详尽（400~650字 · 推荐默认）</option>
                  <option value="rich">超详（700~1100字 · 大章与深度魔改）</option>
                </select>
              </div>
              <div>
                <div class="ns-field-label"><span>写入目标世界书</span></div>
                <div style="display:flex; gap:5px;">
                  <select id="ns-ing-wi-book-select" class="ns-select"></select>
                  <button id="ns-ing-create-book-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="按当前书名新建并绑定专属世界书">+新建</button>
                </div>
              </div>
              <div>
                <div class="ns-field-label"><span>拆书并发度（按章序有序合盘）</span></div>
                <select id="ns-ing-concurrency-select" class="ns-select">
                  <option value="1" selected>1 路串行（最稳 · 逐章累积人物与词条）</option>
                  <option value="2">2 路并发（约 2 倍提速 · 推荐）</option>
                  <option value="3">3 路并发（约 3 倍极速 · 适合高限额 API）</option>
                </select>
              </div>
            </div>

            <div class="ns-ing-checks-box">
              <div class="ns-field-label"><span>自由勾选本次要提取的内容</span></div>
              <div class="ns-ing-checks-grid">
                <label class="ns-inline-check"><input id="ns-ing-cb-summary" type="checkbox" checked /> 每章前情摘要</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-outline" type="checkbox" checked /> 每章结构化细纲</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-wi" type="checkbox" checked /> 全书世界书（自动跨章合并去重）</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-chars" type="checkbox" checked /> 人物实时状态卡</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-threads" type="checkbox" checked /> 伏笔与未解线索</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-synopsis" type="checkbox" checked /> 拆完自动归纳全书总纲</label>
                <label class="ns-inline-check"><input id="ns-ing-cb-voice" type="checkbox" checked /> 自动提炼原著文风标本</label>
                <label class="ns-inline-check" title="勾选后，若章节已有摘要或细纲不会覆盖原值，但仍会继续补充世界书/人物"><input id="ns-ing-skip-existing-cb" type="checkbox" checked /> 保留已有摘要/细纲不覆盖</label>
              </div>
            </div>

            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px; padding-top:4px;">
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button id="ns-ing-start-btn" class="ns-btn ns-btn-primary" type="button">${iconSvg('play', true)}<span>开始全书拆书</span></button>
                <button id="ns-ing-pause-btn" class="ns-btn ns-btn-subtle ns-hidden" type="button">${iconSvg('pause', true)}<span>本章后暂停</span></button>
                <button id="ns-ing-stop-btn" class="ns-btn ns-btn-danger ns-hidden" type="button">立即中止</button>
                <button id="ns-ing-retry-failed-btn" class="ns-btn ns-btn-subtle ns-hidden" type="button">重试失败章</button>
              </div>
              <span id="ns-ing-stats-pill" style="font-size:12px; color:var(--ns-text-secondary);"></span>
            </div>

            <div id="ns-ing-progress-wrap" class="ns-ing-progress-wrap ns-hidden">
              <div class="ns-row-between" style="font-size:12px;">
                <span id="ns-ing-progress-text">准备中...</span>
                <span id="ns-ing-progress-pct" style="font-weight:600; color:var(--ns-accent);">0%</span>
              </div>
              <div class="ns-progress-track"><div id="ns-ing-progress-bar" class="ns-progress-fill" style="width:0%;"></div></div>
              <div id="ns-ing-log-list" class="ns-ing-log-list"></div>
            </div>
          </div>

          <div class="ns-card ns-stack-sm">
            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
              <div>
                <strong id="ns-ing-pool-title" style="font-size:13px;">全书聚合世界书候选池（0 条）</strong>
                <div style="font-size:11.5px; color:var(--ns-text-muted);">拆书每完成一章自动落盘保存，刷新不丢失；同名/重叠关键词条目已自动合并去重。</div>
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button id="ns-ing-polish-wi-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="让副通道对跨章拼接的碎片条目做一次深度去重与润色压缩">${iconSvg('sparkles', true)} AI 精炼合并</button>
                <button id="ns-ing-pool-select-all-btn" class="ns-text-link" type="button">全选</button>
                <button id="ns-ing-pool-clear-btn" class="ns-text-link" type="button" style="color:var(--ns-danger);">清空池</button>
                <button id="ns-ing-sync-wi-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button" disabled>一键写入绑定世界书</button>
              </div>
            </div>
            <div id="ns-ing-pool-list" class="ns-stack-sm"></div>
          </div>
        </section>

        <!-- 抽屉 0.5：大纲规划与任意章节魔改分叉 -->
        <section id="ns-drawer-planner" class="ns-drawer-pane ns-hidden" data-drawer-pane="planner">
          <div class="ns-sub-bar">
            <div class="ns-segmented">
              <button id="ns-plan-seg-outline" class="ns-seg-btn ns-active" type="button">全书总纲与后续规划</button>
              <button id="ns-plan-seg-fork" class="ns-seg-btn" type="button">任意章节魔改分叉 (What-If)</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="ns-plan-gen-synopsis-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">${iconSvg('sparkles', true)} AI 归纳全书总纲</button>
              <button id="ns-plan-archive-vols-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">补全分卷归档</button>
            </div>
          </div>

          <div id="ns-plan-outline-view" class="ns-stack">
            <div class="ns-card ns-stack-sm">
              <div class="ns-field-label"><span>全书总纲与核心冲突（常驻续写顶层上下文）</span></div>
              <textarea id="ns-plan-synopsis-input" class="ns-textarea" rows="3" placeholder="概括全书世界观、主角目标与核心冲突（或点右上「AI 归纳全书总纲」一键提炼）..."></textarea>
            </div>

            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
                <strong style="font-size:13px;">AI 续写后续章节大纲</strong>
                <div style="display:flex; gap:6px; align-items:center;">
                  <select id="ns-plan-count-select" class="ns-select" style="width:auto;">
                    <option value="3">接下来 3 章</option>
                    <option value="5" selected>接下来 5 章</option>
                    <option value="8">接下来 8 章</option>
                    <option value="10">接下来 10 章</option>
                  </select>
                  <button id="ns-plan-gen-next-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">${iconSvg('sparkles', true)} 生成后续大纲</button>
                </div>
              </div>
              <input id="ns-plan-direction-input" class="ns-input" type="text" placeholder="可选：输入你想要的后续剧情走向、新角色登场或高潮事件（留空则顺前文自然推进）..." />
              <div id="ns-plan-preview-wrap" class="ns-stack-sm ns-hidden">
                <div class="ns-row-between">
                  <span style="font-size:12px; color:var(--ns-gold);">已规划后续新章草案（可直接微调标题与细纲）：</span>
                  <button id="ns-plan-apply-next-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button">一键批量追加为新章节</button>
                </div>
                <div id="ns-plan-preview-list" class="ns-stack-sm"></div>
              </div>
            </div>

            <div class="ns-stack-sm">
              <div class="ns-field-label"><span id="ns-plan-timeline-title">全书章节细纲时间轴</span></div>
              <div id="ns-plan-timeline-list" class="ns-stack-sm"></div>
            </div>
          </div>

          <div id="ns-plan-fork-view" class="ns-stack ns-hidden">
            <div class="ns-card ns-stack">
              <div>
                <strong style="font-size:13.5px;">从任意章节创建「魔改分叉平行世界线」</strong>
                <div style="font-size:12px; color:var(--ns-text-muted); margin-top:3px;">
                  自动完整保留第 1 ~ N 章的原著前情、摘要、世界书绑定、词表与人物状态卡，克隆为一本独立分叉新书并剪除后续原著章节——原书毫发无损，续写时持续锁定你的魔改硬前提。
                </div>
              </div>
              <div class="ns-two-col">
                <div>
                  <div class="ns-field-label"><span>选择分叉起始章节（从哪一章开始改写）</span></div>
                  <select id="ns-fork-chapter-select" class="ns-select"></select>
                </div>
                <div>
                  <div class="ns-field-label"><span>分叉新书书名</span></div>
                  <input id="ns-fork-title-input" class="ns-input" type="text" placeholder="例如：剑来 · 廊桥反杀线" />
                </div>
              </div>
              <div>
                <div class="ns-field-label"><span>魔改分叉核心设定（改变命运的关键转折 / 换CP / 改结局 / 新金手指）</span></div>
                <textarea id="ns-fork-premise-input" class="ns-textarea" rows="3" placeholder="例如：主角在本章提前识破反派布局，没有交出秘宝，反而联手宿敌反杀并提前离开小镇..."></textarea>
              </div>
              <label class="ns-inline-check" style="font-size:12.5px;">
                <input id="ns-fork-keep-prose-cb" type="checkbox" />
                <span>保留该分叉章原有正文（不勾选则清空该章正文以便全新重写，第 1 ~ N-1 章正文始终完整保留）</span>
              </label>
              <div style="display:flex; justify-content:flex-end; gap:8px; flex-wrap:wrap;">
                <button id="ns-fork-create-btn" class="ns-btn ns-btn-subtle" type="button">${iconSvg('gitBranch', true)} 创建独立分叉新书</button>
                <button id="ns-fork-create-plan-btn" class="ns-btn ns-btn-primary" type="button">${iconSvg('sparkles', true)} 创建分叉并规划后续 5 章</button>
              </div>
            </div>
          </div>
        </section>

        <!-- 抽屉 1：书架、快照、本地导入导出与聊天楼层 -->
        <section id="ns-drawer-shelf" class="ns-drawer-pane" data-drawer-pane="shelf">
          <div class="ns-sub-bar">
            <div class="ns-segmented">
              <button id="ns-shelf-seg-books" class="ns-seg-btn ns-active" type="button">书架与快照</button>
              <button id="ns-shelf-seg-import" class="ns-seg-btn" type="button">导入小说</button>
              <button id="ns-shelf-seg-export" class="ns-seg-btn" type="button">合并导出</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="ns-shelf-new-book-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">新建小说</button>
              <button id="ns-shelf-dup-book-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">复制当前书</button>
              <button id="ns-shelf-manual-snap-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">存快照</button>
            </div>
          </div>

          <div id="ns-shelf-books-view" class="ns-stack">
            <div class="ns-two-col">
              <div class="ns-stack">
                <div class="ns-field-label">
                  <span id="ns-shelf-books-count">本地书架</span>
                  <button id="ns-shelf-bind-chat-btn" class="ns-text-link" type="button">关联当前聊天</button>
                </div>
                <div id="ns-shelf-books-list" class="ns-stack-sm"></div>
              </div>
              <div class="ns-stack">
                <div class="ns-field-label"><span id="ns-shelf-snaps-title">历史去重快照</span></div>
                <div id="ns-shelf-snaps-list" class="ns-stack-sm"></div>
              </div>
            </div>
            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
                <div>
                  <strong style="font-size:13px;">手机 ↔ 电脑跨端云同步（酒馆服务端）</strong>
                  <div style="font-size:11.5px; color:var(--ns-text-muted); margin-top:2px;">
                    将完整工程（正文 / 细纲 / 摘要 / 人物卡 / 伏笔 / 词表）托管至当前 SillyTavern 服务端，任意设备打开同一酒馆即可拉取续写。
                  </div>
                </div>
                <button id="ns-cloud-sync-push-cur-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">推送当前书至云端</button>
              </div>
              <div id="ns-cloud-sync-list" class="ns-stack-sm"></div>
            </div>
            <div class="ns-card ns-row-between">
              <span style="font-size:12.5px; color:var(--ns-text-secondary);">酒馆聊天楼层双向同步</span>
              <div style="display:flex; gap:8px;">
                <button id="ns-pull-chat-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">载入聊天楼层</button>
                <button id="ns-push-chat-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">推送本章至聊天</button>
              </div>
            </div>
          </div>

          <div id="ns-shelf-import-view" class="ns-stack ns-hidden">
            <div>
              <div class="ns-field-label"><span>选择本地小说文件（支持 .txt / .md / .json，UTF-8 与 GBK 自动防乱码）</span></div>
              <div id="ns-import-dropzone" class="ns-file-dropzone" role="button" tabindex="0">
                <button id="ns-import-pick-file-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">选择本地文件</button>
                <span id="ns-import-file-name" class="ns-file-dropzone-name">未选择文件（点击按钮或将小说文件拖放到此处）</span>
                <input id="ns-import-file-input" class="ns-sr-file-input" type="file" />
              </div>
            </div>
            <div>
              <div class="ns-field-label"><span>或直接粘贴小说正文 / 工程备份 JSON</span></div>
              <textarea id="ns-import-raw-textarea" class="ns-textarea" rows="6" placeholder="粘贴整本或多章小说文本..."></textarea>
            </div>
            <div class="ns-three-col">
              <div>
                <div class="ns-field-label"><span>分章规则</span></div>
                <select id="ns-import-strategy" class="ns-select">
                  <option value="regex_cn" selected>中文章回标题自动识别</option>
                  <option value="markdown">按 Markdown 标题切分</option>
                  <option value="custom_regex">自定义正则表达式</option>
                  <option value="fixed_length">按固定字数自然段切分</option>
                </select>
              </div>
              <div>
                <div class="ns-field-label"><span>分章参数（可选）</span></div>
                <input id="ns-import-param-input" class="ns-input" type="text" placeholder="固定字数默认 3000" />
              </div>
              <div>
                <div class="ns-field-label"><span>追加时归入分卷</span></div>
                <select id="ns-import-target-vol" class="ns-select"></select>
              </div>
            </div>
            <div>
              <div class="ns-field-label"><span id="ns-import-preview-summary">分章预览：等待载入内容...</span></div>
              <div id="ns-import-preview-list" class="ns-preview-list"></div>
            </div>
            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
              <label class="ns-inline-check" style="font-size:12.5px; color:var(--ns-text-main);">
                <input id="ns-import-auto-ingest-cb" type="checkbox" checked />
                <span>导入后立即打开「全书拆书向导」（可自由勾选批量提取每章摘要、细纲与全书世界书）</span>
              </label>
              <div style="display:flex; gap:8px;">
                <button id="ns-import-append-btn" class="ns-btn ns-btn-subtle" type="button">追加至当前小说</button>
                <button id="ns-import-newbook-btn" class="ns-btn ns-btn-primary" type="button">作为新小说上架</button>
              </div>
            </div>
          </div>

          <div id="ns-shelf-export-view" class="ns-stack ns-hidden">
            <div class="ns-two-col">
              <div>
                <div class="ns-field-label"><span>导出格式</span></div>
                <select id="ns-export-format" class="ns-select">
                  <option value="txt" selected>纯文本 (.txt)</option>
                  <option value="md">Markdown (.md)</option>
                  <option value="json">完整工程备份 (.json)</option>
                </select>
              </div>
              <div>
                <div class="ns-field-label"><span>导出范围</span></div>
                <select id="ns-export-scope" class="ns-select">
                  <option value="all" selected>全书所有分卷与章节</option>
                  <option value="current">仅当前编辑章节</option>
                </select>
              </div>
            </div>
            <div style="display:flex; gap:16px; flex-wrap:wrap; font-size:12.5px;">
              <label class="ns-inline-check"><input id="ns-export-indent" type="checkbox" checked /> TXT 首行缩进两格</label>
              <label class="ns-inline-check"><input id="ns-export-outlines" type="checkbox" /> 附带总纲与细纲</label>
              <label class="ns-inline-check"><input id="ns-export-summaries" type="checkbox" /> 附带分卷归档与摘要</label>
            </div>
            <textarea id="ns-export-preview-text" class="ns-textarea" rows="10" readonly></textarea>
            <div style="display:flex; justify-content:flex-end; gap:8px;">
              <button id="ns-export-copy-btn" class="ns-btn ns-btn-subtle" type="button">复制全文</button>
              <button id="ns-export-download-btn" class="ns-btn ns-btn-primary" type="button">下载文件</button>
            </div>
          </div>
        </section>

        <!-- 抽屉 2：酒馆世界书双向提取与同步 -->
        <section id="ns-drawer-wi" class="ns-drawer-pane ns-hidden" data-drawer-pane="wi">
          <div class="ns-card ns-stack-sm">
            <div class="ns-two-col">
              <div>
                <div class="ns-field-label">
                  <span>绑定目标酒馆世界书</span>
                  <span id="ns-wi-existing-count" style="color:var(--ns-text-muted);"></span>
                </div>
                <select id="ns-wi-target-select" class="ns-select"></select>
              </div>
              <div>
                <div class="ns-field-label"><span>或新建专属世界书</span></div>
                <div style="display:flex; gap:6px;">
                  <input id="ns-wi-new-book-input" class="ns-input" type="text" placeholder="输入新世界书名称..." />
                  <button id="ns-wi-create-book-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">新建并绑定</button>
                </div>
              </div>
            </div>
            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px; padding-top:6px; border-top:1px solid var(--ns-border);">
              <div style="display:flex; gap:12px; flex-wrap:wrap; font-size:12.5px;">
                <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="角色" checked /> 角色</label>
                <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="地点" checked /> 地点</label>
                <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="物品" checked /> 物品/功法</label>
                <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="设定" checked /> 势力/设定</label>
              </div>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button id="ns-wi-open-ingest-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">${iconSvg('layers', true)} 全书批量拆书提取</button>
                <button id="ns-wi-add-manual-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">+ 手动条目</button>
                <button id="ns-wi-run-extract-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">从当前章提取设定</button>
              </div>
            </div>
          </div>

          <div class="ns-row-between">
            <span id="ns-wi-extract-status" style="font-size:12px; color:var(--ns-text-muted);">
              提取的新条目写入世界书时会自动同步登记进本书标准词表。
            </span>
            <button id="ns-wi-sync-confirm-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button" disabled>请勾选要同步的条目</button>
          </div>
          <div id="ns-wi-candidates-list" class="ns-stack-sm"></div>
        </section>

        <!-- 抽屉 3：术语一致性与保护罩批量改错名 -->
        <section id="ns-drawer-consistency" class="ns-drawer-pane ns-hidden" data-drawer-pane="consistency">
          <div class="ns-sub-bar">
            <div class="ns-segmented">
              <button id="ns-cons-seg-scan" class="ns-seg-btn ns-active" type="button">扫描与批量改名</button>
              <button id="ns-cons-seg-glossary" class="ns-seg-btn" type="button">标准词表</button>
            </div>
            <div style="display:flex; gap:6px; flex-wrap:wrap;">
              <button id="ns-cons-local-scan-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">本地快扫</button>
              <button id="ns-cons-ai-audit-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">AI 巡检全书</button>
            </div>
          </div>

          <div id="ns-cons-scan-subview" class="ns-stack">
            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between" style="flex-wrap:wrap; gap:8px; font-size:12px;">
                <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
                  <select id="ns-cons-scope-select" class="ns-select" style="width:auto;">
                    <option value="all" selected>全书范围</option>
                    <option value="volume">当前分卷</option>
                    <option value="current">仅当前章</option>
                  </select>
                  <label class="ns-inline-check"><input id="ns-cons-include-meta-cb" type="checkbox" checked /> 同步修正细纲/摘要/线索</label>
                  <label class="ns-inline-check"><input id="ns-cons-include-heuristics-cb" type="checkbox" checked /> 自动聚类疑似错字</label>
                </div>
                <div style="display:flex; gap:6px;">
                  <button id="ns-cons-select-safe-btn" class="ns-text-link" type="button">仅选安全项</button>
                  <button id="ns-cons-select-all-btn" class="ns-text-link" type="button">全选</button>
                  <button id="ns-cons-clear-sel-btn" class="ns-text-link" type="button">清空</button>
                </div>
              </div>
              <div class="ns-cons-quick-grid">
                <select id="ns-cons-quick-cat" class="ns-select">
                  <option value="character" selected>人物称谓</option>
                  <option value="location">地点疆域</option>
                  <option value="faction">宗门势力</option>
                  <option value="item">器物功法</option>
                  <option value="term">译名概念</option>
                </select>
                <input id="ns-cons-quick-variants" class="ns-input" type="text" placeholder="错名/旧译名（顿号或逗号分隔）" />
                <input id="ns-cons-quick-canonical" class="ns-input" type="text" placeholder="统一为标准名" />
                <button id="ns-cons-quick-preview-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">定位预览</button>
              </div>
            </div>

            <div class="ns-row-between" style="flex-wrap:wrap; gap:8px;">
              <span id="ns-cons-scan-status" style="font-size:12px; color:var(--ns-text-muted);">
                保护罩最长匹配引擎：自动避开正确标准名与合法别称，防套娃误替换。
              </span>
              <button id="ns-cons-apply-batch-btn" class="ns-btn ns-btn-success ns-btn-sm" type="button" disabled>一键统一替换已选</button>
            </div>
            <div id="ns-cons-findings-list" class="ns-stack-sm"></div>
          </div>

          <div id="ns-cons-glossary-subview" class="ns-stack ns-hidden">
            <div class="ns-card ns-row-between" style="flex-wrap:wrap; gap:8px;">
              <div style="display:flex; gap:12px; flex-wrap:wrap; font-size:12.5px;">
                <label class="ns-inline-check"><input id="ns-glossary-inject-cb" type="checkbox" checked /> 续写时锁定标准词表</label>
                <label class="ns-inline-check"><input id="ns-glossary-autofix-cb" type="checkbox" checked /> 生成后自动纠偏禁用错名</label>
              </div>
              <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center;">
                <button id="ns-glossary-add-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">+ 新增词条</button>
                <button id="ns-glossary-seed-wi-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">从世界书导入</button>
                <button id="ns-glossary-export-btn" class="ns-text-link" type="button">导出 JSON</button>
                <label class="ns-text-link" style="cursor:pointer; margin:0;">
                  导入 JSON
                  <input id="ns-glossary-import-file" class="ns-sr-file-input" type="file" />
                </label>
              </div>
            </div>
            <div class="ns-row-between" style="gap:8px; flex-wrap:wrap;">
              <div style="display:flex; gap:6px; flex:1; min-width:220px;">
                <select id="ns-glossary-filter-cat" class="ns-select" style="width:auto;">
                  <option value="all" selected>全部分类</option>
                  <option value="character">人物称谓</option>
                  <option value="location">地点疆域</option>
                  <option value="faction">宗门势力</option>
                  <option value="item">器物功法</option>
                  <option value="term">译名概念</option>
                </select>
                <input id="ns-glossary-search-input" class="ns-input" type="text" placeholder="检索词条..." />
              </div>
              <span id="ns-glossary-stats-text" style="font-size:12px; color:var(--ns-text-muted);"></span>
            </div>
            <div id="ns-glossary-list" class="ns-stack-sm"></div>
          </div>
        </section>

        <!-- 抽屉 4：酒馆预设、模型路由、笔触标本与调试消息栈 -->
        <section id="ns-drawer-settings" class="ns-drawer-pane ns-hidden" data-drawer-pane="settings">
          <div class="ns-sub-bar">
            <div class="ns-segmented">
              <button id="ns-set-seg-preset" class="ns-seg-btn ns-active" type="button">酒馆预设与正则</button>
              <button id="ns-set-seg-router" class="ns-seg-btn" type="button">模型路由</button>
              <button id="ns-set-seg-writing" class="ns-seg-btn" type="button">笔触与上下文</button>
            </div>
          </div>

          <!-- 子页 1：酒馆预设与正则 -->
          <div id="ns-set-preset-view" class="ns-stack">
            <div class="ns-card ns-stack-sm">
              <div class="ns-two-col">
                <div>
                  <div class="ns-field-label">
                    <span>酒馆预设来源</span>
                    <div style="display:flex; gap:8px;">
                      <button id="ns-preset-refresh-btn" class="ns-text-link" type="button">刷新</button>
                      <label class="ns-text-link" style="cursor:pointer; margin:0;">
                        载入预设/正则 JSON
                        <input id="ns-preset-file-input" class="ns-sr-file-input" type="file" />
                      </label>
                    </div>
                  </div>
                  <select id="ns-preset-source-select" class="ns-select"></select>
                </div>
                <div>
                  <div class="ns-field-label"><span>与内置系统提示词关系</span></div>
                  <select id="ns-preset-sysmode-select" class="ns-select">
                    <option value="replace_base" selected>由我的酒馆预设完全主导（零重复说教，推荐）</option>
                    <option value="append">与工作台默认提示词叠加保留</option>
                  </select>
                </div>
              </div>
              <div class="ns-row-between" style="flex-wrap:wrap; gap:8px; padding-top:6px; border-top:1px solid var(--ns-border);">
                <div style="display:flex; gap:14px; flex-wrap:wrap; font-size:12.5px;">
                  <label class="ns-inline-check" style="font-weight:600; color:var(--ns-text-main);">
                    <input id="ns-preset-enabled-cb" type="checkbox" checked /> 复用酒馆预设提示词
                  </label>
                  <label class="ns-inline-check">
                    <input id="ns-preset-prefill-cb" type="checkbox" checked /> 启用末尾 Prefill
                  </label>
                  <label class="ns-inline-check">
                    <input id="ns-regex-enabled-cb" type="checkbox" /> 启用预设正则清洗
                  </label>
                  <label class="ns-inline-check" title="发送前触发酒馆原生 CHAT_COMPLETION_PROMPT_READY 事件，兼容依赖该事件的第三方破甲或后处理扩展">
                    <input id="ns-preset-emit-hook-cb" type="checkbox" /> 触发 Prompt Ready 钩子
                  </label>
                </div>
                <div class="ns-segmented">
                  <button id="ns-preset-seg-prompts" class="ns-seg-btn ns-active" type="button">提示词条目</button>
                  <button id="ns-preset-seg-regex" class="ns-seg-btn" type="button">正则清洗</button>
                </div>
              </div>
            </div>

            <div id="ns-preset-prompts-subview" class="ns-stack-sm">
              <div class="ns-card ns-stack-sm ns-jb-quick-card">
                <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
                  <strong style="font-size:12.5px;">破甲与 OpenAI 兼容中转快捷调优</strong>
                  <span id="ns-preset-auto-tail-hint" style="font-size:11.5px; color:var(--ns-text-muted);"></span>
                </div>
                <div style="display:flex; gap:14px; flex-wrap:wrap; font-size:12.5px;">
                  <label class="ns-inline-check" title="一键同步开关整套「严格破限·誊录协议〖严〗」（含阶段一、配合user/绘梨衣、阶段二共 4 条）">
                    <input id="ns-preset-quick-strict-cb" type="checkbox" /> 严格破限 〖严〗（4条联动）
                  </label>
                  <label class="ns-inline-check" title="在前缀注入随机缓存破坏码，缓解 OpenAI 兼容中转/反代因提示词缓存命中导致的 429 或拒绝">
                    <input id="ns-preset-quick-cachebust-cb" type="checkbox" /> 中转防 429 缓存破坏
                  </label>
                  <label class="ns-inline-check" title="根据酒馆当前激活模型自动切换对应预填尾部（Gemini / Claude 无思考预填 / Claude 开思考 / 国模夺舍）">
                    <input id="ns-preset-auto-tail-cb" type="checkbox" checked /> 按当前模型自动选尾
                  </label>
                  <label class="ns-inline-check" title="正文通道检测到模型拒答或空壳输出时，自动临时开启「严格破限〖严〗+ 断稿接笔」重抽一次">
                    <input id="ns-preset-auto-escalate-cb" type="checkbox" checked /> 遇拒答自动升档严格破限
                  </label>
                </div>
                <div class="ns-row-between" style="flex-wrap:wrap; gap:8px; padding-top:6px; border-top:1px solid var(--ns-border); font-size:12px;">
                  <span title="OpenAI 兼容反代常会忽略或重排对话中间的 system 破甲消息，按模型选择 semi/strict 可将中途 system 安全转译保留">
                    OpenAI 兼容提示词后处理（防中途破甲 system 丢失）
                  </span>
                  <select id="ns-preset-postproc-select" class="ns-select" style="width:auto; min-width:210px;">
                    <option value="">跟随酒馆主连接 / 预设原值（默认）</option>
                    <option value="semi">semi（半严格 · 保留首系统，合并中途系统，推荐）</option>
                    <option value="strict">strict（严格交替 · 兼容挑剔的 Claude/Gemini 反代）</option>
                    <option value="merge">merge（合并连续同角色消息）</option>
                    <option value="single">single（压为单条 user · 仅极简兼容端点）</option>
                    <option value="semi_tools">semi_tools（半严格 + 工具）</option>
                    <option value="strict_tools">strict_tools（严格交替 + 工具）</option>
                    <option value="merge_tools">merge_tools（合并同角色 + 工具）</option>
                    <option value="none">强制关闭后处理（原样透传全部消息角色）</option>
                  </select>
                </div>
              </div>
              <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button id="ns-preset-smart-select-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">同步全部启用项（含破限）</button>
                  <button id="ns-preset-sync-orig-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">还原预设开关</button>
                  <button id="ns-preset-select-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">全选</button>
                  <button id="ns-preset-clear-sel-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">清空</button>
                </div>
                <span id="ns-preset-stats-text" style="font-size:12px; color:var(--ns-text-muted);"></span>
              </div>
              <div class="ns-preset-filter-bar">
                <input id="ns-preset-search-input" class="ns-input" type="text" placeholder="检索词条名称、分组名或关键词..." />
                <label class="ns-inline-check" style="font-size:12px; flex-shrink:0;">
                  <input id="ns-preset-only-jb-cb" type="checkbox" /> 仅看破限
                </label>
                <label class="ns-inline-check" style="font-size:12px; flex-shrink:0;">
                  <input id="ns-preset-only-enabled-cb" type="checkbox" /> 仅看已启用
                </label>
              </div>
              <div id="ns-preset-entries-list" class="ns-preset-entries-list"></div>
              <div class="ns-card ns-stack-sm">
                <div class="ns-field-label">
                  <span>末尾 Assistant 预填充（不支持的端点自动无感剥离重试）</span>
                  <button id="ns-preset-prefill-reset-btn" class="ns-text-link" type="button">恢复预设原值</button>
                </div>
                <textarea id="ns-preset-prefill-input" class="ns-textarea" rows="2" placeholder="默认读取所选预设内的 assistant_prefill..."></textarea>
              </div>
            </div>

            <div id="ns-preset-regex-subview" class="ns-stack-sm ns-hidden">
              <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
                <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                  <button id="ns-regex-smart-select-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">智能勾选正文清洗</button>
                  <button id="ns-regex-sync-orig-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">同步原启</button>
                  <button id="ns-regex-clean-chapter-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">清洗当前章</button>
                  <label class="ns-inline-check" style="font-size:12px;">
                    <input id="ns-regex-include-global-cb" type="checkbox" /> 含酒馆全局 Regex
                  </label>
                </div>
                <div style="display:flex; gap:8px; align-items:center;">
                  <span id="ns-regex-stats-text" style="font-size:12px; color:var(--ns-text-muted);"></span>
                  <button id="ns-regex-clear-pack-btn" class="ns-text-link ns-hidden" type="button" style="color:#e58380;">移除导入包</button>
                </div>
              </div>
              <div id="ns-regex-scripts-list" class="ns-preset-entries-list"></div>
            </div>
          </div>

          <!-- 子页 2：分任务模型路由 -->
          <div id="ns-set-router-view" class="ns-stack ns-hidden">
            <div class="ns-row-between">
              <span id="ns-router-cm-status" style="font-size:12px; color:var(--ns-text-secondary);">正在检测 Connection Manager...</span>
              <button id="ns-router-refresh-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">刷新配置档</button>
            </div>
            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between">
                <strong style="font-size:13px;">正文创作主通道（续写 / 划词改写 / 光标插写）</strong>
                <button id="ns-router-test-prose-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">测试连通</button>
              </div>
              <div class="ns-router-pair-grid">
                <select id="ns-router-prose-select" class="ns-select"></select>
                <input id="ns-router-prose-tokens" class="ns-input" type="number" min="512" max="32768" step="256" title="最大输出 Token" />
              </div>
            </div>
            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between">
                <strong style="font-size:13px;">后台副通道（卡文走向 / 拆节拍 / 静默圣经 / 世界书 / 巡检）</strong>
                <button id="ns-router-test-util-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">测试连通</button>
              </div>
              <div class="ns-router-pair-grid">
                <select id="ns-router-util-select" class="ns-select"></select>
                <input id="ns-router-util-tokens" class="ns-input" type="number" min="512" max="16384" step="256" title="最大输出 Token" />
              </div>
            </div>
            <div style="display:flex; gap:16px; flex-wrap:wrap; font-size:12.5px;">
              <label class="ns-inline-check"><input id="ns-router-include-preset-cb" type="checkbox" checked /> 携带配置档采样参数</label>
              <label class="ns-inline-check"><input id="ns-router-strict-cb" type="checkbox" /> 严格路由（失效时不回退主连接）</label>
            </div>
            <details class="ns-card">
              <summary style="cursor:pointer; font-size:12.5px; color:var(--ns-text-secondary);">细粒度单任务配置档覆盖（可选）</summary>
              <div id="ns-router-overrides-grid" class="ns-two-col" style="margin-top:10px;"></div>
            </details>
          </div>

          <!-- 子页 3：笔触标本、上下文策略与提示词透视调试 -->
          <div id="ns-set-writing-view" class="ns-stack ns-hidden">
            <div class="ns-card ns-stack-sm">
              <strong style="font-size:13px;">上下文编排与注入开关</strong>
              <div class="ns-two-col" style="font-size:12.5px;">
                <label class="ns-inline-check" title="将紧邻前文直接作为 assistant 轮次续接，文风连贯度与去 AI 味更佳">
                  <input id="ns-pref-asst-cont-cb" type="checkbox" checked /> 沉浸式 Assistant 上文续接（推荐）
                </label>
                <label class="ns-inline-check"><input id="ns-pref-streaming-cb" type="checkbox" checked /> 实时流式吐字预览</label>
                <label class="ns-inline-check" title="若当前写的是独立原创长篇，且酒馆主界面打开了无关角色卡，建议关闭此项以防角色设定串台">
                  <input id="ns-pref-char-cb" type="checkbox" checked /> 携带酒馆当前角色卡（写独立小说建议关）
                </label>
                <label class="ns-inline-check"><input id="ns-pref-wi-cb" type="checkbox" checked /> 注入匹配的世界书条目</label>
                <label class="ns-inline-check"><input id="ns-pref-mem-cb" type="checkbox" checked /> 注入双层前情与跨卷唤醒</label>
                <label class="ns-inline-check"><input id="ns-pref-threads-cb" type="checkbox" checked /> 注入未解悬念线索</label>
              </div>
              <div class="ns-row-between" style="padding-top:6px; border-top:1px solid var(--ns-border); font-size:12.5px;">
                <span>单次携带紧邻前文字数</span>
                <select id="ns-context-chars-select" class="ns-select" style="width:auto;">
                  <option value="3000">近 3000 字</option>
                  <option value="6000" selected>近 6000 字</option>
                  <option value="12000">近 12000 字</option>
                  <option value="20000">近 20000 字</option>
                </select>
              </div>
              <div class="ns-row-between" style="padding-top:6px; border-top:1px solid var(--ns-border); font-size:12.5px;">
                <span>单次世界书注入字数预算</span>
                <select id="ns-wi-budget-select" class="ns-select" style="width:auto;">
                  <option value="3600">3600 字（省流紧凑）</option>
                  <option value="6000" selected>6000 字（长篇推荐）</option>
                  <option value="10000">10000 字（大世界观）</option>
                  <option value="16000">16000 字（超大设定集）</option>
                </select>
              </div>
            </div>

            <div class="ns-card ns-stack-sm">
              <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
                <label class="ns-inline-check" style="font-size:13px; font-weight:600; color:var(--ns-text-main);">
                  <input id="ns-voice-enabled-cb" type="checkbox" checked /> 本书笔触标本与文风微调（可选）
                </label>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button id="ns-voice-sample-cur-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">采样当前章</button>
                  <label class="ns-btn ns-btn-subtle ns-btn-sm" style="cursor:pointer; margin:0;">
                    上传样章
                    <input id="ns-voice-file-input" class="ns-sr-file-input" type="file" />
                  </label>
                  <button id="ns-voice-run-extract-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">AI 提炼标本</button>
                </div>
              </div>
              <textarea id="ns-voice-analysis-textarea" class="ns-textarea" rows="2" placeholder="可选：简短补充本书叙事视角或文风约束（酒馆预设已自带文风时可留空）..."></textarea>
              <textarea id="ns-voice-excerpt-textarea" class="ns-textarea" rows="3" placeholder="可选：粘贴 200~350 字最具代表性的原句段落作为句式节奏参照标本..."></textarea>
            </div>

            <details id="ns-debug-inspector-details" class="ns-card">
              <summary style="cursor:pointer; font-size:12.5px; font-weight:500; color:var(--ns-text-secondary);">
                调试：干跑预览本轮最终发送消息栈与世界书强挂/屏蔽
              </summary>
              <div class="ns-stack-sm" style="margin-top:10px;">
                <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
                  <span id="ns-insp-headline" style="font-size:12px; color:var(--ns-text-muted);">展开后点击刷新查看</span>
                  <div style="display:flex; gap:6px;">
                    <button id="ns-insp-refresh-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">重新核算</button>
                    <button id="ns-insp-copy-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">复制消息栈</button>
                  </div>
                </div>
                <div id="ns-insp-wi-list" class="ns-stack-sm"></div>
                <div id="ns-insp-messages-list" class="ns-msg-stack-list"></div>
              </div>
            </details>
          </div>
        </section>
      </div>
    </div>
  `;
  return modal;
}

/* ---------------- 抽屉显隐与子页切换 ---------------- */

export async function openStudioDrawer(drawerName = 'shelf', subTab = '') {
  const valid = ['ingest', 'planner', 'shelf', 'wi', 'consistency', 'settings'].includes(drawerName) ? drawerName : 'shelf';
  runtimeState.activeDrawer = valid;

  const titleEl = document.getElementById('ns-sheet-title');
  if (titleEl) titleEl.textContent = DRAWER_TITLES[valid] || '工具抽屉';

  document.querySelectorAll('[data-open-drawer]').forEach((btn) => {
    btn.classList.toggle('ns-active', btn.dataset.openDrawer === valid);
  });
  document.querySelectorAll('[data-drawer-pane]').forEach((pane) => {
    pane.classList.toggle('ns-hidden', pane.dataset.drawerPane !== valid);
  });

  if (valid === 'ingest') {
    await renderIngestDrawer(subTab || '');
  } else if (valid === 'planner') {
    switchPlannerSubView(subTab || 'outline');
    renderPlannerDrawer();
  } else if (valid === 'shelf') {
    switchShelfSubView(subTab || 'books');
    if ((subTab || 'books') === 'books') await renderShelfAndSnapshots();
  } else if (valid === 'wi') {
    await refreshWITargetBookSelector();
    renderWICandidatesList();
  } else if (valid === 'consistency') {
    switchConsistencySubMode(subTab || runtimeState.consistencySubMode || 'scan');
    await renderConsistencyDrawer(true);
  } else if (valid === 'settings') {
    switchSettingsSubView(subTab || 'preset');
    renderPresetBridgePane(false);
    renderRouterFields();
    populateWritingSettingsFields();
  }

  document.getElementById('ns-drawer-modal')?.classList.remove('ns-hidden');
}

export async function openForkDrawerForChapter(chapterId) {
  await openStudioDrawer('planner', 'fork');
  const sel = document.getElementById('ns-fork-chapter-select');
  if (sel && chapterId) {
    sel.value = chapterId;
    syncDefaultForkTitle();
  }
}

export function closeStudioDrawer() {
  runtimeState.activeDrawer = '';
  document.getElementById('ns-drawer-modal')?.classList.add('ns-hidden');
}

function switchShelfSubView(mode = 'books') {
  const m = ['books', 'import', 'export'].includes(mode) ? mode : 'books';
  document.getElementById('ns-shelf-seg-books')?.classList.toggle('ns-active', m === 'books');
  document.getElementById('ns-shelf-seg-import')?.classList.toggle('ns-active', m === 'import');
  document.getElementById('ns-shelf-seg-export')?.classList.toggle('ns-active', m === 'export');
  document.getElementById('ns-shelf-books-view')?.classList.toggle('ns-hidden', m !== 'books');
  document.getElementById('ns-shelf-import-view')?.classList.toggle('ns-hidden', m !== 'import');
  document.getElementById('ns-shelf-export-view')?.classList.toggle('ns-hidden', m !== 'export');
  if (m === 'import') {
    populateImportVolumeSelect();
    refreshImportPreview();
  } else if (m === 'export') {
    refreshExportPreview();
  }
}

function switchSettingsSubView(mode = 'preset') {
  const m = ['preset', 'router', 'writing'].includes(mode) ? mode : 'preset';
  document.getElementById('ns-set-seg-preset')?.classList.toggle('ns-active', m === 'preset');
  document.getElementById('ns-set-seg-router')?.classList.toggle('ns-active', m === 'router');
  document.getElementById('ns-set-seg-writing')?.classList.toggle('ns-active', m === 'writing');
  document.getElementById('ns-set-preset-view')?.classList.toggle('ns-hidden', m !== 'preset');
  document.getElementById('ns-set-router-view')?.classList.toggle('ns-hidden', m !== 'router');
  document.getElementById('ns-set-writing-view')?.classList.toggle('ns-hidden', m !== 'writing');
}

function switchPresetSubMode(mode = 'prompts') {
  runtimeState.presetSubMode = mode === 'regex' ? 'regex' : 'prompts';
  const isP = runtimeState.presetSubMode === 'prompts';
  document.getElementById('ns-preset-seg-prompts')?.classList.toggle('ns-active', isP);
  document.getElementById('ns-preset-seg-regex')?.classList.toggle('ns-active', !isP);
  document.getElementById('ns-preset-prompts-subview')?.classList.toggle('ns-hidden', !isP);
  document.getElementById('ns-preset-regex-subview')?.classList.toggle('ns-hidden', isP);
}

function switchConsistencySubMode(mode = 'scan') {
  runtimeState.consistencySubMode = mode === 'glossary' ? 'glossary' : 'scan';
  const isScan = runtimeState.consistencySubMode === 'scan';
  document.getElementById('ns-cons-seg-scan')?.classList.toggle('ns-active', isScan);
  document.getElementById('ns-cons-seg-glossary')?.classList.toggle('ns-active', !isScan);
  document.getElementById('ns-cons-scan-subview')?.classList.toggle('ns-hidden', !isScan);
  document.getElementById('ns-cons-glossary-subview')?.classList.toggle('ns-hidden', isScan);
}

/* ---------------- 1. 书架、快照、导入与导出 ---------------- */

export async function renderShelfAndSnapshots() {
  const current = getCurrentBook();
  cancelPendingBookSave();
  await dbSaveBook(current);

  const books = await dbListBookMetas();
  const snaps = await dbListSnapshots(current.bookId);

  const countEl = document.getElementById('ns-shelf-books-count');
  const booksListEl = document.getElementById('ns-shelf-books-list');
  const snapsTitleEl = document.getElementById('ns-shelf-snaps-title');
  const snapsListEl = document.getElementById('ns-shelf-snaps-list');
  if (!booksListEl || !snapsListEl) return;

  if (countEl) countEl.textContent = `本地书架（共 ${books.length} 本）`;
  if (snapsTitleEl) snapsTitleEl.textContent = `《${current.bookTitle}》快照 (${snaps.length})`;

  booksListEl.innerHTML = books
    .map((b) => {
      const meta = summarizeBookMeta(b);
      const isCur = meta.bookId === current.bookId;
      return `
        <div class="ns-card ${isCur ? 'ns-card-highlight' : ''}">
          <div class="ns-row-between">
            <strong style="font-size:13px;">《${escapeHtml(meta.bookTitle)}》${isCur ? ' <span class="ns-pill-tag ns-pill-accent">当前</span>' : ''}${meta.forkOriginLabel ? ` <span class="ns-pill-tag ns-pill-gold" title="${escapeHtml(meta.forkOriginLabel)}">魔改分叉</span>` : ''}</strong>
            <span style="font-size:11px; color:var(--ns-text-muted);">${formatTime(meta.updatedAt)}</span>
          </div>
          <div style="font-size:11.5px; color:var(--ns-text-secondary);">
            ${meta.volumeCount} 卷 · ${meta.chapterCount} 章 · ${formatWordCount(meta.totalWords)}
            ${meta.linkedWorldBook ? ` · 世界书: ${escapeHtml(meta.linkedWorldBook)}` : ''}
          </div>
          <div style="display:flex; gap:6px; margin-top:4px; flex-wrap:wrap;">
            ${isCur ? '' : `<button class="ns-btn ns-btn-primary ns-btn-sm ns-shelf-open-book" type="button" data-bid="${escapeHtml(meta.bookId)}">打开</button>`}
            <button class="ns-btn ns-btn-subtle ns-btn-sm ns-shelf-push-cloud" type="button" data-bid="${escapeHtml(meta.bookId)}" title="推送完整工程至当前酒馆服务端以便手机/电脑跨端拉取">推云端</button>
            <button class="ns-btn ns-btn-subtle ns-btn-sm ns-shelf-export-book" type="button" data-bid="${escapeHtml(meta.bookId)}">备份 JSON</button>
            <button class="ns-btn ns-btn-danger ns-btn-sm ns-shelf-del-book" type="button" data-bid="${escapeHtml(meta.bookId)}">删除</button>
          </div>
        </div>
      `;
    })
    .join('');

  snapsListEl.innerHTML = snaps.length
    ? snaps
        .map(
          (s) => `
          <div class="ns-snapshot-item">
            <div style="min-width:0;">
              <div style="font-weight:500; font-size:12px;">${escapeHtml(s.reason || '历史快照')}</div>
              <div style="font-size:11px; color:var(--ns-text-muted);">${formatTime(s.createdAt)} · ${s.chapterCount}章 / ${formatWordCount(s.totalWords)}</div>
            </div>
            <div style="display:flex; gap:4px; flex-shrink:0;">
              <button class="ns-btn ns-btn-subtle ns-btn-sm ns-snap-restore-btn" type="button" data-sid="${escapeHtml(s.snapshotId)}">恢复</button>
              <button class="ns-icon-btn ns-snap-del-btn" type="button" data-sid="${escapeHtml(s.snapshotId)}">${iconSvg('close', true)}</button>
            </div>
          </div>
        `
        )
        .join('')
    : '<div style="font-size:12px; color:var(--ns-text-muted); padding:10px;">暂无快照，按 Ctrl+S 可随时创建去重快照。</div>';

  booksListEl.querySelectorAll('.ns-shelf-open-book').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await switchBookFromShelf(btn.dataset.bid);
      await renderShelfAndSnapshots();
    });
  });
  booksListEl.querySelectorAll('.ns-shelf-push-cloud').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.bid;
      const b = targetId === current.bookId ? current : await dbGetBook(targetId);
      if (!b) return;
      btn.disabled = true;
      btn.textContent = '推送中...';
      try {
        const meta = await uploadBookToTavernServer(b);
        notify('success', `《${meta.bookTitle}》已同步至酒馆服务端（${meta.chapterCount} 章 / ${formatWordCount(meta.totalWords)}）`);
        await renderShelfAndSnapshots();
      } catch (err) {
        notify('error', `推送云端失败：${err.message}`);
      } finally {
        btn.disabled = false;
        btn.textContent = '推云端';
      }
    });
  });
  booksListEl.querySelectorAll('.ns-shelf-export-book').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const b = await dbGetBook(btn.dataset.bid);
      if (!b) return;
      const safeName = (b.bookTitle || '小说工程').replace(/[\\/:*?"<>|]/g, '_');
      triggerBrowserDownload(`${safeName}_backup.json`, JSON.stringify(b, null, 2), 'application/json;charset=utf-8');
    });
  });
  booksListEl.querySelectorAll('.ns-shelf-del-book').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (runtimeState.isGenerating || runtimeState.ingest.running) {
        return notify('warning', '请先停止或等待当前生成/拆书任务完成后再删除书籍');
      }
      const targetId = btn.dataset.bid;
      const targetBook = books.find((x) => x.bookId === targetId);
      if (!targetBook || !globalThis.confirm(`确定删除《${targetBook.bookTitle}》及其全部快照吗？`)) return;
      if (targetId === current.bookId) cancelPendingBookSave();
      await dbDeleteBook(targetId);
      const remaining = await dbListBookMetas();
      if (targetId === current.bookId) {
        if (remaining.length > 0) await switchBookFromShelf(remaining[0].bookId);
        else {
          const fresh = createDefaultBook('未命名新书', getDefaultBoundWorldName());
          await dbSaveBook(fresh);
          await switchBookFromShelf(fresh.bookId);
        }
      }
      await renderShelfAndSnapshots();
      await refreshQuickBookSelect();
    });
  });

  // 渲染酒馆服务端跨端同步书单
  const cloudListEl = document.getElementById('ns-cloud-sync-list');
  if (cloudListEl) {
    const cloudBooks = listCloudSyncedBooks();
    cloudListEl.innerHTML = cloudBooks.length
      ? cloudBooks
          .map((cm) => {
            const localMatch = books.find((x) => x.bookId === cm.bookId);
            const localHint = localMatch
              ? (Number(cm.updatedAt) || 0) > (Number(localMatch.updatedAt) || 0)
                ? '<span class="ns-pill-tag ns-pill-gold">云端较新</span>'
                : '<span class="ns-pill-tag">本地已存在</span>'
              : '<span class="ns-pill-tag ns-pill-accent">云端新书</span>';
            return `
              <div class="ns-snapshot-item">
                <div style="min-width:0;">
                  <div style="font-weight:500; font-size:12.5px;">《${escapeHtml(cm.bookTitle || '未命名小说')}》 ${localHint}</div>
                  <div style="font-size:11px; color:var(--ns-text-muted);">${formatTime(cm.updatedAt)} · ${cm.chapterCount || 0}章 / ${formatWordCount(cm.totalWords || 0)}</div>
                </div>
                <div style="display:flex; gap:5px; flex-shrink:0;">
                  <button class="ns-btn ns-btn-primary ns-btn-sm ns-cloud-pull-btn" type="button" data-bid="${escapeHtml(cm.bookId)}">拉取到本地</button>
                  <button class="ns-icon-btn ns-cloud-remove-btn" type="button" data-bid="${escapeHtml(cm.bookId)}" title="仅从同步索引移除">${iconSvg('close', true)}</button>
                </div>
              </div>
            `;
          })
          .join('')
      : '<div style="font-size:12px; color:var(--ns-text-muted); padding:6px 2px;">尚无已同步书籍。点击右上「推送当前书至云端」，换手机或电脑打开同一酒馆即可一键拉取。</div>';

    cloudListEl.querySelectorAll('.ns-cloud-pull-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (runtimeState.isGenerating || runtimeState.ingest.running) {
          return notify('warning', '请先停止当前生成或拆书任务后再拉取云端书籍');
        }
        const bid = btn.dataset.bid;
        const localExists = books.some((x) => x.bookId === bid);
        if (localExists && !globalThis.confirm('本地已有该书籍，拉取云端版本将覆盖本地进度（覆盖前会自动留备份快照），确定拉取吗？')) {
          return;
        }
        btn.disabled = true;
        btn.textContent = '拉取中...';
        try {
          const pulled = await downloadBookFromTavernServer(bid);
          await switchBookFromShelf(pulled.bookId);
          await refreshQuickBookSelect();
          await renderShelfAndSnapshots();
          notify('success', `已从酒馆服务端拉取《${pulled.bookTitle}》（${pulled.chapters.length} 章）`);
        } catch (err) {
          notify('error', `拉取失败：${err.message}`);
        } finally {
          btn.disabled = false;
          btn.textContent = '拉取到本地';
        }
      });
    });

    cloudListEl.querySelectorAll('.ns-cloud-remove-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        removeCloudSyncEntry(btn.dataset.bid);
        await renderShelfAndSnapshots();
      });
    });
  }

  snapsListEl.querySelectorAll('.ns-snap-restore-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (runtimeState.isGenerating || runtimeState.ingest.running) {
        return notify('warning', '请先停止当前生成/拆书任务后再恢复历史快照');
      }
      const snap = await dbGetSnapshot(btn.dataset.sid);
      if (!snap?.payload) return;
      if (!globalThis.confirm(`确定恢复《${current.bookTitle}》至【${formatTime(snap.createdAt)} · ${snap.reason}】吗？`)) return;
      cancelPendingBookSave();
      await createSafetySnapshotNow('恢复旧快照前保护备份');
      const restored = normalizeBookStructure({ ...snap.payload, bookId: current.bookId });
      runtimeState.currentBook = restored;
      runtimeState.activeChapterId = restored.activeChapterId;
      runtimeState.undoStack = [];
      runtimeState.redoStack = [];
      await dbSaveBook(restored);
      await renderStudioAll();
      await renderShelfAndSnapshots();
      notify('success', `已恢复至 ${formatTime(snap.createdAt)} 的快照状态`);
    });
  });
  snapsListEl.querySelectorAll('.ns-snap-del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await dbDeleteSnapshot(btn.dataset.sid);
      await renderShelfAndSnapshots();
    });
  });
}

function clearImportBuffer() {
  runtimeState.importBufferText = '';
  runtimeState.importFileName = '';
  const rawArea = document.getElementById('ns-import-raw-textarea');
  if (rawArea) rawArea.value = '';
  const nameEl = document.getElementById('ns-import-file-name');
  if (nameEl) {
    nameEl.textContent = '未选择文件（点击按钮或将小说文件拖放到此处）';
    nameEl.style.color = '';
  }
}

function populateImportVolumeSelect() {
  const sel = document.getElementById('ns-import-target-vol');
  if (!sel) return;
  const book = getCurrentBook();
  const curVol = getChapterVolume(book, getActiveChapter(book));
  sel.innerHTML = [
    ...book.volumes.map(
      (v) => `<option value="${escapeHtml(v.id)}" ${v.id === curVol?.id ? 'selected' : ''}>${escapeHtml(v.title)}</option>`
    ),
    `<option value="__NEW_VOL__">+ 新建分卷存放</option>`,
  ].join('');
}

function refreshImportPreview() {
  const rawArea = document.getElementById('ns-import-raw-textarea');
  const rawInput = rawArea ? rawArea.value : runtimeState.importBufferText || '';
  const strategy = document.getElementById('ns-import-strategy')?.value || 'regex_cn';
  const param = document.getElementById('ns-import-param-input')?.value || '';
  const summaryEl = document.getElementById('ns-import-preview-summary');
  const listEl = document.getElementById('ns-import-preview-list');
  if (!summaryEl || !listEl) return [];

  if (!rawInput.trim()) {
    summaryEl.textContent = '分章预览：等待载入或粘贴文本...';
    listEl.innerHTML = '<div style="color:var(--ns-text-muted);">尚未载入内容</div>';
    return [];
  }

  if (rawInput.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawInput);
      if (parsed && Array.isArray(parsed.chapters)) {
        const total = parsed.chapters.reduce((s, c) => s + countWords(c.content), 0);
        summaryEl.textContent = `识别到工程备份：《${parsed.bookTitle || '未命名'}》，共 ${parsed.chapters.length} 章 / ${formatWordCount(total)}`;
        listEl.innerHTML = parsed.chapters
          .slice(0, 30)
          .map((c, i) => `<div>${i + 1}. ${escapeHtml(c.title)}（${countWords(c.content)} 字）</div>`)
          .join('');
        return parsed;
      }
    } catch {
      // continue as plain text
    }
  }

  const chapters = splitNovelIntoChapters(rawInput, strategy, param, Number(param) || 3000);
  const totalWords = chapters.reduce((acc, c) => acc + countWords(c.content), 0);
  summaryEl.textContent = `分章预览：共切分为 ${chapters.length} 章，总计 ${formatWordCount(totalWords)}`;
  listEl.innerHTML = chapters
    .slice(0, 40)
    .map((c, idx) => `<div>${idx + 1}. <b>${escapeHtml(c.title)}</b> — ${countWords(c.content)} 字</div>`)
    .concat(chapters.length > 40 ? [`<div>……其余 ${chapters.length - 40} 章已省略</div>`] : [])
    .join('');
  return chapters;
}

async function applyImportResult(asNewBookOnShelf = false) {
  const previewResult = refreshImportPreview();

  if (previewResult && !Array.isArray(previewResult) && Array.isArray(previewResult.chapters)) {
    const importedBook = normalizeBookStructure({
      ...previewResult,
      bookId: asNewBookOnShelf ? uid('book') : previewResult.bookId || uid('book'),
    });
    await dbSaveBook(importedBook);
    await dbCreateSnapshot(importedBook, '工程导入初始快照', getSettings().maxSnapshotsPerBook);
    await switchBookFromShelf(importedBook.bookId);
    clearImportBuffer();
    closeStudioDrawer();
    notify('success', `已导入小说工程《${importedBook.bookTitle}》`);
    return;
  }

  if (!Array.isArray(previewResult) || !previewResult.length) {
    notify('warning', '没有可导入的有效文本内容');
    return;
  }

  const fileName = (runtimeState.importFileName || '').replace(/\.(txt|md|markdown|json)$/i, '');
  const shouldOpenIngest = Boolean(document.getElementById('ns-import-auto-ingest-cb')?.checked);

  if (asNewBookOnShelf) {
    const newBook = createDefaultBook(fileName || '导入小说', getDefaultBoundWorldName());
    const volId = newBook.volumes[0].id;
    newBook.chapters = previewResult.map((c, i) => createEmptyChapter(i + 1, c, volId));
    newBook.activeChapterId = newBook.chapters[0].id;
    recomputeBookWordCache(newBook);
    await dbSaveBook(newBook);
    await dbCreateSnapshot(newBook, '长文导入建书快照', getSettings().maxSnapshotsPerBook);
    await switchBookFromShelf(newBook.bookId);
    runtimeState.ingest.lastImportedIds = newBook.chapters.map((c) => c.id);
    clearImportBuffer();
    if (shouldOpenIngest) {
      await openStudioDrawer('ingest', 'imported');
      notify('success', `《${newBook.bookTitle}》已上架（${newBook.chapters.length} 章），可直接勾选批量提取摘要/细纲与全书世界书`);
    } else {
      closeStudioDrawer();
      notify('success', `已作为新书《${newBook.bookTitle}》上架（共 ${newBook.chapters.length} 章）`);
    }
    return;
  }

  const book = getCurrentBook();
  await createSafetySnapshotNow('追加导入章节前自动快照');
  let targetVolId = document.getElementById('ns-import-target-vol')?.value || book.volumes[0].id;
  if (targetVolId === '__NEW_VOL__') {
    const newVol = createEmptyVolume(book.volumes.length + 1, {
      title: fileName ? `第${book.volumes.length + 1}卷 ${fileName}` : `第${book.volumes.length + 1}卷 导入卷`,
    });
    book.volumes.push(newVol);
    targetVolId = newVol.id;
  }

  const assigned = previewResult.map((c, i) => createEmptyChapter(book.chapters.length + i + 1, c, targetVolId));
  if (book.chapters.length === 1 && !book.chapters[0].content.trim()) {
    book.chapters = assigned;
  } else {
    book.chapters.push(...assigned);
  }
  reorderBookChaptersByVolumes(book);
  recomputeBookWordCache(book);
  runtimeState.activeChapterId = assigned[0].id;
  book.activeChapterId = assigned[0].id;
  runtimeState.ingest.lastImportedIds = assigned.map((c) => c.id);
  saveCurrentBookDebounced();
  clearImportBuffer();
  await renderStudioAll();
  if (shouldOpenIngest) {
    await openStudioDrawer('ingest', 'imported');
    notify('success', `已导入 ${assigned.length} 章，可直接勾选执行拆书提炼`);
  } else {
    closeStudioDrawer();
    notify('success', `已导入 ${assigned.length} 章至当前小说`);
  }
}

function refreshExportPreview() {
  const book = getCurrentBook();
  const format = document.getElementById('ns-export-format')?.value || 'txt';
  const scope = document.getElementById('ns-export-scope')?.value || 'all';
  const indentParagraphs = Boolean(document.getElementById('ns-export-indent')?.checked);
  const includeOutlines = Boolean(document.getElementById('ns-export-outlines')?.checked);
  const includeSummaries = Boolean(document.getElementById('ns-export-summaries')?.checked);

  const output = formatNovelExport(book, { format, scope, indentParagraphs, includeOutlines, includeSummaries });
  const previewEl = document.getElementById('ns-export-preview-text');
  if (previewEl) previewEl.value = output;
  return { output, format, scope };
}

export async function createNewBookFlow() {
  const title = globalThis.prompt('输入新小说书名：', '未命名新小说');
  if (title === null) return;
  const fresh = createDefaultBook(title.trim() || '未命名新小说', getDefaultBoundWorldName());
  await dbSaveBook(fresh);
  await dbCreateSnapshot(fresh, '新建小说初始快照', getSettings().maxSnapshotsPerBook);
  await switchBookFromShelf(fresh.bookId);
  if (runtimeState.activeDrawer === 'shelf') await renderShelfAndSnapshots();
}

/* ---------------- 2. 世界书双向提取与同步 ---------------- */

export async function refreshWITargetBookSelector() {
  const selectEl = document.getElementById('ns-wi-target-select');
  const countSpan = document.getElementById('ns-wi-existing-count');
  if (!selectEl) return;

  const book = getCurrentBook();
  const books = listAvailableWorldBooks();
  const preferred = book.linkedWorldBook || getDefaultBoundWorldName() || books[0] || '';

  selectEl.innerHTML = books.length
    ? books
        .map((name) => `<option value="${escapeHtml(name)}" ${name === preferred ? 'selected' : ''}>${escapeHtml(name)}</option>`)
        .join('')
    : '<option value="">（当前酒馆尚无世界书，可在右侧新建）</option>';

  if (preferred && book.linkedWorldBook !== preferred) {
    book.linkedWorldBook = preferred;
    saveCurrentBookDebounced();
    updateTopNavStatusIndicators(book);
  }

  const activeBookName = selectEl.value;
  if (activeBookName) {
    const wiData = await loadWorldBookData(activeBookName);
    const entryCount = wiData?.entries ? Object.keys(wiData.entries).length : 0;
    runtimeState.wiExistingCount = entryCount;
    if (countSpan) countSpan.textContent = `已有 ${entryCount} 条`;
  } else if (countSpan) {
    countSpan.textContent = '';
  }
}

function renderWICandidatesList() {
  const listEl = document.getElementById('ns-wi-candidates-list');
  const syncBtn = document.getElementById('ns-wi-sync-confirm-btn');
  if (!listEl || !syncBtn) return;

  const candidates = runtimeState.wiCandidates;
  const checkedCount = candidates.filter((c) => c.checked).length;
  syncBtn.disabled = checkedCount === 0 || runtimeState.isGenerating;
  syncBtn.textContent = checkedCount > 0 ? `写入已选 ${checkedCount} 条至世界书` : '请勾选要同步的条目';

  if (!candidates.length) {
    listEl.innerHTML = '';
    return;
  }

  listEl.innerHTML = candidates
    .map((item, idx) => {
      const hasMatch = item.matchedUid !== null && item.matchedUid !== undefined;
      return `
        <div class="ns-card ${hasMatch ? 'ns-card-gold' : ''}" data-cidx="${idx}">
          <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
            <label class="ns-inline-check" style="font-weight:600; font-size:13px;">
              <input type="checkbox" class="ns-wi-cand-check" data-cidx="${idx}" ${item.checked ? 'checked' : ''} />
              <span>[${escapeHtml(item.category)}] ${escapeHtml(item.name || '未命名设定')}</span>
            </label>
            <div style="display:flex; gap:6px; align-items:center;">
              ${
                hasMatch
                  ? `<select class="ns-select ns-wi-merge-mode" data-cidx="${idx}" style="width:auto; padding:2px 6px; font-size:11.5px;">
                       <option value="append" ${item.mergeMode === 'append' ? 'selected' : ''}>追加至原条目</option>
                       <option value="overwrite" ${item.mergeMode === 'overwrite' ? 'selected' : ''}>覆盖原条目</option>
                       <option value="create_new" ${item.mergeMode === 'create_new' ? 'selected' : ''}>另建新条目</option>
                     </select>`
                  : '<span class="ns-pill-tag ns-pill-success">新条目</span>'
              }
              <button class="ns-icon-btn ns-wi-remove-cand" type="button" data-cidx="${idx}">${iconSvg('close', true)}</button>
            </div>
          </div>
          <div class="ns-wi-fields-row">
            <select class="ns-select ns-wi-cand-cat" data-cidx="${idx}">
              ${['角色', '地点', '物品', '设定'].map((c) => `<option value="${c}" ${item.category === c ? 'selected' : ''}>${c}</option>`).join('')}
            </select>
            <input class="ns-input ns-wi-cand-name" type="text" data-cidx="${idx}" value="${escapeHtml(item.name)}" placeholder="名称" />
            <input class="ns-input ns-wi-cand-keys" type="text" data-cidx="${idx}" value="${escapeHtml(item.keysText)}" placeholder="关键词（逗号分隔）" />
            <select class="ns-select ns-wi-cand-const" data-cidx="${idx}">
              <option value="keyword" ${!item.constant ? 'selected' : ''}>关键词触发</option>
              <option value="constant" ${item.constant ? 'selected' : ''}>常驻激活</option>
            </select>
          </div>
          <textarea class="ns-textarea ns-wi-cand-content" rows="2" data-cidx="${idx}">${escapeHtml(item.content)}</textarea>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.ns-wi-cand-check').forEach((el) =>
    el.addEventListener('change', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].checked = el.checked;
      renderWICandidatesList();
    })
  );
  listEl.querySelectorAll('.ns-wi-merge-mode').forEach((el) =>
    el.addEventListener('change', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].mergeMode = el.value;
    })
  );
  listEl.querySelectorAll('.ns-wi-remove-cand').forEach((el) =>
    el.addEventListener('click', () => {
      runtimeState.wiCandidates.splice(Number(el.dataset.cidx), 1);
      renderWICandidatesList();
    })
  );
  listEl.querySelectorAll('.ns-wi-cand-cat').forEach((el) =>
    el.addEventListener('change', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].category = el.value;
    })
  );
  listEl.querySelectorAll('.ns-wi-cand-name').forEach((el) =>
    el.addEventListener('input', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].name = el.value;
    })
  );
  listEl.querySelectorAll('.ns-wi-cand-keys').forEach((el) =>
    el.addEventListener('input', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].keysText = el.value;
    })
  );
  listEl.querySelectorAll('.ns-wi-cand-const').forEach((el) =>
    el.addEventListener('change', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].constant = el.value === 'constant';
    })
  );
  listEl.querySelectorAll('.ns-wi-cand-content').forEach((el) =>
    el.addEventListener('input', () => {
      runtimeState.wiCandidates[Number(el.dataset.cidx)].content = el.value;
    })
  );
}

export async function handleRunWIExtraction() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  if (getChapterWordsFast(chapter) < 30) {
    notify('warning', `「${chapter.title}」正文不足 30 字，请先撰写内容`);
    return;
  }

  const selectedCats = [...document.querySelectorAll('.ns-wi-cat-cb:checked')].map((cb) => cb.value);
  if (!selectedCats.length) {
    notify('warning', '请至少勾选一种设定类别');
    return;
  }

  const targetBookName = document.getElementById('ns-wi-target-select')?.value || '';
  let existingEntriesList = [];
  if (targetBookName) {
    const wiData = await loadWorldBookData(targetBookName);
    if (wiData?.entries) existingEntriesList = Object.values(wiData.entries);
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'worldinfo');
  const statusEl = document.getElementById('ns-wi-extract-status');
  if (statusEl) statusEl.textContent = `[${routeInfo.badgeText}] 正在从「${chapter.title}」提取新设定...`;
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在提取世界书设定...`);

  try {
    const req = buildWIExtractionRequest(book, chapter, existingEntriesList, selectedCats);
    const rawResult = await callTavernLLM(req, 'worldinfo');
    const items = parseRobustLLMJson(rawResult, 'array');

    if (!Array.isArray(items) || !items.length) {
      runtimeState.wiCandidates = [];
      renderWICandidatesList();
      if (statusEl) statusEl.textContent = `分析完成：「${chapter.title}」未发现需新增的重要设定。`;
      notify('info', '本章未检测到需新增的设定条目');
      return;
    }

    runtimeState.wiCandidates = items.map((raw) => {
      const cat = ['角色', '地点', '物品', '设定'].includes(raw.category) ? raw.category : '设定';
      const cleanName = String(raw.name || '未命名').replace(/^\[.*?\]\s*/, '').trim();
      const rawKeys = Array.isArray(raw.keys)
        ? raw.keys.map((k) => String(k).trim()).filter(Boolean)
        : String(raw.keys || cleanName).split(/[,，]/).map((k) => k.trim()).filter(Boolean);
      if (cleanName && !rawKeys.includes(cleanName)) rawKeys.unshift(cleanName);
      const matched = findMatchingExistingWIEntry(existingEntriesList, cleanName, rawKeys);
      return {
        checked: true,
        category: cat,
        name: cleanName,
        keysText: rawKeys.join(', '),
        constant: Boolean(raw.constant),
        content: String(raw.content || '').trim(),
        matchedUid: matched ? matched.uid : null,
        matchedComment: matched ? matched.comment || cleanName : '',
        mergeMode: 'append',
      };
    });

    if (statusEl) statusEl.textContent = `提取出 ${runtimeState.wiCandidates.length} 条候选设定，确认后点击右侧写入：`;
    renderWICandidatesList();
    notify('success', `已提取 ${runtimeState.wiCandidates.length} 条候选设定`);
  } catch (err) {
    if (statusEl) statusEl.textContent = `提取失败：${err.message}`;
    notify('error', err.message || '提取世界书设定失败');
  } finally {
    setGeneratingUI(false, '');
    renderWICandidatesList();
  }
}

async function handleSyncCandidatesToWorldInfo() {
  if (runtimeState.isGenerating || runtimeState.ingest.running) return;
  const selected = runtimeState.wiCandidates.filter((c) => c.checked && c.content.trim());
  if (!selected.length) return;

  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const existingName = document.getElementById('ns-wi-target-select')?.value?.trim() || '';
  const targetBookName = existingName || `${book.bookTitle || '小说'}设定集`.replace(/[\\/:*?"<>|]/g, '_');

  setGeneratingUI(true, `正在写入世界书「${targetBookName}」...`);
  try {
    let wiData = existingName ? (await loadWorldBookData(targetBookName)) || { entries: {} } : { entries: {} };
    if (!wiData.entries || typeof wiData.entries !== 'object') wiData.entries = {};

    const entriesValues = Object.values(wiData.entries);
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of selected) {
      const parsedKeys = item.keysText.split(/[,，]/).map((k) => k.trim()).filter(Boolean);
      if (item.name.trim() && !parsedKeys.includes(item.name.trim())) parsedKeys.unshift(item.name.trim());
      const formattedComment = `[${item.category}] ${item.name.trim()}`;
      const existing =
        item.matchedUid !== null && item.mergeMode !== 'create_new'
          ? entriesValues.find((e) => Number(e.uid) === Number(item.matchedUid))
          : null;

      if (existing) {
        existing.key = [...new Set([].concat(existing.key || []).flatMap((k) => String(k).split(',')).map((k) => k.trim()).concat(parsedKeys).filter(Boolean))];
        if (!existing.comment) existing.comment = formattedComment;
        if (item.constant) existing.constant = true;
        existing.content =
          item.mergeMode === 'overwrite'
            ? item.content.trim()
            : [String(existing.content || '').trim(), `【${chapter.title}补充】${item.content.trim()}`].filter(Boolean).join('\n');
        updatedCount++;
      } else {
        const entry = createStandardWIEntry(targetBookName, wiData);
        entry.comment = formattedComment;
        entry.key = parsedKeys;
        entry.content = item.content.trim();
        entry.constant = Boolean(item.constant);
        entry.disable = false;
        createdCount++;
      }
    }

    await saveWorldBookData(targetBookName, wiData);
    book.linkedWorldBook = targetBookName;

    const touchedComments = new Set(selected.map((item) => `[${item.category}] ${item.name.trim()}`));
    const syncedForGlossary = Object.values(wiData.entries).filter((e) => e && touchedComments.has(String(e.comment || '').trim()));
    const { addedCount: glossaryAdded } = seedGlossaryFromWorldInfoEntries(book, syncedForGlossary, uid);

    saveCurrentBookDebounced();
    runtimeState.wiCandidates = runtimeState.wiCandidates.filter((c) => !c.checked);
    runtimeState.wiExistingCount = Object.keys(wiData.entries).length;
    const countSpan = document.getElementById('ns-wi-existing-count');
    if (countSpan) countSpan.textContent = `已有 ${runtimeState.wiExistingCount} 条`;
    renderWICandidatesList();
    updateTopNavStatusIndicators(book);
    notify(
      'success',
      `已同步至世界书「${targetBookName}」：新增 ${createdCount} / 更新 ${updatedCount}${glossaryAdded > 0 ? `（已联动登记 ${glossaryAdded} 条词表）` : ''}`
    );
  } catch (err) {
    notify('error', `写入世界书失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
    renderWICandidatesList();
  }
}

/* ---------------- 3. 术语一致与保护罩批量改错名 ---------------- */

function getConsistencyScanOptions(book = getCurrentBook()) {
  const activeCh = getActiveChapter(book);
  const scope = document.getElementById('ns-cons-scope-select')?.value || runtimeState.consistencyScope || 'all';
  const includeMeta = document.getElementById('ns-cons-include-meta-cb')?.checked ?? runtimeState.consistencyIncludeMeta;
  const includeHeuristics = document.getElementById('ns-cons-include-heuristics-cb')?.checked ?? runtimeState.consistencyIncludeHeuristics;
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

export async function renderConsistencyDrawer(autoScan = false) {
  const book = getCurrentBook();
  if (!Array.isArray(book.glossary)) book.glossary = [];
  if (autoScan && runtimeState.consistencyFindings.length === 0 && book.chapters.some((c) => getChapterWordsFast(c) >= 20)) {
    await handleRunLocalConsistencyScan(true);
  } else {
    renderConsistencyFindingsList();
  }
  renderGlossaryListSection();
  syncGlossaryTogglesUI();
}

export function syncGlossaryTogglesUI() {
  const settings = getSettings();
  const injectCb = document.getElementById('ns-glossary-inject-cb');
  const autoFixCb = document.getElementById('ns-glossary-autofix-cb');
  if (injectCb) injectCb.checked = settings.injectGlossary !== false;
  if (autoFixCb) autoFixCb.checked = settings.autoEnforceGlossaryOnProse !== false;
}

async function handleRunLocalConsistencyScan(silent = false) {
  const book = getCurrentBook();
  const opts = getConsistencyScanOptions(book);
  const worldEntries = await loadBoundWorldEntriesForConsistency(book);
  const findings = scanBookConsistencyLocal(book, {
    ...opts,
    worldEntries,
    customCanonical: document.getElementById('ns-cons-quick-canonical')?.value?.trim() || '',
    customVariants: document.getElementById('ns-cons-quick-variants')?.value?.trim() || '',
    customCategory: document.getElementById('ns-cons-quick-cat')?.value || 'character',
  });
  runtimeState.consistencyFindings = findings;
  renderConsistencyFindingsList();

  const statusEl = document.getElementById('ns-cons-scan-status');
  const totalOcc = findings.reduce((s, f) => s + f.totalHits, 0);
  if (statusEl) {
    statusEl.textContent = findings.length
      ? `本地扫描发现 ${findings.length} 组不一致（共 ${totalOcc} 处命中）。`
      : '当前范围未发现词表违例或近形异译漂移。';
  }
  if (!silent) notify(findings.length ? 'info' : 'success', findings.length ? `检出 ${findings.length} 组不一致` : '未发现专名冲突');
}

async function handleRunAIConsistencyAudit() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  if (getBookTotalWordsFast(book) < 60) {
    notify('warning', '全书正文字数不足 60 字');
    return;
  }
  const opts = getConsistencyScanOptions(book);
  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'consistency');
  const statusEl = document.getElementById('ns-cons-scan-status');
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在执行全书 AI 称谓与专名巡检...`);

  try {
    const worldEntries = await loadBoundWorldEntriesForConsistency(book);
    const localFindings = scanBookConsistencyLocal(book, { ...opts, worldEntries });
    const batches = buildConsistencyAuditBatches(book, worldEntries, opts);
    let accAi = [];
    runtimeState.isBatchSummarizing = batches.length > 1;
    runtimeState.cancelBatchRequested = false;

    for (const batch of batches) {
      if (runtimeState.cancelBatchRequested) break;
      const msg =
        batches.length > 1
          ? `[${routeInfo.badgeText}] AI 巡检第 ${batch.batchIndex}/${batch.totalBatches} 批...`
          : `[${routeInfo.badgeText}] 正在 AI 深度巡检全书...`;
      if (statusEl) statusEl.textContent = msg;
      setGeneratingUI(true, msg);
      const rawOut = await callTavernLLM(batch.request, 'consistency');
      accAi = mergeConsistencyFindings(accAi, parseConsistencyAuditResult(rawOut, book, opts));
    }

    const merged = [...accAi];
    const covered = new Set(accAi.flatMap((f) => f.variants));
    for (const lf of localFindings) {
      if (lf.variants.some((v) => !covered.has(v))) {
        merged.push(lf);
        lf.variants.forEach((v) => covered.add(v));
      }
    }
    runtimeState.consistencyFindings = merged;
    renderConsistencyFindingsList();
    const totalOcc = merged.reduce((s, f) => s + f.totalHits, 0);
    if (statusEl) statusEl.textContent = merged.length ? `AI 巡检核实 ${merged.length} 组不一致（${totalOcc} 处命中）。` : '全书专名与称谓高度一致。';
    notify('success', merged.length ? `AI 巡检检出 ${merged.length} 组不一致` : '未发现专名冲突');
  } catch (err) {
    if (statusEl) statusEl.textContent = `巡检失败：${err.message}`;
    notify('error', `AI 巡检失败：${err.message}`);
  } finally {
    runtimeState.isBatchSummarizing = false;
    runtimeState.cancelBatchRequested = false;
    setGeneratingUI(false, '');
    renderConsistencyFindingsList();
  }
}

function renderConsistencyFindingsList() {
  const listEl = document.getElementById('ns-cons-findings-list');
  const applyBtn = document.getElementById('ns-cons-apply-batch-btn');
  if (!listEl || !applyBtn) return;

  const findings = runtimeState.consistencyFindings;
  let activeGroups = 0;
  let activeHits = 0;
  for (const f of findings) {
    if (!f.checked) continue;
    const h = (f.chapterHits || []).filter((c) => c.selected).reduce((s, c) => s + c.totalHits, 0) + (f.bookMetaHits || 0);
    if (h > 0) {
      activeGroups++;
      activeHits += h;
    }
  }

  applyBtn.disabled = activeGroups === 0 || runtimeState.isGenerating;
  applyBtn.textContent = activeGroups > 0 ? `统一替换已选 (${activeGroups}组 / ${activeHits}处)` : '一键统一替换已选';

  if (!findings.length) {
    listEl.innerHTML = '<div class="ns-empty-box">暂无待处理的专名或称谓不一致项。</div>';
    return;
  }

  listEl.innerHTML = findings
    .map((f, idx) => {
      const isExpanded = runtimeState.expandedFindingIds.has(f.findingId);
      return `
        <div class="ns-card ${f.checked ? 'ns-card-highlight' : ''}">
          <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
            <label class="ns-inline-check" style="font-weight:600; font-size:12.5px;">
              <input type="checkbox" class="ns-cons-fnd-cb" data-fidx="${idx}" ${f.checked ? 'checked' : ''} />
              <span>${escapeHtml(formatTermListDisplay(f.variants))} → ${escapeHtml(f.canonical)}</span>
              <span class="ns-pill-tag">${f.totalHits} 处</span>
            </label>
            <div style="display:flex; gap:8px; align-items:center;">
              <label class="ns-inline-check" style="font-size:11.5px;">
                <input type="checkbox" class="ns-cons-fnd-sync" data-fidx="${idx}" ${f.syncToGlossary ? 'checked' : ''} /> 记入词表
              </label>
              <button class="ns-text-link ns-cons-fnd-expand" type="button" data-fidx="${idx}">${isExpanded ? '收起' : `明细(${f.chapterHits.length}章)`}</button>
              <button class="ns-icon-btn ns-cons-fnd-remove" type="button" data-fidx="${idx}">${iconSvg('close', true)}</button>
            </div>
          </div>
          ${f.note ? `<div style="font-size:11.5px; color:var(--ns-text-muted);">${escapeHtml(f.note)}</div>` : ''}
          ${
            isExpanded
              ? `<div class="ns-cons-occurrences-box">
                   ${f.chapterHits
                     .map(
                       (chHit, cIdx) => `
                     <div class="ns-cons-ch-hit-row">
                       <div class="ns-row-between">
                         <label class="ns-inline-check" style="font-size:12px;">
                           <input type="checkbox" class="ns-cons-fnd-ch-cb" data-fidx="${idx}" data-chidx="${cIdx}" ${chHit.selected ? 'checked' : ''} />
                           <span>${escapeHtml(chHit.chapterTitle)} (${chHit.totalHits}处)</span>
                         </label>
                         <button class="ns-text-link ns-cons-jump-ch" type="button" data-fidx="${idx}" data-chid="${escapeHtml(chHit.chapterId)}">跳转定位</button>
                       </div>
                       ${chHit.snippets.map((s) => `<div class="ns-cons-snippet-line">${escapeHtml(s)}</div>`).join('')}
                     </div>
                   `
                     )
                     .join('')}
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.ns-cons-fnd-cb').forEach((cb) =>
    cb.addEventListener('change', () => {
      runtimeState.consistencyFindings[Number(cb.dataset.fidx)].checked = cb.checked;
      renderConsistencyFindingsList();
    })
  );
  listEl.querySelectorAll('.ns-cons-fnd-sync').forEach((cb) =>
    cb.addEventListener('change', () => {
      runtimeState.consistencyFindings[Number(cb.dataset.fidx)].syncToGlossary = cb.checked;
    })
  );
  listEl.querySelectorAll('.ns-cons-fnd-expand').forEach((btn) =>
    btn.addEventListener('click', () => {
      const f = runtimeState.consistencyFindings[Number(btn.dataset.fidx)];
      if (!f) return;
      if (runtimeState.expandedFindingIds.has(f.findingId)) runtimeState.expandedFindingIds.delete(f.findingId);
      else runtimeState.expandedFindingIds.add(f.findingId);
      renderConsistencyFindingsList();
    })
  );
  listEl.querySelectorAll('.ns-cons-fnd-remove').forEach((btn) =>
    btn.addEventListener('click', () => {
      runtimeState.consistencyFindings.splice(Number(btn.dataset.fidx), 1);
      renderConsistencyFindingsList();
    })
  );
  listEl.querySelectorAll('.ns-cons-fnd-ch-cb').forEach((cb) =>
    cb.addEventListener('change', () => {
      const chHit = runtimeState.consistencyFindings[Number(cb.dataset.fidx)]?.chapterHits?.[Number(cb.dataset.chidx)];
      if (chHit) {
        chHit.selected = cb.checked;
        renderConsistencyFindingsList();
      }
    })
  );
  listEl.querySelectorAll('.ns-cons-jump-ch').forEach((btn) =>
    btn.addEventListener('click', () => {
      const f = runtimeState.consistencyFindings[Number(btn.dataset.fidx)];
      const chId = btn.dataset.chid;
      switchActiveChapter(chId);
      closeStudioDrawer();
      const editor = document.getElementById('ns-editor-textarea');
      if (editor && f?.variants?.length) {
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
          editor.scrollTop = Math.max(0, Math.floor(editor.scrollHeight * (hit.offset / Math.max(1, text.length)) - 120));
          runtimeState.selection = { chapterId: chId, start: hit.offset, end: hit.offset + hit.length, text: hit.matched };
          updateCommandDockModeUI();
        }
      }
    })
  );
}

async function handleApplyBatchConsistencyReplace() {
  const book = getCurrentBook();
  const active = runtimeState.consistencyFindings.filter(
    (f) => f.checked && f.canonical && ((f.chapterHits || []).some((c) => c.selected) || (f.bookMetaHits || 0) > 0)
  );
  if (!active.length) return;

  const plans = active.map((f) => ({
    category: f.category,
    canonical: f.canonical,
    variants: f.allConfiguredVariants || f.variants,
    aliasesAllowed: f.aliasesAllowed || [],
    note: f.note || '',
    syncToGlossary: Boolean(f.syncToGlossary),
    targetChapterIds: (f.chapterHits || []).filter((c) => c.selected).map((c) => c.chapterId),
  }));

  await createSafetySnapshotNow('专名批量统一前自动快照');
  const activeCh = getActiveChapter(book);
  if (plans.some((p) => p.targetChapterIds.includes(activeCh.id))) pushUndoSnapshot(activeCh);

  const res = applyBatchConsistencyReplacements(book, plans, {
    applyToMetaFields: runtimeState.consistencyIncludeMeta !== false,
    uidFn: uid,
  });
  recomputeBookWordCache(book);
  saveCurrentBookDebounced();
  await renderStudioAll();
  await handleRunLocalConsistencyScan(true);
  renderGlossaryListSection();
  notify('success', `已统一修正 ${res.totalReplacements} 处，涉及 ${res.touchedChapterCount} 章（已留备份快照）`);
}

function renderGlossaryListSection() {
  const book = getCurrentBook();
  book.glossary = normalizeBookGlossary(book.glossary, uid);
  const listEl = document.getElementById('ns-glossary-list');
  const statsEl = document.getElementById('ns-glossary-stats-text');
  if (!listEl) return;

  const catFilter = document.getElementById('ns-glossary-filter-cat')?.value || 'all';
  const query = (document.getElementById('ns-glossary-search-input')?.value || '').trim().toLowerCase();
  if (statsEl) statsEl.textContent = `共 ${book.glossary.length} 条`;

  const filtered = book.glossary.filter((g) => {
    if (catFilter !== 'all' && g.category !== catFilter) return false;
    if (!query) return true;
    return [g.canonical, ...g.variants, ...g.aliasesAllowed, g.note].join(' ').toLowerCase().includes(query);
  });

  if (!filtered.length) {
    listEl.innerHTML = '<div class="ns-empty-box">暂无词条，可点「+ 新增词条」或「从世界书导入」。</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map(
      (g) => `
      <div class="ns-card">
        <div class="ns-row-between">
          <label class="ns-inline-check" style="font-weight:600; font-size:12.5px;">
            <input type="checkbox" class="ns-gls-enabled" data-gid="${escapeHtml(g.id)}" ${g.enabled ? 'checked' : ''} />
            <span>${escapeHtml(g.canonical || '未命名词条')}</span>
          </label>
          <button class="ns-text-link ns-gls-del" type="button" data-gid="${escapeHtml(g.id)}" style="color:#e58380;">删除</button>
        </div>
        <div class="ns-glossary-row-grid">
          <select class="ns-select ns-gls-cat" data-gid="${escapeHtml(g.id)}">
            ${Object.entries(GLOSSARY_CATEGORIES).map(([k, l]) => `<option value="${k}" ${k === g.category ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <input class="ns-input ns-gls-canonical" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(g.canonical)}" placeholder="标准写法" />
          <input class="ns-input ns-gls-variants" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(formatTermListDisplay(g.variants))}" placeholder="禁用错名（顿号分隔）" />
          <input class="ns-input ns-gls-aliases" type="text" data-gid="${escapeHtml(g.id)}" value="${escapeHtml(formatTermListDisplay(g.aliasesAllowed))}" placeholder="允许简称/尊称" />
        </div>
      </div>
    `
    )
    .join('');

  const findEntry = (gid) => book.glossary.find((x) => x.id === gid);
  listEl.querySelectorAll('.ns-gls-enabled').forEach((el) =>
    el.addEventListener('change', () => {
      const g = findEntry(el.dataset.gid);
      if (g) {
        g.enabled = el.checked;
        saveCurrentBookDebounced();
      }
    })
  );
  listEl.querySelectorAll('.ns-gls-cat').forEach((el) =>
    el.addEventListener('change', () => {
      const g = findEntry(el.dataset.gid);
      if (g) {
        g.category = el.value;
        saveCurrentBookDebounced();
      }
    })
  );
  listEl.querySelectorAll('.ns-gls-canonical').forEach((el) =>
    el.addEventListener('change', () => {
      const g = findEntry(el.dataset.gid);
      if (g) {
        g.canonical = el.value.trim();
        saveCurrentBookDebounced();
        renderGlossaryListSection();
      }
    })
  );
  listEl.querySelectorAll('.ns-gls-variants').forEach((el) =>
    el.addEventListener('change', () => {
      const g = findEntry(el.dataset.gid);
      if (g) {
        g.variants = parseTermListInput(el.value).filter((v) => v !== g.canonical);
        saveCurrentBookDebounced();
      }
    })
  );
  listEl.querySelectorAll('.ns-gls-aliases').forEach((el) =>
    el.addEventListener('change', () => {
      const g = findEntry(el.dataset.gid);
      if (g) {
        g.aliasesAllowed = parseTermListInput(el.value).filter((a) => a !== g.canonical);
        saveCurrentBookDebounced();
      }
    })
  );
  listEl.querySelectorAll('.ns-gls-del').forEach((el) =>
    el.addEventListener('click', () => {
      const idx = book.glossary.findIndex((x) => x.id === el.dataset.gid);
      if (idx !== -1) {
        book.glossary.splice(idx, 1);
        saveCurrentBookDebounced();
        renderGlossaryListSection();
      }
    })
  );
}

/* ---------------- 4. 预设、正则、模型路由、笔触与透视调试 ---------------- */

export function renderPresetBridgePane(autoRec = false) {
  const ctx = getSTContext();
  const settings = getSettings();
  const cfg = normalizePresetBridgeConfig(settings.presetBridge);
  settings.presetBridge = cfg;

  const sourceSel = document.getElementById('ns-preset-source-select');
  const sysModeSel = document.getElementById('ns-preset-sysmode-select');
  const entriesListEl = document.getElementById('ns-preset-entries-list');
  const statsEl = document.getElementById('ns-preset-stats-text');
  const prefillCb = document.getElementById('ns-preset-prefill-cb');
  const prefillInput = document.getElementById('ns-preset-prefill-input');
  const enabledCb = document.getElementById('ns-preset-enabled-cb');
  const regexCb = document.getElementById('ns-regex-enabled-cb');
  const emitHookCb = document.getElementById('ns-preset-emit-hook-cb');
  const quickStrictCb = document.getElementById('ns-preset-quick-strict-cb');
  const quickCacheBustCb = document.getElementById('ns-preset-quick-cachebust-cb');
  const autoTailCb = document.getElementById('ns-preset-auto-tail-cb');
  const autoEscalateCb = document.getElementById('ns-preset-auto-escalate-cb');
  const postProcSel = document.getElementById('ns-preset-postproc-select');
  const autoTailHintEl = document.getElementById('ns-preset-auto-tail-hint');
  if (!sourceSel || !entriesListEl) return;

  if (enabledCb) enabledCb.checked = Boolean(cfg.enabled);
  if (regexCb) regexCb.checked = Boolean(cfg.regexEnabled);
  if (emitHookCb) emitHookCb.checked = Boolean(cfg.emitPromptReadyEvent);
  if (autoTailCb) autoTailCb.checked = cfg.autoMatchTailByModel !== false;
  if (autoEscalateCb) autoEscalateCb.checked = cfg.autoEscalateStrictOnRefusal !== false;
  if (postProcSel) postProcSel.value = cfg.postProcessingOverride || '';

  const { options } = listTavernPresets(ctx, cfg, settings);
  if (!options.some((o) => o.value === cfg.sourcePresetName)) cfg.sourcePresetName = options[0]?.value || PRESET_SOURCE_BUILTIN;
  sourceSel.innerHTML = options
    .map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === cfg.sourcePresetName ? 'selected' : ''}>${escapeHtml(o.label)}</option>`)
    .join('');
  if (sysModeSel) sysModeSel.value = cfg.systemPromptMode;

  const resolvedSource = resolveEffectivePresetSource(ctx, cfg, settings, 'continue');
  const presetData = loadTavernPresetData(ctx, resolvedSource.effectiveKey, cfg, settings, 'continue');
  const { entries, assistantPrefill } = parsePresetPromptEntries(presetData);
  const regexScripts = parsePresetRegexScripts(presetData, ctx, cfg);

  if (autoRec) {
    cfg.manualEmptySelection = false;
    if (entries.length && !cfg.selectedEntryIds.some((id) => entries.some((e) => e.identifier === id))) {
      cfg.selectedEntryIds = resolveEffectiveEntryIds(entries, cfg).entryIds;
    }
    if (regexScripts.length && !cfg.selectedRegexIds.some((id) => regexScripts.some((s) => s.id === id))) {
      cfg.selectedRegexIds = recommendProseRegexIds(regexScripts);
    }
    saveSettings();
  }

  const { entryIds: effectiveIds } = resolveEffectiveEntryIds(entries, cfg);
  const selSet = new Set(effectiveIds);
  const checkedEntries = entries.filter((e) => selSet.has(e.identifier));

  // 同步快捷开关状态（严格破限〖严〗4条联动、缓存破坏防429、当前模型自动选尾提示）
  const strictBundleIds = entries.filter((e) => e.bundleKey === '严').map((e) => e.identifier);
  if (quickStrictCb) {
    quickStrictCb.disabled = strictBundleIds.length === 0;
    const strictOnCount = strictBundleIds.filter((id) => selSet.has(id)).length;
    quickStrictCb.checked = strictBundleIds.length > 0 && strictOnCount === strictBundleIds.length;
    quickStrictCb.indeterminate = strictOnCount > 0 && strictOnCount < strictBundleIds.length;
  }
  const cacheBustEntry = entries.find(
    (e) => e.identifier === 'hhv2-d1b205071fe5' || /缓存破坏/.test(String(e.name || ''))
  );
  if (quickCacheBustCb) {
    quickCacheBustCb.disabled = !cacheBustEntry;
    quickCacheBustCb.checked = Boolean(cacheBustEntry && selSet.has(cacheBustEntry.identifier));
  }
  if (autoTailHintEl) {
    const activeModel = resolveActiveModelForPreset(ctx, settings, 'continue');
    const showThoughts =
      typeof ctx?.chatCompletionSettings?.show_thoughts === 'boolean'
        ? ctx.chatCompletionSettings.show_thoughts
        : resolvedSource.effectiveKey !== PRESET_SOURCE_BUILTIN && Boolean(presetData?.show_thoughts);
    const matchedTailId =
      cfg.autoMatchTailByModel !== false && activeModel
        ? resolveAutoMatchedTailEntryId(entries, activeModel, showThoughts)
        : '';
    const matchedEntry = matchedTailId ? entries.find((e) => e.identifier === matchedTailId) : null;
    if (matchedEntry) {
      autoTailHintEl.textContent = `当前模型 ${activeModel} → 自动落位：${matchedEntry.name}`;
    } else if (activeModel) {
      autoTailHintEl.textContent = `当前模型：${activeModel}`;
    } else {
      autoTailHintEl.textContent = '';
    }
  }

  if (prefillCb) prefillCb.checked = Boolean(cfg.useAssistantPrefill);
  if (prefillInput) {
    prefillInput.value = cfg.customPrefillOverride !== null ? cfg.customPrefillOverride : assistantPrefill;
  }
  if (statsEl) {
    const origEnabledIds = entries.filter((e) => e.presetEnabled).map((e) => e.identifier);
    const hasDrift =
      cfg.userCustomizedSelection &&
      (origEnabledIds.length !== effectiveIds.length ||
        origEnabledIds.some((id) => !selSet.has(id)));
    const postProc = cfg.postProcessingOverride
      ? cfg.postProcessingOverride === 'none'
        ? '强制关闭'
        : cfg.postProcessingOverride
      : String(
          presetData?.custom_prompt_post_processing ?? ctx?.chatCompletionSettings?.custom_prompt_post_processing ?? ''
        ).trim();
    const flags = [];
    if (presetData?.squash_system_messages) flags.push('压缩System');
    if (postProc && postProc !== 'none') flags.push(`后处理:${postProc}`);
    const flagStr = flags.length ? ` · ${flags.join(' / ')}` : '';
    const driftStr = hasDrift ? ' · 已自定义勾选（点「还原预设开关」同步预设默认）' : '';
    statsEl.textContent = entries.length
      ? `已启用 ${checkedEntries.length}/${entries.length} 条${flagStr}${driftStr}`
      : '当前无可用预设条目';
  }

  const searchQuery = String(document.getElementById('ns-preset-search-input')?.value || '')
    .trim()
    .toLowerCase();
  const onlyEnabled = Boolean(document.getElementById('ns-preset-only-enabled-cb')?.checked);
  const onlyJb = Boolean(document.getElementById('ns-preset-only-jb-cb')?.checked);

  // 统计 〖...〗 联动组（如严格破限 〖严〗 的阶段一/配合user/配合绘梨衣/阶段二 4 条联动）
  const bundleMembersMap = new Map();
  for (const e of entries) {
    if (!e.bundleKey) continue;
    if (!bundleMembersMap.has(e.bundleKey)) bundleMembersMap.set(e.bundleKey, []);
    bundleMembersMap.get(e.bundleKey).push(e.identifier);
  }

  const visibleEntries = entries.filter((e) => {
    if (onlyEnabled && !selSet.has(e.identifier)) return false;
    if (onlyJb && e.category !== 'jb' && e.slot !== 'pre_history' && !/预填尾部/.test(e.sectionName || '')) {
      return false;
    }
    if (!searchQuery) return true;
    return `${e.name} ${e.sectionName || ''} ${e.identifier} ${e.content || ''}`
      .toLowerCase()
      .includes(searchQuery);
  });

  if (visibleEntries.length) {
    let lastSec = null;
    const htmlParts = [];
    for (const e of visibleEntries) {
      if (e.sectionName && e.sectionName !== lastSec) {
        lastSec = e.sectionName;
        htmlParts.push(`
          <div class="ns-preset-section-hdr">
            <span>${escapeHtml(e.sectionName)}</span>
            ${e.isMutuallyExclusive ? '<span class="ns-pill-tag ns-pill-gold">互斥单选</span>' : ''}
          </div>
        `);
      }
      const isChecked = selSet.has(e.identifier);
      const isExp = runtimeState.expandedPresetIds.has(e.identifier);
      const roleBadge =
        e.role === 'assistant'
          ? '<span class="ns-pill-tag ns-pill-gold">ASST</span>'
          : e.role === 'user'
          ? '<span class="ns-pill-tag ns-pill-accent">USER</span>'
          : '';
      const varBadge = e.isVarOnly ? '<span class="ns-pill-tag">变量</span>' : '';
      let bundleBadge = '';
      if (e.bundleKey) {
        const members = bundleMembersMap.get(e.bundleKey) || [];
        if (members.length > 1) {
          const onCnt = members.filter((mid) => selSet.has(mid)).length;
          const partial = onCnt > 0 && onCnt < members.length;
          bundleBadge = partial
            ? `<span class="ns-pill-tag ns-pill-gold" title="点击可一键同步开启/关闭全部 ${members.length} 条〖${escapeHtml(e.bundleKey)}〗联动词条">联动残缺 ${onCnt}/${members.length}</span>`
            : `<span class="ns-pill-tag ns-pill-accent" title="勾选/取消时将自动同步全部 ${members.length} 条〖${escapeHtml(e.bundleKey)}〗联动词条">联动 ${members.length}</span>`;
        }
      }
      htmlParts.push(`
        <div class="ns-preset-entry-row ${isChecked ? 'ns-entry-checked' : ''}">
          <div class="ns-preset-entry-head">
            <label class="ns-preset-entry-title-label">
              <input type="checkbox" class="ns-preset-entry-cb" data-peid="${escapeHtml(e.identifier)}" ${isChecked ? 'checked' : ''} />
              <span>${escapeHtml(e.name)}</span>
            </label>
            <div class="ns-preset-entry-meta">
              ${bundleBadge}
              ${roleBadge}
              ${varBadge}
              <span class="ns-pill-tag">${escapeHtml(e.slotLabel)}</span>
              <span class="ns-pill-tag">${escapeHtml(e.categoryLabel)}</span>
              <button class="ns-text-link ns-preset-preview-toggle" type="button" data-peid="${escapeHtml(e.identifier)}">${isExp ? '收起' : '预览'}</button>
            </div>
          </div>
          ${isExp ? `<div class="ns-preset-entry-preview">${escapeHtml(e.content)}</div>` : ''}
        </div>
      `);
    }
    entriesListEl.innerHTML = htmlParts.join('');
  } else {
    entriesListEl.innerHTML = entries.length
      ? '<div class="ns-empty-box">没有匹配当前检索条件的词条。</div>'
      : '<div class="ns-empty-box">未读取到酒馆对话预设（可在右上载入本地预设 JSON）。</div>';
  }

  const entryById = new Map(entries.map((e) => [e.identifier, e]));
  entriesListEl.querySelectorAll('.ns-preset-entry-cb').forEach((cb) =>
    cb.addEventListener('change', () => {
      const nextSet = new Set(effectiveIds);
      const targetId = cb.dataset.peid;
      const targetEntry = entryById.get(targetId);
      const linkedMembers =
        targetEntry?.bundleKey && (bundleMembersMap.get(targetEntry.bundleKey)?.length || 0) > 1
          ? bundleMembersMap.get(targetEntry.bundleKey)
          : [targetId];

      if (cb.checked) {
        // 互斥分组自动取消同组其他选项（与大型模块化酒馆预设「互斥」协议一致）
        if (targetEntry?.isMutuallyExclusive && targetEntry.sectionName) {
          for (const sibling of entries) {
            if (sibling.identifier !== targetId && sibling.sectionName === targetEntry.sectionName) {
              nextSet.delete(sibling.identifier);
            }
          }
        }
        // 〖...〗 联动组一键全开（如严格破限 〖严〗 全部 4 条同步启用）
        for (const mid of linkedMembers) nextSet.add(mid);
        settings.presetBridge.manualEmptySelection = false;
        settings.presetBridge.enabled = true;
      } else {
        for (const mid of linkedMembers) nextSet.delete(mid);
        settings.presetBridge.manualEmptySelection = nextSet.size === 0;
      }
      settings.presetBridge.selectedEntryIds = [...nextSet];
      settings.presetBridge.userCustomizedSelection = true;
      saveSettings();
      renderPresetBridgePane(false);
      updateTopNavStatusIndicators();
    })
  );
  entriesListEl.querySelectorAll('.ns-preset-preview-toggle').forEach((btn) =>
    btn.addEventListener('click', () => {
      const id = btn.dataset.peid;
      if (runtimeState.expandedPresetIds.has(id)) runtimeState.expandedPresetIds.delete(id);
      else runtimeState.expandedPresetIds.add(id);
      renderPresetBridgePane(false);
    })
  );

  // 渲染正则脚本清单
  const rxListEl = document.getElementById('ns-regex-scripts-list');
  const rxStatsEl = document.getElementById('ns-regex-stats-text');
  const rxGlobalCb = document.getElementById('ns-regex-include-global-cb');
  const clearPackBtn = document.getElementById('ns-regex-clear-pack-btn');
  if (rxGlobalCb) rxGlobalCb.checked = Boolean(cfg.includeGlobalTavernRegex);
  if (clearPackBtn) clearPackBtn.classList.toggle('ns-hidden', getEffectiveUploadedRegexScripts(cfg).length === 0);

  const rxSelSet = new Set(cfg.selectedRegexIds);
  const checkedRx = regexScripts.filter((s) => s.valid && rxSelSet.has(s.id));
  if (rxStatsEl) rxStatsEl.textContent = regexScripts.length ? `已选 ${checkedRx.length}/${regexScripts.length}` : '无附带正则';

  if (rxListEl) {
    rxListEl.innerHTML = regexScripts.length
      ? regexScripts
          .map((s) => {
            const isChecked = s.valid && rxSelSet.has(s.id);
            return `
              <div class="ns-preset-entry-row ${isChecked ? 'ns-entry-checked' : ''}">
                <div class="ns-preset-entry-head">
                  <label class="ns-preset-entry-title-label">
                    <input type="checkbox" class="ns-regex-item-cb" data-rxid="${escapeHtml(s.id)}" ${isChecked ? 'checked' : ''} ${!s.valid ? 'disabled' : ''} />
                    <span>${escapeHtml(s.name)}</span>
                  </label>
                  <div class="ns-preset-entry-meta">
                    <span class="ns-pill-tag">${escapeHtml(s.sourceLabel)}</span>
                    <span class="ns-pill-tag">${escapeHtml(s.valid ? s.categoryLabel : '语法不兼容')}</span>
                  </div>
                </div>
              </div>
            `;
          })
          .join('')
      : '<div class="ns-empty-box">当前预设无内嵌正则，可勾选全局 Regex 或导入正则 JSON。</div>';

    rxListEl.querySelectorAll('.ns-regex-item-cb').forEach((cb) =>
      cb.addEventListener('change', () => {
        const nextSet = new Set(settings.presetBridge.selectedRegexIds);
        if (cb.checked) {
          nextSet.add(cb.dataset.rxid);
          settings.presetBridge.regexEnabled = true;
        } else {
          nextSet.delete(cb.dataset.rxid);
        }
        settings.presetBridge.selectedRegexIds = [...nextSet];
        saveSettings();
        renderPresetBridgePane(false);
        updateTopNavStatusIndicators();
      })
    );
  }
}

function buildProfileSelectHtml(profiles, selectedId = '', defaultLabel = '跟随酒馆主连接') {
  const opts = [`<option value="" ${!selectedId ? 'selected' : ''}>${escapeHtml(defaultLabel)}</option>`];
  let matched = !selectedId;
  for (const p of profiles) {
    const isSel = p.id === selectedId;
    if (isSel) matched = true;
    opts.push(`<option value="${escapeHtml(p.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(p.displayLabel)}</option>`);
  }
  if (!matched && selectedId) opts.push(`<option value="${escapeHtml(selectedId)}" selected>已失效配置档</option>`);
  return opts.join('');
}

export function refreshSettingsProfileDropdowns() {
  const ctx = getSTContext();
  const settings = getSettings();
  const profiles = listConnectionProfiles(ctx);
  const p1 = document.getElementById('ns-setting-prose-profile');
  const p2 = document.getElementById('ns-setting-utility-profile');
  if (p1) p1.innerHTML = buildProfileSelectHtml(profiles, settings.proseProfileId);
  if (p2) p2.innerHTML = buildProfileSelectHtml(profiles, settings.utilityProfileId);
}

export function renderRouterFields() {
  const ctx = getSTContext();
  const settings = getSettings();
  const cmReady = isConnectionManagerAvailable(ctx);
  const profiles = listConnectionProfiles(ctx);
  const statusEl = document.getElementById('ns-router-cm-status');
  if (statusEl) {
    statusEl.textContent = !cmReady
      ? '未检测到 Connection Manager（默认使用酒馆主连接）'
      : profiles.length
      ? `已读取 ${profiles.length} 个 Connection Manager 配置档`
      : 'Connection Manager 已就绪（尚未创建配置档）';
  }

  const proseSel = document.getElementById('ns-router-prose-select');
  const utilSel = document.getElementById('ns-router-util-select');
  if (proseSel) proseSel.innerHTML = buildProfileSelectHtml(profiles, settings.proseProfileId);
  if (utilSel) utilSel.innerHTML = buildProfileSelectHtml(profiles, settings.utilityProfileId);
  const pTok = document.getElementById('ns-router-prose-tokens');
  const uTok = document.getElementById('ns-router-util-tokens');
  if (pTok) pTok.value = settings.proseMaxTokens || 4096;
  if (uTok) uTok.value = settings.utilityMaxTokens || 2048;
  const pCb = document.getElementById('ns-router-include-preset-cb');
  const sCb = document.getElementById('ns-router-strict-cb');
  if (pCb) pCb.checked = settings.cmIncludePreset !== false;
  if (sCb) sCb.checked = Boolean(settings.strictProfileRouting);

  const grid = document.getElementById('ns-router-overrides-grid');
  if (grid) {
    grid.innerHTML = Object.entries(TASK_META)
      .map(([taskKey, info]) => {
        const curVal = settings.taskProfileOverrides?.[taskKey] || '__INHERIT__';
        const opts = [
          `<option value="__INHERIT__" ${curVal === '__INHERIT__' ? 'selected' : ''}>继承默认${info.channel === 'prose' ? '主通道' : '副通道'}</option>`,
          `<option value="__MAIN_API__" ${curVal === '__MAIN_API__' ? 'selected' : ''}>强制主连接</option>`,
          ...profiles.map((p) => `<option value="${escapeHtml(p.id)}" ${curVal === p.id ? 'selected' : ''}>${escapeHtml(p.displayLabel)}</option>`),
        ].join('');
        return `<div><div class="ns-field-label"><span>${escapeHtml(info.label)}</span></div><select class="ns-select ns-task-override-select" data-task="${escapeHtml(taskKey)}">${opts}</select></div>`;
      })
      .join('');
    grid.querySelectorAll('.ns-task-override-select').forEach((sel) =>
      sel.addEventListener('change', () => {
        if (sel.value === '__INHERIT__') delete settings.taskProfileOverrides[sel.dataset.task];
        else settings.taskProfileOverrides[sel.dataset.task] = sel.value;
        saveSettings();
        updateTopNavStatusIndicators();
      })
    );
  }
}

function populateWritingSettingsFields() {
  const settings = getSettings();
  const book = getCurrentBook();
  if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();

  const setCb = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };
  setCb('ns-pref-asst-cont-cb', settings.assistantContinuationMode !== false);
  setCb('ns-pref-streaming-cb', settings.enableStreaming !== false);
  setCb('ns-pref-char-cb', settings.includeCharCard !== false);
  setCb('ns-pref-wi-cb', settings.includeWorldInfo !== false);
  setCb('ns-pref-mem-cb', settings.injectMemorySummaries !== false);
  setCb('ns-pref-threads-cb', settings.injectPlotThreads !== false);

  const ctxSel = document.getElementById('ns-context-chars-select');
  if (ctxSel) ctxSel.value = String(settings.maxContextChars || 6000);
  const wiBudgetSel = document.getElementById('ns-wi-budget-select');
  if (wiBudgetSel) wiBudgetSel.value = String(settings.maxWorldInfoChars || 6000);

  setCb('ns-voice-enabled-cb', book.voiceProfile.enabled);
  const analysisTa = document.getElementById('ns-voice-analysis-textarea');
  const excerptTa = document.getElementById('ns-voice-excerpt-textarea');
  const unified = resolveUnifiedStyleText(book);
  if (analysisTa) analysisTa.value = unified === DEFAULT_BOILERPLATE_STYLE ? '' : unified;
  if (excerptTa) excerptTa.value = book.voiceProfile.representativeExcerpt || '';
}

async function renderDebugInspector() {
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  const headlineEl = document.getElementById('ns-insp-headline');
  const wiListEl = document.getElementById('ns-insp-wi-list');
  const msgListEl = document.getElementById('ns-insp-messages-list');
  if (!headlineEl || !msgListEl) return;

  const rep = await computeCurrentInspectorReport();
  const tp = rep.transportPreview || null;
  const tpParts = [];
  if (tp?.source || tp?.model) {
    tpParts.push(`${tp.source || 'openai'}${tp.model ? `/${tp.model}` : ''}`);
  }
  if (tp?.postProcessing && tp.postProcessing !== 'none') {
    tpParts.push(`后处理:${tp.postProcessing}`);
  }
  if (tp?.squashSystemMessages) tpParts.push('压缩System');
  if (typeof tp?.useSysprompt === 'boolean') {
    tpParts.push(`SysPrompt:${tp.useSysprompt ? '开' : '关'}`);
  }
  if (tp?.lastActual?.transport) {
    const tMap = {
      ccs_native_payload: 'CCS原生直连',
      ccs_process_request: 'CCS多轮直连',
      ccs_send_request: 'CCS直连',
      connection_manager: 'CM配置档直连',
      generate_raw_fallback: 'generateRaw降级⚠',
      generate_raw: 'generateRaw',
    };
    const tLabel = tMap[tp.lastActual.transport] || tp.lastActual.transport;
    tpParts.push(`上次通道:${tLabel}${tp.lastActual.strippedPrefill ? '(已剥离Prefill)' : ''}`);
  }
  const tpSuffix = tpParts.length ? ` · [${tpParts.join(' · ')}]` : '';
  headlineEl.textContent = `「${chapter.title}」 · [${rep.routeLabel}] · 共 ${formatWordCount(rep.totalChars)}（约 ${rep.totalTokens.toLocaleString('zh-CN')} Tokens / ${rep.messageCount} 条消息）${tpSuffix}`;

  if (wiListEl) {
    const diags = rep.wiReport?.diagnostics || [];
    wiListEl.innerHTML = diags.length
      ? diags
          .slice(0, 20)
          .map(
            (d) => `
            <div class="ns-wi-diag-row ${d.included ? 'ns-wi-included' : ''}">
              <span style="font-size:12px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                <b>${escapeHtml(d.title)}</b> <span style="color:var(--ns-text-muted);">(${escapeHtml(d.reasonLabel)})</span>
              </span>
              <div class="ns-mini-seg" data-wistable="${escapeHtml(d.stableId)}">
                <button type="button" class="ns-mini-seg-btn ${d.overrideMode === 'auto' ? 'ns-active-auto' : ''}" data-wimode="auto">自动</button>
                <button type="button" class="ns-mini-seg-btn ${d.overrideMode === 'pinned' ? 'ns-active-pin' : ''}" data-wimode="pinned">强挂</button>
                <button type="button" class="ns-mini-seg-btn ${d.overrideMode === 'muted' ? 'ns-active-mute' : ''}" data-wimode="muted">屏蔽</button>
              </div>
            </div>
          `
          )
          .join('')
      : '';
    wiListEl.querySelectorAll('.ns-mini-seg-btn').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const stableId = btn.closest('[data-wistable]')?.dataset?.wistable;
        if (!stableId) return;
        book.wiOverrides = normalizeWIOverrides(book.wiOverrides);
        const pin = new Set(book.wiOverrides.pinnedIds);
        const mute = new Set(book.wiOverrides.mutedIds);
        pin.delete(stableId);
        mute.delete(stableId);
        if (btn.dataset.wimode === 'pinned') pin.add(stableId);
        if (btn.dataset.wimode === 'muted') mute.add(stableId);
        book.wiOverrides = { pinnedIds: [...pin], mutedIds: [...mute] };
        saveCurrentBookDebounced();
        await renderDebugInspector();
      })
    );
  }

  msgListEl.innerHTML = rep.messages
    .map(
      (m, i) => `
      <div class="ns-msg-stack-card">
        <div class="ns-row-between">
          <span class="ns-pill-tag ${m.role === 'assistant' ? 'ns-pill-gold' : m.role === 'system' ? 'ns-pill-accent' : ''}">#${i + 1} ${escapeHtml(String(m.role || 'user').toUpperCase())}</span>
          <span style="font-size:11px; color:var(--ns-text-muted);">${countWords(m.content || '')} 字 / ~${estimateTokens(m.content || '')} Tokens</span>
        </div>
        <pre class="ns-msg-stack-pre">${escapeHtml(m.content || '')}</pre>
      </div>
    `
    )
    .join('');
}

/* ---------------- 0. 全书一键拆书向导与跨章世界书聚合 ---------------- */

function getIngestOptionsFromUI() {
  return {
    scope: document.getElementById('ns-ing-scope-select')?.value || 'all',
    summaryDetailLevel: document.getElementById('ns-ing-detail-select')?.value || getSettings().summaryDetailLevel || 'detailed',
    fromCh: Math.max(1, Number(document.getElementById('ns-ing-from-ch')?.value) || 1),
    toCh: Math.max(1, Number(document.getElementById('ns-ing-to-ch')?.value) || 9999),
    extractSummary: Boolean(document.getElementById('ns-ing-cb-summary')?.checked),
    extractOutline: Boolean(document.getElementById('ns-ing-cb-outline')?.checked),
    extractWorldInfo: Boolean(document.getElementById('ns-ing-cb-wi')?.checked),
    extractCharacters: Boolean(document.getElementById('ns-ing-cb-chars')?.checked),
    extractThreads: Boolean(document.getElementById('ns-ing-cb-threads')?.checked),
    autoSynopsis: Boolean(document.getElementById('ns-ing-cb-synopsis')?.checked),
    autoVoice: Boolean(document.getElementById('ns-ing-cb-voice')?.checked),
    overwriteExisting: !Boolean(document.getElementById('ns-ing-skip-existing-cb')?.checked),
  };
}

function resolveIngestTargetChapters(book, retryFailedOnly = false) {
  const chapters = Array.isArray(book?.chapters) ? book.chapters : [];
  if (retryFailedOnly) {
    const failedSet = new Set(runtimeState.ingest.failedChapterIds || []);
    return chapters.filter((c) => failedSet.has(c.id) && getChapterWordsFast(c) >= 40);
  }
  const opts = getIngestOptionsFromUI();
  let list = chapters;
  if (opts.scope === 'imported' && runtimeState.ingest.lastImportedIds?.length) {
    const impSet = new Set(runtimeState.ingest.lastImportedIds);
    list = chapters.filter((c) => impSet.has(c.id));
  } else if (opts.scope === 'missing') {
    list = chapters.filter((c) => !c.summary?.trim() || !c.outline?.trim());
  } else if (opts.scope === 'custom') {
    const startIdx = Math.max(0, Math.min(opts.fromCh, opts.toCh) - 1);
    const endIdx = Math.min(chapters.length, Math.max(opts.fromCh, opts.toCh));
    list = chapters.slice(startIdx, endIdx);
  }
  return list.filter((c) => getChapterWordsFast(c) >= 40);
}

async function refreshIngestWorldBookSelect() {
  const sel = document.getElementById('ns-ing-wi-book-select');
  if (!sel) return;
  const book = getCurrentBook();
  const books = listAvailableWorldBooks();
  const preferred = book.linkedWorldBook || getDefaultBoundWorldName() || books[0] || '';
  sel.innerHTML = books.length
    ? books
        .map((n) => `<option value="${escapeHtml(n)}" ${n === preferred ? 'selected' : ''}>${escapeHtml(n)}</option>`)
        .join('')
    : '<option value="">（写入时将自动按书名新建世界书）</option>';
  if (preferred && book.linkedWorldBook !== preferred) {
    book.linkedWorldBook = preferred;
    saveCurrentBookDebounced();
  }
}

function renderIngestProgressUI() {
  const book = getCurrentBook();
  const st = runtimeState.ingest;
  const wrap = document.getElementById('ns-ing-progress-wrap');
  const textEl = document.getElementById('ns-ing-progress-text');
  const pctEl = document.getElementById('ns-ing-progress-pct');
  const barEl = document.getElementById('ns-ing-progress-bar');
  const logEl = document.getElementById('ns-ing-log-list');
  const startBtn = document.getElementById('ns-ing-start-btn');
  const pauseBtn = document.getElementById('ns-ing-pause-btn');
  const stopBtn = document.getElementById('ns-ing-stop-btn');
  const retryBtn = document.getElementById('ns-ing-retry-failed-btn');
  const statsEl = document.getElementById('ns-ing-stats-pill');

  const sumCnt = book.chapters.filter((c) => c.summary?.trim()).length;
  const outCnt = book.chapters.filter((c) => c.outline?.trim()).length;
  const chrCnt = (book.characterCards || []).length;
  const poolCnt = (book.ingestPool || []).length;
  if (statsEl) {
    statsEl.textContent = `已有摘要 ${sumCnt}/${book.chapters.length} · 细纲 ${outCnt}/${book.chapters.length} · 角色 ${chrCnt} · 世界书池 ${poolCnt} 条`;
  }

  if (startBtn) {
    startBtn.disabled = st.running || runtimeState.isGenerating;
    startBtn.innerHTML = `${iconSvg('play', true)}<span>${st.paused ? '继续拆书' : '开始全书拆书'}</span>`;
  }
  if (pauseBtn) {
    pauseBtn.classList.toggle('ns-hidden', !st.running);
    pauseBtn.disabled = st.paused;
    pauseBtn.innerHTML = `${iconSvg('pause', true)}<span>${st.paused ? '等待本章结束暂停...' : '本章后暂停'}</span>`;
  }
  if (stopBtn) stopBtn.classList.toggle('ns-hidden', !st.running);
  if (retryBtn) {
    const failedN = (st.failedChapterIds || []).length;
    retryBtn.classList.toggle('ns-hidden', st.running || failedN === 0);
    retryBtn.textContent = `重试失败章 (${failedN})`;
  }

  const hasActivity = st.running || st.completedCount > 0 || (st.logs && st.logs.length > 0);
  if (wrap) wrap.classList.toggle('ns-hidden', !hasActivity);
  if (hasActivity) {
    const pct = st.totalTarget > 0 ? Math.min(100, Math.round((st.completedCount / st.totalTarget) * 100)) : 0;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (barEl) barEl.style.width = `${pct}%`;
    if (textEl) {
      textEl.textContent = st.running
        ? `正在拆解 (${st.completedCount}/${st.totalTarget})：${st.currentChapterTitle || '...'}`
        : st.paused
        ? `已安全暂停于断点 (${st.completedCount}/${st.totalTarget})，随时可点「继续拆书」`
        : `拆书任务已结束（完成 ${st.completedCount}/${st.totalTarget} 章）`;
    }
    if (logEl) {
      logEl.innerHTML = (st.logs || [])
        .slice(-30)
        .map((line) => `<div class="ns-ing-log-line ${line.type === 'error' ? 'ns-log-err' : line.type === 'ok' ? 'ns-log-ok' : ''}">${escapeHtml(line.text)}</div>`)
        .join('');
      logEl.scrollTop = logEl.scrollHeight;
    }
  }
}

let ingestPoolShowAll = false;
let plannerTimelineShowAll = false;

function updateIngestPoolHeaderOnly(book = getCurrentBook()) {
  const pool = Array.isArray(book?.ingestPool) ? book.ingestPool : [];
  const checkedCount = pool.filter((e) => e.checked).length;
  const titleEl = document.getElementById('ns-ing-pool-title');
  const syncBtn = document.getElementById('ns-ing-sync-wi-btn');
  const polishBtn = document.getElementById('ns-ing-polish-wi-btn');
  if (titleEl) titleEl.textContent = `全书聚合世界书候选池（共 ${pool.length} 条 · 已勾选 ${checkedCount} 条）`;
  if (syncBtn) {
    syncBtn.disabled = checkedCount === 0 || runtimeState.isGenerating || runtimeState.ingest.running;
    syncBtn.textContent = checkedCount > 0 ? `一键写入 ${checkedCount} 条至世界书` : '一键写入绑定世界书';
  }
  if (polishBtn) {
    polishBtn.disabled = pool.length < 2 || runtimeState.isGenerating || runtimeState.ingest.running;
  }
}

function renderIngestPoolList() {
  const book = getCurrentBook();
  book.ingestPool = normalizeIngestPool(book.ingestPool, uid);
  const pool = book.ingestPool;
  updateIngestPoolHeaderOnly(book);

  const listEl = document.getElementById('ns-ing-pool-list');
  if (!listEl) return;

  if (!pool.length) {
    ingestPoolShowAll = false;
    listEl.innerHTML = '<div class="ns-empty-box">尚无聚合世界书条目。勾选上方「全书世界书」并点击「开始全书拆书」，各章提取的设定将在此自动合并去重。</div>';
    return;
  }

  const MAX_INITIAL = 40;
  const visibleItems = ingestPoolShowAll || pool.length <= MAX_INITIAL ? pool : pool.slice(0, MAX_INITIAL);
  const hiddenCount = pool.length - visibleItems.length;

  listEl.innerHTML =
    visibleItems
      .map(
        (item, idx) => `
      <div class="ns-card" data-pidx="${idx}">
        <div class="ns-row-between" style="flex-wrap:wrap; gap:6px;">
          <label class="ns-inline-check" style="font-weight:600; font-size:12.5px;">
            <input type="checkbox" class="ns-ing-pool-cb" data-pidx="${idx}" ${item.checked ? 'checked' : ''} />
            <span>[${escapeHtml(item.category)}] ${escapeHtml(item.name)}</span>
          </label>
          <div style="display:flex; gap:6px; align-items:center;">
            ${
              item.sourceChapters?.length
                ? `<span class="ns-pill-tag ns-pill-gold" title="${escapeHtml(item.sourceChapters.join(' / '))}">出自 ${item.sourceChapters.length} 章</span>`
                : ''
            }
            <button class="ns-icon-btn ns-ing-pool-del" type="button" data-pidx="${idx}" title="移除此条目">${iconSvg('close', true)}</button>
          </div>
        </div>
        <div class="ns-wi-fields-row">
          <select class="ns-select ns-ing-pool-cat" data-pidx="${idx}">
            ${['角色', '地点', '物品', '设定'].map((c) => `<option value="${c}" ${item.category === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
          <input class="ns-input ns-ing-pool-name" type="text" data-pidx="${idx}" value="${escapeHtml(item.name)}" placeholder="标准名称" />
          <input class="ns-input ns-ing-pool-keys" type="text" data-pidx="${idx}" value="${escapeHtml((item.keys || []).join(', '))}" placeholder="关键词（逗号分隔）" />
          <select class="ns-select ns-ing-pool-const" data-pidx="${idx}">
            <option value="keyword" ${!item.constant ? 'selected' : ''}>关键词触发</option>
            <option value="constant" ${item.constant ? 'selected' : ''}>常驻激活</option>
          </select>
        </div>
        <textarea class="ns-textarea ns-ing-pool-content" rows="2" data-pidx="${idx}">${escapeHtml(item.content)}</textarea>
      </div>
    `
      )
      .join('') +
    (hiddenCount > 0
      ? `<button type="button" class="ns-btn ns-btn-subtle ns-btn-sm ns-ing-pool-show-more" style="align-self:center;">展开其余 ${hiddenCount} 条世界书候选（全部共 ${pool.length} 条均会写入）</button>`
      : '');

  listEl.querySelector('.ns-ing-pool-show-more')?.addEventListener('click', () => {
    ingestPoolShowAll = true;
    renderIngestPoolList();
  });
  listEl.querySelectorAll('.ns-ing-pool-cb').forEach((el) =>
    el.addEventListener('change', () => {
      book.ingestPool[Number(el.dataset.pidx)].checked = el.checked;
      saveCurrentBookDebounced();
      updateIngestPoolHeaderOnly(book);
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-del').forEach((el) =>
    el.addEventListener('click', () => {
      book.ingestPool.splice(Number(el.dataset.pidx), 1);
      saveCurrentBookDebounced();
      renderIngestPoolList();
      renderIngestProgressUI();
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-cat').forEach((el) =>
    el.addEventListener('change', () => {
      book.ingestPool[Number(el.dataset.pidx)].category = el.value;
      saveCurrentBookDebounced();
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-name').forEach((el) =>
    el.addEventListener('input', () => {
      book.ingestPool[Number(el.dataset.pidx)].name = el.value;
      saveCurrentBookDebounced();
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-keys').forEach((el) =>
    el.addEventListener('input', () => {
      book.ingestPool[Number(el.dataset.pidx)].keys = el.value.split(/[,，、]+/).map((s) => s.trim()).filter(Boolean);
      saveCurrentBookDebounced();
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-const').forEach((el) =>
    el.addEventListener('change', () => {
      book.ingestPool[Number(el.dataset.pidx)].constant = el.value === 'constant';
      saveCurrentBookDebounced();
    })
  );
  listEl.querySelectorAll('.ns-ing-pool-content').forEach((el) =>
    el.addEventListener('input', () => {
      book.ingestPool[Number(el.dataset.pidx)].content = el.value;
      saveCurrentBookDebounced();
    })
  );
}

export async function renderIngestDrawer(presetScope = '') {
  const book = getCurrentBook();
  const overviewEl = document.getElementById('ns-ing-book-overview');
  const routeEl = document.getElementById('ns-ing-route-badge');
  const scopeSel = document.getElementById('ns-ing-scope-select');
  const fromEl = document.getElementById('ns-ing-from-ch');
  const toEl = document.getElementById('ns-ing-to-ch');
  const customWrap = document.getElementById('ns-ing-custom-range-wrap');

  const validChCount = book.chapters.filter((c) => getChapterWordsFast(c) >= 40).length;
  if (overviewEl) {
    overviewEl.textContent = `《${book.bookTitle}》 · 共 ${book.chapters.length} 章（有效正文 ${validChCount} 章，总计 ${formatWordCount(getBookTotalWordsFast(book))}）`;
  }
  if (routeEl) {
    const route = describeTaskRoute(getSTContext(), getSettings(), 'ingest');
    routeEl.textContent = `当前通道：${route.badgeText}`;
  }
  if (fromEl) {
    fromEl.max = String(Math.max(1, book.chapters.length));
    if (Number(fromEl.value) > book.chapters.length) fromEl.value = '1';
  }
  if (toEl) {
    toEl.max = String(Math.max(1, book.chapters.length));
    toEl.value = String(Math.max(1, book.chapters.length));
  }
  if (scopeSel) {
    const importedOpt = [...scopeSel.options].find((o) => o.value === 'imported');
    const impLen = (runtimeState.ingest.lastImportedIds || []).filter((id) => book.chapters.some((c) => c.id === id)).length;
    if (importedOpt) {
      importedOpt.textContent = impLen > 0 ? `刚导入的章节 (${impLen} 章)` : '刚导入的章节（暂无）';
      importedOpt.disabled = impLen === 0;
    }
    if (presetScope === 'imported' && impLen > 0) scopeSel.value = 'imported';
    else if (scopeSel.value === 'imported' && impLen === 0) scopeSel.value = 'all';
    if (customWrap) customWrap.classList.toggle('ns-hidden', scopeSel.value !== 'custom');
  }

  const detailSel = document.getElementById('ns-ing-detail-select');
  if (detailSel) detailSel.value = getSettings().summaryDetailLevel || 'detailed';
  const concSel = document.getElementById('ns-ing-concurrency-select');
  if (concSel) concSel.value = String(Math.max(1, Math.min(3, Number(getSettings().ingestConcurrency) || 1)));

  await refreshIngestWorldBookSelect();
  renderIngestProgressUI();
  renderIngestPoolList();
}

async function runBookIngestionLoop(retryFailedOnly = false) {
  if (runtimeState.ingest.running || runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const opts = getIngestOptionsFromUI();
  const concurrency = Math.max(
    1,
    Math.min(3, Number(document.getElementById('ns-ing-concurrency-select')?.value ?? getSettings().ingestConcurrency) || 1)
  );

  const needPerChapter =
    opts.extractSummary || opts.extractOutline || opts.extractWorldInfo || opts.extractCharacters || opts.extractThreads;
  if (!needPerChapter && !opts.autoSynopsis && !opts.autoVoice) {
    return notify('warning', '请至少勾选一项要提取的内容');
  }

  const targets = resolveIngestTargetChapters(book, retryFailedOnly);
  if (needPerChapter && !targets.length) {
    return notify('info', '所选范围内没有符合条件（>= 40 字）的章节需要拆解');
  }

  const st = runtimeState.ingest;
  st.running = true;
  st.paused = false;
  st.cancelRequested = false;
  st.totalTarget = targets.length;
  st.completedCount = 0;
  st.currentChapterTitle = '';
  if (!retryFailedOnly) st.failedChapterIds = [];
  st.logs = [
    {
      type: 'info',
      text: `开始全书拆书任务：目标 ${targets.length} 章${concurrency > 1 ? `（${concurrency} 路并发 · 按章序合盘）` : ''}`,
    },
  ];

  const route = describeTaskRoute(getSTContext(), getSettings(), 'ingest');
  setGeneratingUI(true, `[${route.badgeText}] 全书拆书中 (0/${targets.length})...`);
  renderIngestProgressUI();
  renderIngestPoolList();

  let successCount = 0;
  let skippedCount = 0;
  const nextFailed = [];

  try {
    if (needPerChapter) {
      const executeSingleChapterIngest = async (ch) => {
        const onlySumOut = !opts.extractWorldInfo && !opts.extractCharacters && !opts.extractThreads;
        const sumSatisfied = !opts.extractSummary || Boolean(ch.summary?.trim());
        const outSatisfied = !opts.extractOutline || Boolean(ch.outline?.trim());
        if (onlySumOut && !opts.overwriteExisting && sumSatisfied && outSatisfied) {
          return { status: 'skipped', ch };
        }
        try {
          const req = buildChapterIngestRequest(book, ch, opts);
          let parsed = null;
          let attemptErr = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            if (st.cancelRequested) break;
            try {
              const raw = await callTavernLLM(req, 'ingest');
              parsed = parseChapterIngestResult(raw);
              attemptErr = null;
              break;
            } catch (e) {
              attemptErr = e;
              const isFormatErr = /JSON|SyntaxError|解析|空/i.test(String(e?.message || ''));
              if (attempt === 1 && isFormatErr && !st.cancelRequested) {
                st.logs.push({ type: 'info', text: `↻ ${ch.title} 返回格式异常，正在自动重试一次...` });
                renderIngestProgressUI();
                continue;
              }
              throw e;
            }
          }
          if (attemptErr || !parsed) throw attemptErr || new Error('拆书返回为空');
          return { status: 'ok', ch, parsed };
        } catch (err) {
          return { status: st.cancelRequested ? 'aborted' : 'error', ch, err };
        }
      };

      const commitChapterOutcome = async (outcome) => {
        const { ch } = outcome;
        if (outcome.status === 'skipped') {
          skippedCount++;
          st.completedCount++;
          st.logs.push({ type: 'info', text: `↷ 跳过「${ch.title}」（已有摘要与细纲）` });
        } else if (outcome.status === 'ok') {
          const res = applyChapterIngestResult(book, ch, outcome.parsed, opts, uid);
          await dbSaveBook(book);
          successCount++;
          st.completedCount++;
          const parts = [];
          if (res.summaryUpdated) parts.push('摘要✓');
          if (res.outlineUpdated) parts.push('细纲✓');
          if (res.charactersUpdated) parts.push(`角色+${res.charactersUpdated}`);
          if (res.threadsAdded || res.threadsUpdated) parts.push(`线索+${res.threadsAdded + res.threadsUpdated}`);
          if (res.worldAddedOrMerged) parts.push(`世界书+${res.worldAddedOrMerged}`);
          st.logs.push({ type: 'ok', text: `✓ ${ch.title}：${parts.join(' · ') || '已完成'}` });
        } else if (outcome.status === 'aborted') {
          st.logs.push({ type: 'info', text: `■ 已按用户指令中止于「${ch.title}」` });
        } else {
          nextFailed.push(ch.id);
          st.completedCount++;
          st.logs.push({ type: 'error', text: `✕ ${ch.title} 失败：${outcome.err?.message || '请求异常'}` });
        }
        renderIngestProgressUI();
        updateIngestPoolHeaderOnly(book);
      };

      if (concurrency <= 1) {
        for (let i = 0; i < targets.length; i++) {
          if (st.paused || st.cancelRequested) break;
          const ch = targets[i];
          st.currentChapterTitle = ch.title;
          setGeneratingUI(true, `[${route.badgeText}] 全书拆书 (${i + 1}/${targets.length})：${ch.title}...`);
          renderIngestProgressUI();

          const outcome = await executeSingleChapterIngest(ch);
          await commitChapterOutcome(outcome);
          if (outcome.status === 'aborted') break;

          // 章节间温和节流 500ms，减少中转站 RPM 限流与 502 概率
          if (i < targets.length - 1 && !st.paused && !st.cancelRequested) {
            await new Promise((r) => setTimeout(r, 500));
          }
        }
      } else {
        // 并发工作池 + 严格按章节顺序合盘写盘（防乱序覆盖与竞态写盘）
        const pendingByIdx = new Map();
        let nextDispatchIdx = 0;
        let nextCommitIdx = 0;
        let isCommitting = false;
        let commitAgain = false;

        const flushOrderedCommits = async () => {
          if (isCommitting) {
            commitAgain = true;
            return;
          }
          isCommitting = true;
          try {
            do {
              commitAgain = false;
              while (pendingByIdx.has(nextCommitIdx)) {
                const outcome = pendingByIdx.get(nextCommitIdx);
                pendingByIdx.delete(nextCommitIdx);
                nextCommitIdx++;
                await commitChapterOutcome(outcome);
              }
            } while (commitAgain);
          } finally {
            isCommitting = false;
          }
        };

        const workerCount = Math.min(concurrency, targets.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (!st.paused && !st.cancelRequested) {
            const idx = nextDispatchIdx++;
            if (idx >= targets.length) break;
            const ch = targets[idx];
            st.currentChapterTitle = ch.title;
            setGeneratingUI(
              true,
              `[${route.badgeText}] 并发拆书 x${workerCount} (${st.completedCount}/${targets.length})：${ch.title}...`
            );
            renderIngestProgressUI();

            const outcome = await executeSingleChapterIngest(ch);
            pendingByIdx.set(idx, outcome);
            await flushOrderedCommits();

            if (!st.paused && !st.cancelRequested && nextDispatchIdx < targets.length) {
              await new Promise((r) => setTimeout(r, 200));
            }
          }
        });

        await Promise.all(workers);
        await flushOrderedCommits();
        // 若中途暂停/中止导致部分非连续序号残留已完成结果，仍按序号补交落盘，不丢已完成章节
        const leftoverKeys = [...pendingByIdx.keys()].sort((a, b) => a - b);
        for (const k of leftoverKeys) {
          await commitChapterOutcome(pendingByIdx.get(k));
          pendingByIdx.delete(k);
        }
      }
    }

    st.failedChapterIds = nextFailed;

    // 失败熔断：若本轮目标章节全部失败（0 成功），不再对故障/限流接口补发总纲与文风请求
    if (needPerChapter && successCount === 0 && skippedCount === 0 && nextFailed.length > 0 && !st.paused && !st.cancelRequested) {
      st.logs.push({ type: 'error', text: '■ 本轮拆书章节全部失败，已熔断并跳过总纲与文风提炼（请检查接口健康度或稍后点「重试失败章」）' });
      renderIngestProgressUI();
    } else if (!st.paused && !st.cancelRequested) {
      if (opts.autoSynopsis && book.chapters.some((c) => c.summary?.trim() || c.outline?.trim() || getChapterWordsFast(c) >= 60)) {
        st.currentChapterTitle = '正在归纳全书宏观总纲...';
        setGeneratingUI(true, '正在自动归纳全书宏观总纲...');
        renderIngestProgressUI();
        try {
          const syn = await callTavernLLM(buildSynopsisAndArcPlanRequest(book, { mode: 'synopsis' }), 'planner');
          if (syn?.trim()) {
            book.globalSynopsis = syn.trim();
            await dbSaveBook(book);
            st.logs.push({ type: 'ok', text: `✓ 全书总纲已自动归纳（${countWords(syn)} 字）` });
          }
        } catch (err) {
          st.logs.push({ type: 'error', text: `✕ 自动归纳总纲失败：${err?.message || '异常'}` });
        }
      }

      if (opts.autoVoice) {
        const sampleCh = [...book.chapters].sort((a, b) => getChapterWordsFast(b) - getChapterWordsFast(a))[0];
        const sampleText = String(sampleCh?.content || '').trim().slice(0, 3800);
        if (countWords(sampleText) >= 120) {
          st.currentChapterTitle = '正在提炼原著文风与原句标本...';
          setGeneratingUI(true, '正在提炼原著文风与原句标本...');
          renderIngestProgressUI();
          try {
            const voiceRaw = await callTavernLLM(buildVoiceExtractionRequest(sampleText, book.bookTitle), 'voice');
            const vRes = parseVoiceExtractionResult(voiceRaw, sampleText);
            book.voiceProfile = {
              enabled: true,
              summaryTag: vRes.summaryTag,
              sourceSample: sampleText,
              styleAnalysis: vRes.styleAnalysis,
              representativeExcerpt: vRes.representativeExcerpt,
              updatedAt: Date.now(),
            };
            syncBookUnifiedStyle(book, vRes.styleAnalysis);
            await dbSaveBook(book);
            st.logs.push({ type: 'ok', text: `✓ 原著文风标本已提炼${vRes.summaryTag ? `：「${vRes.summaryTag}」` : ''}` });
          } catch (err) {
            st.logs.push({ type: 'error', text: `✕ 提炼文风标本失败：${err?.message || '异常'}` });
          }
        }
      }
    }

    if (st.paused) {
      notify('info', `已安全暂停（已完成 ${successCount} 章，进度与世界书候选池已落盘）`);
    } else if (st.cancelRequested) {
      notify('info', `已中止拆书（已完成 ${successCount} 章的成果已自动保存）`);
    } else {
      notify(
        nextFailed.length ? 'warning' : 'success',
        `拆书完成：成功 ${successCount} 章${skippedCount ? ` · 跳过 ${skippedCount} 章` : ''}${nextFailed.length ? ` · 失败 ${nextFailed.length} 章` : ''} · 聚合世界书 ${(book.ingestPool || []).length} 条`
      );
    }
  } finally {
    st.running = false;
    setGeneratingUI(false, '');
    await renderStudioAll();
    renderIngestProgressUI();
    renderIngestPoolList();
  }
}

async function handlePolishIngestPool() {
  const book = getCurrentBook();
  if (runtimeState.isGenerating || runtimeState.ingest.running) return;
  if (!book.ingestPool?.length) return notify('warning', '世界书候选池为空');

  setGeneratingUI(true, `正在 AI 精炼与去重合并 ${book.ingestPool.length} 条全书世界书...`);
  try {
    const req = buildWorldInfoPolishRequest(book, book.ingestPool);
    const raw = await callTavernLLM(req, 'worldinfo');
    const beforeLen = book.ingestPool.length;
    book.ingestPool = parseWorldInfoPolishResult(raw, book.ingestPool, uid);
    await dbSaveBook(book);
    renderIngestPoolList();
    renderIngestProgressUI();
    notify('success', `AI 精炼合并完成：${beforeLen} 条 → ${book.ingestPool.length} 条高质量词条`);
  } catch (err) {
    notify('error', `精炼世界书失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
    renderIngestPoolList();
  }
}

async function handleSyncIngestPoolToWorldInfo() {
  if (runtimeState.isGenerating || runtimeState.ingest.running) return;
  const book = getCurrentBook();
  const selected = (book.ingestPool || []).filter((e) => e.checked && e.name?.trim() && e.content?.trim());
  if (!selected.length) return notify('warning', '请至少勾选一条聚合世界书设定');

  const existingName = document.getElementById('ns-ing-wi-book-select')?.value?.trim() || book.linkedWorldBook || '';
  const targetBookName = existingName || `${book.bookTitle || '小说'}世界书`.replace(/[\\/:*?"<>|]/g, '_');

  setGeneratingUI(true, `正在批量写入 ${selected.length} 条至世界书「${targetBookName}」...`);
  try {
    let wiData = existingName ? (await loadWorldBookData(targetBookName)) || { entries: {} } : { entries: {} };
    if (!wiData.entries || typeof wiData.entries !== 'object') wiData.entries = {};
    const existingList = Object.values(wiData.entries);

    let createdCount = 0;
    let updatedCount = 0;
    const touchedComments = new Set();

    for (const item of selected) {
      const cleanName = item.name.trim();
      const keys = [...new Set([cleanName, ...(item.keys || [])].map((k) => String(k || '').trim()).filter(Boolean))];
      const formattedComment = `[${item.category}] ${cleanName}`;
      touchedComments.add(formattedComment);

      const matched = findMatchingExistingWIEntry(existingList, cleanName, keys);
      if (matched) {
        matched.key = [
          ...new Set(
            [].concat(matched.key || []).flatMap((k) => String(k).split(',')).map((k) => k.trim()).concat(keys).filter(Boolean)
          ),
        ];
        if (!matched.comment) matched.comment = formattedComment;
        if (item.constant) matched.constant = true;
        const oldText = String(matched.content || '').trim();
        const nextText = item.content.trim();
        if (!oldText.includes(nextText)) {
          matched.content = oldText ? `${oldText}\n${nextText}` : nextText;
        }
        updatedCount++;
      } else {
        const entry = createStandardWIEntry(targetBookName, wiData);
        entry.comment = formattedComment;
        entry.key = keys;
        entry.content = item.content.trim();
        entry.constant = Boolean(item.constant);
        entry.disable = false;
        existingList.push(entry);
        createdCount++;
      }
    }

    await saveWorldBookData(targetBookName, wiData);
    book.linkedWorldBook = targetBookName;

    const syncedForGlossary = Object.values(wiData.entries).filter((e) => e && touchedComments.has(String(e.comment || '').trim()));
    const { addedCount: glossaryAdded } = seedGlossaryFromWorldInfoEntries(book, syncedForGlossary, uid);

    // 写入成功的条目从候选池清除，避免重复写入
    const selectedIdSet = new Set(selected.map((s) => s.id));
    book.ingestPool = (book.ingestPool || []).filter((e) => !selectedIdSet.has(e.id));
    await dbSaveBook(book);

    runtimeState.wiExistingCount = Object.keys(wiData.entries).length;
    await refreshIngestWorldBookSelect();
    const countSpan = document.getElementById('ns-wi-existing-count');
    if (countSpan) countSpan.textContent = `已有 ${runtimeState.wiExistingCount} 条`;
    renderIngestPoolList();
    renderIngestProgressUI();
    updateTopNavStatusIndicators(book);

    notify(
      'success',
      `已批量写入世界书「${targetBookName}」：新增 ${createdCount} / 更新 ${updatedCount}${glossaryAdded > 0 ? `（联动登记 ${glossaryAdded} 条标准词表）` : ''}`
    );
  } catch (err) {
    notify('error', `批量写入世界书失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
    renderIngestPoolList();
  }
}

/* ---------------- 0.5 大纲规划与任意章节魔改分叉 (What-If) ---------------- */

function switchPlannerSubView(mode = 'outline') {
  const m = mode === 'fork' ? 'fork' : 'outline';
  document.getElementById('ns-plan-seg-outline')?.classList.toggle('ns-active', m === 'outline');
  document.getElementById('ns-plan-seg-fork')?.classList.toggle('ns-active', m === 'fork');
  document.getElementById('ns-plan-outline-view')?.classList.toggle('ns-hidden', m !== 'outline');
  document.getElementById('ns-plan-fork-view')?.classList.toggle('ns-hidden', m !== 'fork');
}

function syncDefaultForkTitle() {
  const book = getCurrentBook();
  const sel = document.getElementById('ns-fork-chapter-select');
  const titleInp = document.getElementById('ns-fork-title-input');
  if (!sel || !titleInp) return;
  const idx = book.chapters.findIndex((c) => c.id === sel.value);
  const chNo = idx >= 0 ? idx + 1 : 1;
  titleInp.value = `${book.bookTitle || '原著'} · 魔改线(第${chNo}章)`;
}

function renderPlannedChaptersPreview() {
  const wrap = document.getElementById('ns-plan-preview-wrap');
  const listEl = document.getElementById('ns-plan-preview-list');
  const plans = runtimeState.plannedChapters || [];
  if (!wrap || !listEl) return;
  wrap.classList.toggle('ns-hidden', plans.length === 0);
  if (!plans.length) return;

  listEl.innerHTML = plans
    .map(
      (p, idx) => `
      <div class="ns-card">
        <div class="ns-row-between" style="gap:6px;">
          <input class="ns-input ns-plan-draft-title" type="text" data-didx="${idx}" value="${escapeHtml(p.title)}" style="font-weight:600;" />
          <button class="ns-icon-btn ns-plan-draft-del" type="button" data-didx="${idx}">${iconSvg('close', true)}</button>
        </div>
        <textarea class="ns-textarea ns-plan-draft-outline" rows="2" data-didx="${idx}">${escapeHtml(p.outline)}</textarea>
      </div>
    `
    )
    .join('');

  listEl.querySelectorAll('.ns-plan-draft-title').forEach((el) =>
    el.addEventListener('input', () => {
      runtimeState.plannedChapters[Number(el.dataset.didx)].title = el.value;
    })
  );
  listEl.querySelectorAll('.ns-plan-draft-outline').forEach((el) =>
    el.addEventListener('input', () => {
      runtimeState.plannedChapters[Number(el.dataset.didx)].outline = el.value;
    })
  );
  listEl.querySelectorAll('.ns-plan-draft-del').forEach((el) =>
    el.addEventListener('click', () => {
      runtimeState.plannedChapters.splice(Number(el.dataset.didx), 1);
      renderPlannedChaptersPreview();
    })
  );
}

export function renderPlannerDrawer() {
  const book = getCurrentBook();
  const activeCh = getActiveChapter(book);

  const synEl = document.getElementById('ns-plan-synopsis-input');
  if (synEl) synEl.value = book.globalSynopsis || '';

  const tlTitle = document.getElementById('ns-plan-timeline-title');
  if (tlTitle) tlTitle.textContent = `全书章节细纲时间轴（共 ${book.chapters.length} 章）`;

  const tlEl = document.getElementById('ns-plan-timeline-list');
  if (tlEl) {
    const MAX_TL = 40;
    const activeIdx = Math.max(0, book.chapters.findIndex((c) => c.id === activeCh.id));
    let displaySlice = book.chapters.map((ch, idx) => ({ ch, idx }));
    let hiddenCount = 0;
    if (!plannerTimelineShowAll && displaySlice.length > MAX_TL) {
      const start = Math.max(0, Math.min(displaySlice.length - MAX_TL, activeIdx - 10));
      displaySlice = displaySlice.slice(start, start + MAX_TL);
      hiddenCount = book.chapters.length - displaySlice.length;
    }

    tlEl.innerHTML =
      displaySlice
        .map(
          ({ ch, idx }) => `
        <div class="ns-card ${ch.id === activeCh.id ? 'ns-card-highlight' : ''}">
          <div class="ns-row-between" style="gap:6px; flex-wrap:wrap;">
            <strong style="font-size:12.5px;">#${idx + 1} ${escapeHtml(ch.title)} <span style="font-weight:400; color:var(--ns-text-muted);">(${getChapterWordsFast(ch).toLocaleString('zh-CN')}字)</span></strong>
            <div style="display:flex; gap:8px;">
              <button class="ns-text-link ns-tl-jump-btn" type="button" data-chid="${escapeHtml(ch.id)}">跳转写作</button>
              <button class="ns-text-link ns-tl-fork-btn" type="button" data-chid="${escapeHtml(ch.id)}" style="color:var(--ns-gold);">从此章魔改分叉</button>
            </div>
          </div>
          <textarea class="ns-textarea ns-tl-outline-inp" rows="2" data-chid="${escapeHtml(ch.id)}" placeholder="暂无本章细纲（可通过「全书拆书」自动提取或手动编辑）...">${escapeHtml(ch.outline || '')}</textarea>
          ${ch.summary?.trim() ? `<div style="font-size:11.5px; color:var(--ns-text-muted); line-height:1.5;"><b>摘要：</b>${escapeHtml(ch.summary)}</div>` : ''}
        </div>
      `
        )
        .join('') +
      (hiddenCount > 0
        ? `<button type="button" class="ns-btn ns-btn-subtle ns-btn-sm ns-tl-show-all" style="align-self:center;">显示全部 ${book.chapters.length} 章时间轴（当前聚焦附近 ${displaySlice.length} 章以防长篇卡顿）</button>`
        : '');

    tlEl.querySelector('.ns-tl-show-all')?.addEventListener('click', () => {
      plannerTimelineShowAll = true;
      renderPlannerDrawer();
    });

    tlEl.querySelectorAll('.ns-tl-outline-inp').forEach((ta) =>
      ta.addEventListener('input', () => {
        const ch = book.chapters.find((c) => c.id === ta.dataset.chid);
        if (ch) {
          ch.outline = ta.value;
          saveCurrentBookDebounced();
          if (ch.id === activeCh.id) {
            const mainOut = document.getElementById('ns-chapter-outline');
            if (mainOut) mainOut.value = ta.value;
          }
        }
      })
    );
    tlEl.querySelectorAll('.ns-tl-jump-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        switchActiveChapter(btn.dataset.chid);
        closeStudioDrawer();
      })
    );
    tlEl.querySelectorAll('.ns-tl-fork-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        switchPlannerSubView('fork');
        const sel = document.getElementById('ns-fork-chapter-select');
        if (sel) {
          sel.value = btn.dataset.chid;
          syncDefaultForkTitle();
        }
      })
    );
  }

  const forkSel = document.getElementById('ns-fork-chapter-select');
  if (forkSel) {
    forkSel.innerHTML = book.chapters
      .map((ch, idx) => `<option value="${escapeHtml(ch.id)}" ${ch.id === activeCh.id ? 'selected' : ''}>第 ${idx + 1} 章 · ${escapeHtml(ch.title)}</option>`)
      .join('');
    syncDefaultForkTitle();
  }

  renderPlannedChaptersPreview();
}

async function handleGenerateBookSynopsis() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  setGeneratingUI(true, '正在归纳全书宏观总纲...');
  try {
    const out = await callTavernLLM(buildSynopsisAndArcPlanRequest(book, { mode: 'synopsis' }), 'planner');
    if (out?.trim()) {
      book.globalSynopsis = out.trim();
      saveCurrentBookDebounced();
      const synEl = document.getElementById('ns-plan-synopsis-input');
      if (synEl) synEl.value = book.globalSynopsis;
      const sideSyn = document.getElementById('ns-global-synopsis');
      if (sideSyn) sideSyn.value = book.globalSynopsis;
      notify('success', `已归纳全书总纲（${countWords(out)} 字）`);
    }
  } catch (err) {
    notify('error', `归纳总纲失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

async function handleArchiveAllVolumes() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const targets = book.volumes.filter((v) => !v.volumeSummary?.trim() && book.chapters.some((c) => c.volumeId === v.id && (c.summary?.trim() || getChapterWordsFast(c) >= 50)));
  if (!targets.length) return notify('info', '所有包含内容的分卷均已有宏观归档');
  setGeneratingUI(true, `正在补全 ${targets.length} 个分卷的宏观归档...`);
  let ok = 0;
  try {
    for (let i = 0; i < targets.length; i++) {
      setGeneratingUI(true, `正在合成分卷归档 (${i + 1}/${targets.length})：${targets[i].title}...`);
      const out = await callTavernLLM(buildVolumeSummaryRequest(book, targets[i]), 'volume_summary');
      if (out?.trim()) {
        targets[i].volumeSummary = out.trim();
        targets[i].archivedInPrompt = true;
        ok++;
      }
    }
    await dbSaveBook(book);
    notify('success', `已完成 ${ok} 个分卷的宏观归档`);
  } catch (err) {
    notify('error', `分卷归档失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

async function handleGenerateNextArcPlan(overrideDirection = null, overrideCount = null) {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const count = Number(overrideCount ?? document.getElementById('ns-plan-count-select')?.value ?? 5) || 5;
  const direction = String(overrideDirection ?? document.getElementById('ns-plan-direction-input')?.value ?? '').trim();
  const route = describeTaskRoute(getSTContext(), getSettings(), 'planner');
  setGeneratingUI(true, `[${route.badgeText}] 正在规划接下来 ${count} 章大纲...`);
  try {
    const req = buildSynopsisAndArcPlanRequest(book, { mode: 'next_chapters', chapterCount: count, userDirection: direction });
    const raw = await callTavernLLM(req, 'planner');
    runtimeState.plannedChapters = parseArcPlanResult(raw);
    renderPlannedChaptersPreview();
    notify('success', `已生成 ${runtimeState.plannedChapters.length} 章后续大纲，审阅后可一键批量建章`);
  } catch (err) {
    notify('error', `规划后续大纲失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

async function handleApplyPlannedChapters() {
  const plans = (runtimeState.plannedChapters || []).filter((p) => p.title?.trim());
  if (!plans.length) return;
  const book = getCurrentBook();
  const lastVolId = book.volumes[book.volumes.length - 1]?.id || book.volumes[0].id;
  const added = plans.map((p, idx) =>
    createEmptyChapter(book.chapters.length + idx + 1, { title: p.title.trim(), outline: p.outline.trim() }, lastVolId)
  );
  book.chapters.push(...added);
  reorderBookChaptersByVolumes(book);
  recomputeBookWordCache(book);
  runtimeState.plannedChapters = [];
  runtimeState.activeChapterId = added[0].id;
  book.activeChapterId = added[0].id;
  await dbSaveBook(book);
  await renderStudioAll();
  closeStudioDrawer();
  notify('success', `已批量新建 ${added.length} 章并跳转至「${added[0].title}」`);
}

async function handleCreateWhatIfFork(alsoPlanNext = false) {
  if (runtimeState.isGenerating || runtimeState.ingest.running) {
    return notify('warning', '请先等待或停止当前生成/拆书任务');
  }
  const sourceBook = getCurrentBook();
  const chapterId = document.getElementById('ns-fork-chapter-select')?.value || getActiveChapter(sourceBook).id;
  const newTitle = (document.getElementById('ns-fork-title-input')?.value || '').trim();
  const premise = (document.getElementById('ns-fork-premise-input')?.value || '').trim();
  const keepProse = Boolean(document.getElementById('ns-fork-keep-prose-cb')?.checked);

  if (!premise) {
    return notify('warning', '请填写魔改分叉的核心设定（例如：要改变什么剧情转折或结局）');
  }

  try {
    const forkedRaw = createWhatIfForkBook(
      sourceBook,
      chapterId,
      { newTitle, divergencePremise: premise, keepForkChapterContent: keepProse },
      uid
    );
    const forkedBook = normalizeBookStructure(forkedRaw);
    await dbSaveBook(forkedBook);
    await dbCreateSnapshot(forkedBook, `从《${sourceBook.bookTitle}》魔改分叉初始快照`, getSettings().maxSnapshotsPerBook);
    await switchBookFromShelf(forkedBook.bookId);

    const premInp = document.getElementById('ns-fork-premise-input');
    if (premInp) premInp.value = '';

    if (alsoPlanNext) {
      switchPlannerSubView('outline');
      renderPlannerDrawer();
      const dirInp = document.getElementById('ns-plan-direction-input');
      if (dirInp) dirInp.value = premise;
      notify('success', `已创建魔改分叉新书《${forkedBook.bookTitle}》，正在规划后续 5 章...`);
      await handleGenerateNextArcPlan(premise, 5);
    } else {
      closeStudioDrawer();
      notify('success', `已创建独立魔改分叉新书《${forkedBook.bookTitle}》（原书完好无损）`);
    }
  } catch (err) {
    notify('error', `创建分叉失败：${err.message}`);
  }
}

/* ---------------- 事件绑定 ---------------- */

export function bindDrawerModalEvents() {
  document.getElementById('ns-close-drawer-btn')?.addEventListener('click', closeStudioDrawer);

  // 防拖选文本误关遮罩
  let backdropDown = false;
  const backdrop = document.getElementById('ns-drawer-modal');
  backdrop?.addEventListener('mousedown', (e) => {
    backdropDown = e.target.id === 'ns-drawer-modal';
  });
  backdrop?.addEventListener('click', (e) => {
    if (backdropDown && e.target.id === 'ns-drawer-modal') closeStudioDrawer();
    backdropDown = false;
  });

  document.querySelectorAll('[data-open-drawer]').forEach((btn) =>
    btn.addEventListener('click', () => openStudioDrawer(btn.dataset.openDrawer))
  );

  // 全书拆书向导事件
  document.getElementById('ns-ing-scope-select')?.addEventListener('change', (e) => {
    document.getElementById('ns-ing-custom-range-wrap')?.classList.toggle('ns-hidden', e.target.value !== 'custom');
  });
  document.getElementById('ns-ing-detail-select')?.addEventListener('change', (e) => {
    getSettings().summaryDetailLevel = e.target.value;
    saveSettings();
  });
  document.getElementById('ns-ing-concurrency-select')?.addEventListener('change', (e) => {
    getSettings().ingestConcurrency = Math.max(1, Math.min(3, Number(e.target.value) || 1));
    saveSettings();
  });
  document.getElementById('ns-ing-wi-book-select')?.addEventListener('change', (e) => {
    const book = getCurrentBook();
    book.linkedWorldBook = e.target.value;
    saveCurrentBookDebounced();
    updateTopNavStatusIndicators(book);
  });
  document.getElementById('ns-ing-create-book-btn')?.addEventListener('click', async () => {
    if (runtimeState.isGenerating || runtimeState.ingest.running) return;
    const book = getCurrentBook();
    const suggested = `${book.bookTitle || '小说'}世界书`.replace(/[\\/:*?"<>|]/g, '_');
    const name = globalThis.prompt('输入要新建并绑定的世界书名称：', suggested);
    if (!name?.trim()) return;
    const safeName = name.trim().replace(/[\\/:*?"<>|]/g, '_');
    try {
      await saveWorldBookData(safeName, { entries: {} });
      book.linkedWorldBook = safeName;
      saveCurrentBookDebounced();
      await refreshIngestWorldBookSelect();
      await refreshWITargetBookSelector();
      notify('success', `已创建并绑定世界书「${safeName}」`);
    } catch (err) {
      notify('error', `创建世界书失败：${err.message}`);
    }
  });
  document.getElementById('ns-ing-start-btn')?.addEventListener('click', () => runBookIngestionLoop(false));
  document.getElementById('ns-ing-retry-failed-btn')?.addEventListener('click', () => runBookIngestionLoop(true));
  document.getElementById('ns-ing-pause-btn')?.addEventListener('click', () => {
    runtimeState.ingest.paused = true;
    renderIngestProgressUI();
  });
  document.getElementById('ns-ing-stop-btn')?.addEventListener('click', () => {
    runtimeState.ingest.cancelRequested = true;
    abortActiveRoutedRequest();
    renderIngestProgressUI();
  });
  document.getElementById('ns-ing-polish-wi-btn')?.addEventListener('click', handlePolishIngestPool);
  document.getElementById('ns-ing-pool-select-all-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    (book.ingestPool || []).forEach((e) => (e.checked = true));
    saveCurrentBookDebounced();
    renderIngestPoolList();
  });
  document.getElementById('ns-ing-pool-clear-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    if (!book.ingestPool?.length || !globalThis.confirm('确定清空当前聚合世界书候选池吗？（不影响已写入酒馆世界书的条目）')) return;
    book.ingestPool = [];
    saveCurrentBookDebounced();
    renderIngestPoolList();
    renderIngestProgressUI();
  });
  document.getElementById('ns-ing-sync-wi-btn')?.addEventListener('click', handleSyncIngestPoolToWorldInfo);

  // 大纲规划与魔改分叉事件
  document.getElementById('ns-plan-seg-outline')?.addEventListener('click', () => {
    switchPlannerSubView('outline');
    renderPlannerDrawer();
  });
  document.getElementById('ns-plan-seg-fork')?.addEventListener('click', () => {
    switchPlannerSubView('fork');
    renderPlannerDrawer();
  });
  document.getElementById('ns-plan-synopsis-input')?.addEventListener('input', (e) => {
    getCurrentBook().globalSynopsis = e.target.value;
    const sideSyn = document.getElementById('ns-global-synopsis');
    if (sideSyn) sideSyn.value = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-plan-gen-synopsis-btn')?.addEventListener('click', handleGenerateBookSynopsis);
  document.getElementById('ns-plan-archive-vols-btn')?.addEventListener('click', handleArchiveAllVolumes);
  document.getElementById('ns-plan-gen-next-btn')?.addEventListener('click', () => handleGenerateNextArcPlan());
  document.getElementById('ns-plan-apply-next-btn')?.addEventListener('click', handleApplyPlannedChapters);
  document.getElementById('ns-fork-chapter-select')?.addEventListener('change', syncDefaultForkTitle);
  document.getElementById('ns-fork-create-btn')?.addEventListener('click', () => handleCreateWhatIfFork(false));
  document.getElementById('ns-fork-create-plan-btn')?.addEventListener('click', () => handleCreateWhatIfFork(true));

  // 世界书抽屉一键跳转全书拆书
  document.getElementById('ns-wi-open-ingest-btn')?.addEventListener('click', () => openStudioDrawer('ingest'));

  // 书架与导入导出
  document.getElementById('ns-shelf-seg-books')?.addEventListener('click', async () => {
    switchShelfSubView('books');
    await renderShelfAndSnapshots();
  });
  document.getElementById('ns-shelf-seg-import')?.addEventListener('click', () => switchShelfSubView('import'));
  document.getElementById('ns-shelf-seg-export')?.addEventListener('click', () => switchShelfSubView('export'));
  document.getElementById('ns-shelf-new-book-btn')?.addEventListener('click', createNewBookFlow);
  document.getElementById('ns-shelf-dup-book-btn')?.addEventListener('click', async () => {
    const cur = getCurrentBook();
    const copy = normalizeBookStructure({
      ...JSON.parse(JSON.stringify(cur)),
      bookId: uid('book'),
      bookTitle: `${cur.bookTitle} (副本)`,
      createdAt: Date.now(),
    });
    await dbSaveBook(copy);
    await dbCreateSnapshot(copy, '复制副本快照', getSettings().maxSnapshotsPerBook);
    await renderShelfAndSnapshots();
    await refreshQuickBookSelect();
    notify('success', `已创建副本《${copy.bookTitle}》`);
  });
  document.getElementById('ns-shelf-bind-chat-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    if (!ctx?.chatMetadata) return notify('warning', '请先在酒馆中选择一个角色或聊天');
    const cur = getCurrentBook();
    ctx.chatMetadata.novel_studio_book_id = cur.bookId;
    ctx.saveMetadata?.();
    notify('success', `已将《${cur.bookTitle}》关联至当前聊天存档`);
  });
  document.getElementById('ns-shelf-manual-snap-btn')?.addEventListener('click', async () => {
    await createSafetySnapshotNow('手动备份快照');
    await renderShelfAndSnapshots();
    notify('success', '已保存本地去重快照');
  });
  document.getElementById('ns-pull-chat-btn')?.addEventListener('click', () => importChaptersFromChatFloors());
  document.getElementById('ns-push-chat-btn')?.addEventListener('click', () => pushActiveChapterToChat());

  // 本地导入文件（防酒馆隐藏 + 拖拽支持 + 校验）
  const loadNovelImportFile = async (file) => {
    const check = validateImportableFile(file, 'novel');
    if (!check.ok) return notify('warning', check.reason);
    try {
      const decoded = await decodeFileSmart(file);
      runtimeState.importBufferText = decoded;
      runtimeState.importFileName = file.name || '';
      const rawArea = document.getElementById('ns-import-raw-textarea');
      if (rawArea) rawArea.value = decoded;
      const nameEl = document.getElementById('ns-import-file-name');
      if (nameEl) {
        nameEl.textContent = `已载入：${file.name || '本地文件'}（${formatWordCount(countWords(decoded))}）`;
        nameEl.style.color = 'var(--ns-text-main)';
      }
      refreshImportPreview();
      notify('success', `已读取「${file.name || '本地文件'}」`);
    } catch (err) {
      notify('error', `读取文件失败：${err.message}`);
    }
  };
  const importInput = document.getElementById('ns-import-file-input');
  const dropzone = document.getElementById('ns-import-dropzone');
  document.getElementById('ns-import-pick-file-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    importInput?.click();
  });
  dropzone?.addEventListener('click', (e) => {
    if (e.target !== importInput) importInput?.click();
  });
  dropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      importInput?.click();
    }
  });
  dropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('ns-drag-over');
  });
  dropzone?.addEventListener('dragleave', () => dropzone.classList.remove('ns-drag-over'));
  dropzone?.addEventListener('drop', async (e) => {
    e.preventDefault();
    dropzone.classList.remove('ns-drag-over');
    if (e.dataTransfer?.files?.[0]) await loadNovelImportFile(e.dataTransfer.files[0]);
  });
  importInput?.addEventListener('change', async (e) => {
    try {
      if (e.target.files?.[0]) await loadNovelImportFile(e.target.files[0]);
    } finally {
      e.target.value = '';
    }
  });

  let importPreviewTimer = null;
  const scheduleImportPreview = () => {
    clearTimeout(importPreviewTimer);
    importPreviewTimer = setTimeout(refreshImportPreview, 220);
  };
  document.getElementById('ns-import-raw-textarea')?.addEventListener('input', (e) => {
    runtimeState.importBufferText = e.target.value;
    if (!e.target.value.trim()) clearImportBuffer();
    scheduleImportPreview();
  });
  document.getElementById('ns-import-strategy')?.addEventListener('change', refreshImportPreview);
  document.getElementById('ns-import-param-input')?.addEventListener('input', scheduleImportPreview);
  document.getElementById('ns-import-append-btn')?.addEventListener('click', () => applyImportResult(false));
  document.getElementById('ns-import-newbook-btn')?.addEventListener('click', () => applyImportResult(true));

  ['ns-export-format', 'ns-export-scope', 'ns-export-indent', 'ns-export-outlines', 'ns-export-summaries'].forEach((id) =>
    document.getElementById(id)?.addEventListener('change', refreshExportPreview)
  );
  document.getElementById('ns-export-copy-btn')?.addEventListener('click', async () => {
    const { output } = refreshExportPreview();
    const ok = await copyTextToClipboard(output);
    notify(ok ? 'success' : 'warning', ok ? '已复制导出全文' : '复制受限，请直接点击下载文件');
  });
  document.getElementById('ns-export-download-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const { output, format, scope } = refreshExportPreview();
    const safeName = (book.bookTitle || '小说导出').replace(/[\\/:*?"<>|]/g, '_');
    const suffix = scope === 'current' ? `_${getActiveChapter(book).title.replace(/[\\/:*?"<>|]/g, '_')}` : '';
    const mimeMap = { txt: 'text/plain;charset=utf-8', md: 'text/markdown;charset=utf-8', json: 'application/json;charset=utf-8' };
    triggerBrowserDownload(`${safeName}${suffix}.${format}`, output, mimeMap[format]);
  });

  // 世界书同步
  document.getElementById('ns-wi-target-select')?.addEventListener('change', async (e) => {
    const book = getCurrentBook();
    book.linkedWorldBook = e.target.value;
    saveCurrentBookDebounced();
    await refreshWITargetBookSelector();
  });
  document.getElementById('ns-wi-create-book-btn')?.addEventListener('click', async () => {
    if (runtimeState.isGenerating || runtimeState.ingest.running) return;
    const inp = document.getElementById('ns-wi-new-book-input');
    const book = getCurrentBook();
    const safeName = ((inp?.value || '').trim() || `${book.bookTitle || '小说'}设定集`).replace(/[\\/:*?"<>|]/g, '_');
    try {
      await saveWorldBookData(safeName, { entries: {} });
      book.linkedWorldBook = safeName;
      saveCurrentBookDebounced();
      if (inp) inp.value = '';
      await refreshWITargetBookSelector();
      notify('success', `已创建并绑定世界书「${safeName}」`);
    } catch (err) {
      notify('error', `新建世界书失败：${err.message}`);
    }
  });
  document.getElementById('ns-wi-add-manual-btn')?.addEventListener('click', () => {
    runtimeState.wiCandidates.unshift({ checked: true, category: '角色', name: '', keysText: '', constant: false, content: '', matchedUid: null, matchedComment: '', mergeMode: 'append' });
    renderWICandidatesList();
  });
  document.getElementById('ns-wi-run-extract-btn')?.addEventListener('click', handleRunWIExtraction);
  document.getElementById('ns-wi-sync-confirm-btn')?.addEventListener('click', handleSyncCandidatesToWorldInfo);

  // 术语一致性与词表
  document.getElementById('ns-cons-seg-scan')?.addEventListener('click', () => switchConsistencySubMode('scan'));
  document.getElementById('ns-cons-seg-glossary')?.addEventListener('click', () => {
    switchConsistencySubMode('glossary');
    renderGlossaryListSection();
  });
  document.getElementById('ns-cons-local-scan-btn')?.addEventListener('click', () => handleRunLocalConsistencyScan(false));
  document.getElementById('ns-cons-ai-audit-btn')?.addEventListener('click', handleRunAIConsistencyAudit);
  document.getElementById('ns-cons-quick-preview-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const vars = parseTermListInput(document.getElementById('ns-cons-quick-variants')?.value || '');
    const can = (document.getElementById('ns-cons-quick-canonical')?.value || '').trim();
    const cat = document.getElementById('ns-cons-quick-cat')?.value || 'character';
    if (!vars.length || !can) return notify('warning', '请同时填写错名和目标标准名');
    const hit = evaluateRuleHitsAcrossBook(
      book,
      { findingId: 'fnd_custom_quick', category: cat, issueType: 'custom_replace', issueLabel: '定向统一', canonical: can, variants: vars, autoReplaceSafe: true, syncToGlossary: true },
      getConsistencyScanOptions(book)
    );
    if (!hit || !hit.totalHits) return notify('info', '所选范围内未发现需替换命中');
    runtimeState.consistencyFindings = [hit, ...runtimeState.consistencyFindings.filter((f) => f.findingId !== 'fnd_custom_quick')];
    runtimeState.expandedFindingIds.add(hit.findingId);
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-select-safe-btn')?.addEventListener('click', () => {
    runtimeState.consistencyFindings.forEach((f) => (f.checked = Boolean(f.autoReplaceSafe) && f.totalHits > 0));
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-select-all-btn')?.addEventListener('click', () => {
    runtimeState.consistencyFindings.forEach((f) => (f.checked = f.totalHits > 0));
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-clear-sel-btn')?.addEventListener('click', () => {
    runtimeState.consistencyFindings.forEach((f) => (f.checked = false));
    renderConsistencyFindingsList();
  });
  document.getElementById('ns-cons-apply-batch-btn')?.addEventListener('click', handleApplyBatchConsistencyReplace);
  document.getElementById('ns-glossary-inject-cb')?.addEventListener('change', (e) => {
    getSettings().injectGlossary = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-glossary-autofix-cb')?.addEventListener('change', (e) => {
    getSettings().autoEnforceGlossaryOnProse = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-glossary-add-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    book.glossary = Array.isArray(book.glossary) ? book.glossary : [];
    book.glossary.unshift(normalizeGlossaryEntry({ category: 'character', canonical: '', enabled: true }, uid));
    saveCurrentBookDebounced();
    renderGlossaryListSection();
  });
  document.getElementById('ns-glossary-seed-wi-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const entries = await loadBoundWorldEntriesForConsistency(book);
    if (!entries.length) return notify('warning', '当前小说尚未绑定非空世界书');
    const { addedCount } = seedGlossaryFromWorldInfoEntries(book, entries, uid);
    saveCurrentBookDebounced();
    renderGlossaryListSection();
    notify('success', addedCount > 0 ? `已导入 ${addedCount} 条标准词条` : '世界书词条均已存在');
  });
  document.getElementById('ns-glossary-filter-cat')?.addEventListener('change', renderGlossaryListSection);
  document.getElementById('ns-glossary-search-input')?.addEventListener('input', renderGlossaryListSection);
  document.getElementById('ns-glossary-export-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const list = normalizeBookGlossary(book.glossary, uid).filter((g) => g.canonical);
    if (!list.length) return notify('warning', '当前标准词表为空');
    triggerBrowserDownload(`${(book.bookTitle || '小说').replace(/[\\/:*?"<>|]/g, '_')}_词表.json`, JSON.stringify({ bookTitle: book.bookTitle, glossary: list }, null, 2), 'application/json;charset=utf-8');
  });
  document.getElementById('ns-glossary-import-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    try {
      if (!file) return;
      const check = validateImportableFile(file, 'json');
      if (!check.ok) return notify('warning', check.reason);
      const parsed = JSON.parse(await decodeFileSmart(file));
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.glossary) ? parsed.glossary : null;
      if (!arr) return notify('error', '未在 JSON 中找到有效词表数组');
      const book = getCurrentBook();
      book.glossary = normalizeBookGlossary([...(book.glossary || []), ...arr], uid);
      saveCurrentBookDebounced();
      renderGlossaryListSection();
      notify('success', `已合并导入标准词表（当前共 ${book.glossary.length} 条）`);
    } catch (err) {
      notify('error', `导入词表失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  // 设置抽屉：预设、路由与写作偏好
  document.getElementById('ns-set-seg-preset')?.addEventListener('click', () => switchSettingsSubView('preset'));
  document.getElementById('ns-set-seg-router')?.addEventListener('click', () => {
    switchSettingsSubView('router');
    renderRouterFields();
  });
  document.getElementById('ns-set-seg-writing')?.addEventListener('click', () => {
    switchSettingsSubView('writing');
    populateWritingSettingsFields();
  });
  document.getElementById('ns-preset-seg-prompts')?.addEventListener('click', () => switchPresetSubMode('prompts'));
  document.getElementById('ns-preset-seg-regex')?.addEventListener('click', () => switchPresetSubMode('regex'));

  document.getElementById('ns-preset-enabled-cb')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.presetBridge.enabled = e.target.checked;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-prefill-cb')?.addEventListener('change', (e) => {
    getSettings().presetBridge.useAssistantPrefill = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-preset-emit-hook-cb')?.addEventListener('change', (e) => {
    getSettings().presetBridge.emitPromptReadyEvent = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-preset-quick-strict-cb')?.addEventListener('change', (e) => {
    const ctx = getSTContext();
    const s = getSettings();
    const cfg = normalizePresetBridgeConfig(s.presetBridge);
    const resolved = resolveEffectivePresetSource(ctx, cfg, s, 'continue');
    const pData = loadTavernPresetData(ctx, resolved.effectiveKey, cfg, s, 'continue');
    const { entries } = parsePresetPromptEntries(pData);
    const strictIds = entries.filter((x) => x.bundleKey === '严').map((x) => x.identifier);
    if (!strictIds.length) return;
    const set = new Set(resolveEffectiveEntryIds(entries, cfg).entryIds);
    for (const id of strictIds) {
      if (e.target.checked) set.add(id);
      else set.delete(id);
    }
    s.presetBridge.selectedEntryIds = Array.from(set);
    s.presetBridge.userCustomizedSelection = true;
    s.presetBridge.manualEmptySelection = s.presetBridge.selectedEntryIds.length === 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('info', e.target.checked ? `已联动开启「严格破限〖严〗」全部 ${strictIds.length} 条` : '已联动关闭「严格破限〖严〗」');
  });
  document.getElementById('ns-preset-quick-cachebust-cb')?.addEventListener('change', (e) => {
    const ctx = getSTContext();
    const s = getSettings();
    const cfg = normalizePresetBridgeConfig(s.presetBridge);
    const resolved = resolveEffectivePresetSource(ctx, cfg, s, 'continue');
    const pData = loadTavernPresetData(ctx, resolved.effectiveKey, cfg, s, 'continue');
    const { entries } = parsePresetPromptEntries(pData);
    const target = entries.find(
      (x) => x.identifier === 'hhv2-d1b205071fe5' || /缓存破坏/.test(String(x.name || ''))
    );
    if (!target) return;
    const set = new Set(resolveEffectiveEntryIds(entries, cfg).entryIds);
    if (e.target.checked) set.add(target.identifier);
    else set.delete(target.identifier);
    s.presetBridge.selectedEntryIds = Array.from(set);
    s.presetBridge.userCustomizedSelection = true;
    s.presetBridge.manualEmptySelection = s.presetBridge.selectedEntryIds.length === 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-auto-tail-cb')?.addEventListener('change', (e) => {
    getSettings().presetBridge.autoMatchTailByModel = e.target.checked;
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-preset-auto-escalate-cb')?.addEventListener('change', (e) => {
    getSettings().presetBridge.autoEscalateStrictOnRefusal = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-preset-postproc-select')?.addEventListener('change', (e) => {
    getSettings().presetBridge.postProcessingOverride = String(e.target.value || '').trim();
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-preset-search-input')?.addEventListener('input', () => {
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-preset-only-jb-cb')?.addEventListener('change', () => {
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-preset-only-enabled-cb')?.addEventListener('change', () => {
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-regex-enabled-cb')?.addEventListener('change', (e) => {
    const ctx = getSTContext();
    const settings = getSettings();
    settings.presetBridge.regexEnabled = e.target.checked;
    if (e.target.checked && !settings.presetBridge.selectedRegexIds.length) {
      const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
      settings.presetBridge.selectedRegexIds = recommendProseRegexIds(parsePresetRegexScripts(pData, ctx, settings.presetBridge));
    }
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-refresh-btn')?.addEventListener('click', () => {
    renderPresetBridgePane(false);
    notify('info', '已刷新酒馆预设列表');
  });
  document.getElementById('ns-preset-source-select')?.addEventListener('change', (e) => {
    const s = getSettings();
    s.presetBridge.sourcePresetName = e.target.value;
    s.presetBridge.customPrefillOverride = null;
    s.presetBridge.userCustomizedSelection = false;
    s.presetBridge.manualEmptySelection = false;
    s.presetBridge.selectedEntryIds = [];
    saveSettings();
    renderPresetBridgePane(true);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-sysmode-select')?.addEventListener('change', (e) => {
    getSettings().presetBridge.systemPromptMode = e.target.value === 'append' ? 'append' : 'replace_base';
    saveSettings();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    try {
      if (!file) return;
      const check = validateImportableFile(file, 'json');
      if (!check.ok) return notify('warning', check.reason);
      const parsed = JSON.parse(await decodeFileSmart(file));
      const baseName = file.name.replace(/\.json$/i, '');
      const settings = getSettings();

      const standaloneRx = extractStandaloneRegexArrayFromJson(parsed);
      if (standaloneRx) {
        await saveUploadedRegexAsset(settings.presetBridge, baseName, standaloneRx);
        const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
        settings.presetBridge.selectedRegexIds = recommendProseRegexIds(parsePresetRegexScripts(pData, getSTContext(), settings.presetBridge));
        settings.presetBridge.regexEnabled = true;
        saveSettings();
        switchPresetSubMode('regex');
        renderPresetBridgePane(false);
        updateTopNavStatusIndicators();
        notify('success', `已外置导入正则包「${baseName}」（${standaloneRx.length} 条）`);
        return;
      }
      if (parsed && Array.isArray(parsed.prompts)) {
        await saveUploadedPresetAsset(settings.presetBridge, baseName, parsed);
        settings.presetBridge.sourcePresetName = PRESET_SOURCE_UPLOADED;
        settings.presetBridge.customPrefillOverride = null;
        settings.presetBridge.userCustomizedSelection = false;
        settings.presetBridge.manualEmptySelection = false;
        settings.presetBridge.selectedEntryIds = recommendWritingEntryIds(parsePresetPromptEntries(parsed).entries);
        settings.presetBridge.enabled = settings.presetBridge.selectedEntryIds.length > 0;
        const recRx = recommendProseRegexIds(parsePresetRegexScripts(parsed, getSTContext(), settings.presetBridge));
        if (recRx.length) {
          settings.presetBridge.selectedRegexIds = recRx;
          settings.presetBridge.regexEnabled = true;
        }
        saveSettings();
        renderPresetBridgePane(false);
        updateTopNavStatusIndicators();
        notify('success', `已外置导入预设「${baseName}」`);
        return;
      }
      notify('error', '未在 JSON 中找到有效的酒馆预设或正则脚本字段');
    } catch (err) {
      notify('error', `解析 JSON 失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
  document.getElementById('ns-preset-smart-select-btn')?.addEventListener('click', () => {
    const s = getSettings();
    const pData = loadTavernPresetData(getSTContext(), s.presetBridge.sourcePresetName, s.presetBridge, s, 'continue');
    s.presetBridge.manualEmptySelection = false;
    s.presetBridge.userCustomizedSelection = false;
    s.presetBridge.selectedEntryIds = recommendWritingEntryIds(parsePresetPromptEntries(pData).entries);
    s.presetBridge.enabled = s.presetBridge.selectedEntryIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-sync-orig-btn')?.addEventListener('click', () => {
    const s = getSettings();
    const pData = loadTavernPresetData(getSTContext(), s.presetBridge.sourcePresetName, s.presetBridge, s, 'continue');
    s.presetBridge.manualEmptySelection = false;
    s.presetBridge.userCustomizedSelection = false;
    s.presetBridge.selectedEntryIds = parsePresetPromptEntries(pData).entries.filter((e) => e.presetEnabled).map((e) => e.identifier);
    s.presetBridge.enabled = s.presetBridge.selectedEntryIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-select-all-btn')?.addEventListener('click', () => {
    const s = getSettings();
    const pData = loadTavernPresetData(getSTContext(), s.presetBridge.sourcePresetName, s.presetBridge, s, 'continue');
    s.presetBridge.manualEmptySelection = false;
    s.presetBridge.userCustomizedSelection = true;
    s.presetBridge.selectedEntryIds = parsePresetPromptEntries(pData).entries.map((e) => e.identifier);
    s.presetBridge.enabled = true;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-clear-sel-btn')?.addEventListener('click', () => {
    const s = getSettings();
    s.presetBridge.selectedEntryIds = [];
    s.presetBridge.userCustomizedSelection = true;
    s.presetBridge.manualEmptySelection = true;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-prefill-input')?.addEventListener('input', (e) => {
    getSettings().presetBridge.customPrefillOverride = e.target.value;
    saveSettings();
  });
  document.getElementById('ns-preset-prefill-reset-btn')?.addEventListener('click', () => {
    getSettings().presetBridge.customPrefillOverride = null;
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-regex-smart-select-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    const s = getSettings();
    const pData = loadTavernPresetData(ctx, s.presetBridge.sourcePresetName, s.presetBridge, s, 'continue');
    s.presetBridge.selectedRegexIds = recommendProseRegexIds(parsePresetRegexScripts(pData, ctx, s.presetBridge));
    s.presetBridge.regexEnabled = s.presetBridge.selectedRegexIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-regex-sync-orig-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    const s = getSettings();
    const pData = loadTavernPresetData(ctx, s.presetBridge.sourcePresetName, s.presetBridge, s, 'continue');
    s.presetBridge.selectedRegexIds = parsePresetRegexScripts(pData, ctx, s.presetBridge).filter((x) => x.valid && x.presetEnabled).map((x) => x.id);
    s.presetBridge.regexEnabled = s.presetBridge.selectedRegexIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-regex-include-global-cb')?.addEventListener('change', (e) => {
    getSettings().presetBridge.includeGlobalTavernRegex = e.target.checked;
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-regex-clear-pack-btn')?.addEventListener('click', async () => {
    await clearUploadedRegexAsset(getSettings().presetBridge);
    saveSettings();
    renderPresetBridgePane(false);
    notify('info', '已移除导入正则包');
  });
  document.getElementById('ns-regex-clean-chapter-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    if (!ch.content?.trim()) return notify('warning', '当前章正文为空');
    const res = applyBorrowedRegexScripts({ text: ch.content, ctx: getSTContext(), settings: getSettings(), book, taskType: 'manual_prose', forceRun: true });
    if (!res.hitCount || res.text === ch.content.trim()) return notify('info', '当前章未命中可替换项');
    pushUndoSnapshot(ch);
    ch.content = res.text;
    recomputeBookWordCache(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
    notify('success', `已按正则清洗当前章（命中 ${res.hitCount} 条，可撤销）`);
  });

  // 路由设置
  document.getElementById('ns-router-refresh-btn')?.addEventListener('click', () => {
    renderRouterFields();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-router-prose-select')?.addEventListener('change', (e) => {
    getSettings().proseProfileId = e.target.value;
    saveSettings();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-router-util-select')?.addEventListener('change', (e) => {
    getSettings().utilityProfileId = e.target.value;
    saveSettings();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-router-prose-tokens')?.addEventListener('change', (e) => {
    getSettings().proseMaxTokens = Math.max(512, Number(e.target.value) || 4096);
    saveSettings();
  });
  document.getElementById('ns-router-util-tokens')?.addEventListener('change', (e) => {
    getSettings().utilityMaxTokens = Math.max(512, Number(e.target.value) || 2048);
    saveSettings();
  });
  document.getElementById('ns-router-include-preset-cb')?.addEventListener('change', (e) => {
    getSettings().cmIncludePreset = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-router-strict-cb')?.addEventListener('change', (e) => {
    getSettings().strictProfileRouting = e.target.checked;
    saveSettings();
  });
  const pingRoute = async (label, selId) => {
    if (runtimeState.isGenerating) return;
    const pid = document.getElementById(selId)?.value || '';
    setGeneratingUI(true, `正在测试${label}...`);
    try {
      const r = await testProfileConnectivity(getSTContext(), getSettings(), pid);
      notify('success', `${label}正常 (${r.elapsedMs}ms)`);
    } catch (err) {
      notify('error', `${label}失败：${err.message}`);
    } finally {
      setGeneratingUI(false, '');
    }
  };
  document.getElementById('ns-router-test-prose-btn')?.addEventListener('click', () => pingRoute('正文主通道', 'ns-router-prose-select'));
  document.getElementById('ns-router-test-util-btn')?.addEventListener('click', () => pingRoute('后台副通道', 'ns-router-util-select'));

  // 写作偏好与笔触标本
  const bindPrefCb = (id, key) => {
    document.getElementById(id)?.addEventListener('change', (e) => {
      getSettings()[key] = e.target.checked;
      saveSettings();
      updateTopNavStatusIndicators();
    });
  };
  bindPrefCb('ns-pref-asst-cont-cb', 'assistantContinuationMode');
  bindPrefCb('ns-pref-streaming-cb', 'enableStreaming');
  bindPrefCb('ns-pref-char-cb', 'includeCharCard');
  bindPrefCb('ns-pref-wi-cb', 'includeWorldInfo');
  bindPrefCb('ns-pref-mem-cb', 'injectMemorySummaries');
  bindPrefCb('ns-pref-threads-cb', 'injectPlotThreads');
  document.getElementById('ns-context-chars-select')?.addEventListener('change', (e) => {
    getSettings().maxContextChars = Number(e.target.value) || 6000;
    saveSettings();
  });
  document.getElementById('ns-wi-budget-select')?.addEventListener('change', (e) => {
    getSettings().maxWorldInfoChars = Math.max(1200, Number(e.target.value) || 6000);
    saveSettings();
  });
  document.getElementById('ns-cloud-sync-push-cur-btn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    const book = getCurrentBook();
    if (!book) return;
    btn.disabled = true;
    const oldText = btn.textContent;
    btn.textContent = '推送中...';
    try {
      const meta = await uploadBookToTavernServer(book);
      notify('success', `《${meta.bookTitle}》已同步至酒馆服务端（${meta.chapterCount} 章 / ${formatWordCount(meta.totalWords)}）`);
      await renderShelfAndSnapshots();
    } catch (err) {
      notify('error', `推送云端失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  });

  document.getElementById('ns-voice-enabled-cb')?.addEventListener('change', (e) => {
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.enabled = e.target.checked;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-voice-analysis-textarea')?.addEventListener('input', (e) => {
    syncBookUnifiedStyle(getCurrentBook(), e.target.value);
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-voice-excerpt-textarea')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.representativeExcerpt = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-voice-sample-cur-btn')?.addEventListener('click', () => {
    const ch = getActiveChapter();
    if (getChapterWordsFast(ch) < 80) return notify('warning', '当前章字数不足 80 字');
    const sample = ch.content.trim().slice(0, 3600);
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.sourceSample = sample;
    book.voiceProfile.representativeExcerpt = sample.slice(0, 320);
    populateWritingSettingsFields();
    saveCurrentBookDebounced();
    notify('info', '已从当前章截取 320 字作为原句节奏标本（可点击「AI 提炼标本」进一步精选）');
  });
  document.getElementById('ns-voice-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    try {
      if (!file) return;
      const check = validateImportableFile(file, 'novel');
      if (!check.ok) return notify('warning', check.reason);
      const sample = (await decodeFileSmart(file)).trim().slice(0, 5000);
      const book = getCurrentBook();
      if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
      book.voiceProfile.sourceSample = sample;
      book.voiceProfile.representativeExcerpt = sample.slice(0, 320);
      populateWritingSettingsFields();
      saveCurrentBookDebounced();
      notify('success', '已载入样章，可直接点击「AI 提炼标本」');
    } catch (err) {
      notify('error', `读取样章失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
  document.getElementById('ns-voice-run-extract-btn')?.addEventListener('click', async () => {
    if (runtimeState.isGenerating) return;
    const book = getCurrentBook();
    const sample = book.voiceProfile?.sourceSample?.trim() || getActiveChapter(book).content?.trim()?.slice(0, 4000) || '';
    if (countWords(sample) < 120) return notify('warning', '请先撰写章节内容、点「采样当前章」或上传样章（至少 120 字）');
    setGeneratingUI(true, '正在从样章提炼文风笔触与原句节奏标本...');
    try {
      const res = parseVoiceExtractionResult(await callTavernLLM(buildVoiceExtractionRequest(sample, book.bookTitle), 'voice'), sample);
      book.voiceProfile = { enabled: true, summaryTag: res.summaryTag, sourceSample: sample, styleAnalysis: res.styleAnalysis, representativeExcerpt: res.representativeExcerpt, updatedAt: Date.now() };
      syncBookUnifiedStyle(book, res.styleAnalysis);
      populateWritingSettingsFields();
      saveCurrentBookDebounced();
      notify('success', `笔触标本提炼完成${res.summaryTag ? `：「${res.summaryTag}」` : ''}`);
    } catch (err) {
      notify('error', `提炼失败：${err.message}`);
    } finally {
      setGeneratingUI(false, '');
    }
  });

  // 折叠式调试透视镜
  document.getElementById('ns-debug-inspector-details')?.addEventListener('toggle', (e) => {
    if (e.target.open) renderDebugInspector();
  });
  document.getElementById('ns-insp-refresh-btn')?.addEventListener('click', () => renderDebugInspector());
  document.getElementById('ns-insp-copy-all-btn')?.addEventListener('click', async () => {
    const rep = runtimeState.lastInspectorReport || (await computeCurrentInspectorReport());
    const dump = (rep.messages || []).map((m, i) => `=== #${i + 1} [${String(m.role || 'user').toUpperCase()}] ===\n${m.content || ''}`).join('\n\n');
    const ok = await copyTextToClipboard(dump);
    notify(ok ? 'success' : 'warning', ok ? '已复制完整消息栈' : '复制受限，请手动在下方选中复制');
  });
}
