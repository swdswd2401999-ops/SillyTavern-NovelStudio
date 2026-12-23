/**
 * SillyTavern - Novel Studio (v2.1.0)
 * 一体化「工程与设定中心」弹窗（书架快照、记忆金字塔、伏笔账本、统一文风、世界书同步+词表联动、导入导出、预设正则、透视镜、模型路由）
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
  buildThreadsAuditRequest,
  mergeThreadsAuditIntoBook,
  applyParsedThreadsAuditIntoBook,
  buildChapterSettleRequest,
  parseChapterSettleResult,
} from './extractors.js';

import {
  PRESET_SOURCE_AUTO,
  PRESET_SOURCE_UPLOADED,
  normalizePresetBridgeConfig,
  resolveEffectivePresetSource,
  resolveEffectiveEntryIds,
  listTavernPresets,
  loadTavernPresetData,
  parsePresetPromptEntries,
  recommendWritingEntryIds,
  extractStandaloneRegexArrayFromJson,
  parsePresetRegexScripts,
  recommendProseRegexIds,
  applyBorrowedRegexScripts,
  describePresetBridgeStatus,
  getEffectiveUploadedRegexScripts,
  saveUploadedPresetAsset,
  saveUploadedRegexAsset,
  clearUploadedRegexAsset,
} from './preset-bridge.js';

import { seedGlossaryFromWorldInfoEntries } from './consistency.js';

import {
  TASK_META,
  isConnectionManagerAvailable,
  listConnectionProfiles,
  describeTaskRoute,
  testProfileConnectivity,
} from './llm-router.js';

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
  splitNovelIntoChapters,
  formatNovelExport,
} from './state.js';

import {
  estimateTokens,
  normalizeWIOverrides,
} from './context-engine.js';

import {
  collectTwoTierMemory,
  buildChapterSummaryRequest,
  buildWIExtractionRequest,
  callTavernLLM,
  computeCurrentInspectorReport,
} from './prompt-builder.js';

import {
  registerConsistencyUIHooks,
  switchConsistencySubMode,
  syncGlossaryTogglesUI,
  renderConsistencyPane,
  updateConsistencySegCounts,
  bindConsistencyModalEvents,
} from './consistency-ui.js';

const workspaceActions = {
  switchBookFromShelf: null,
  renderStudioAll: null,
  renderChapterList: null,
  patchActiveChapterListMeta: null,
  updateTopNavStatusIndicators: null,
  scheduleTopNavRefresh: null,
  updateCommandDockModeUI: null,
  setGeneratingUI: null,
  refreshQuickBookSelect: null,
  switchActiveChapter: null,
  handleGenerateVolumeSummary: null,
  handleGenerateChapterSummary: null,
  handleBatchGenerateSummaries: null,
  renderInlineThreadsBar: null,
};

export function registerWorkspaceActions(actions = {}) {
  Object.assign(workspaceActions, actions);
  registerConsistencyUIHooks({
    closeCenterModal,
    renderStudioAll: (...a) => workspaceActions.renderStudioAll?.(...a),
    setGeneratingUI: (...a) => workspaceActions.setGeneratingUI?.(...a),
    switchActiveChapter: (...a) => workspaceActions.switchActiveChapter?.(...a),
    updateTopNavStatusIndicators: (...a) => workspaceActions.updateTopNavStatusIndicators?.(...a),
    updateCommandDockModeUI: (...a) => workspaceActions.updateCommandDockModeUI?.(...a),
  });
}

const switchBookFromShelf = (...a) => workspaceActions.switchBookFromShelf?.(...a);
const renderStudioAll = (...a) => workspaceActions.renderStudioAll?.(...a);
const renderChapterList = (...a) => workspaceActions.renderChapterList?.(...a);
const patchActiveChapterListMeta = (...a) => workspaceActions.patchActiveChapterListMeta?.(...a);
const updateTopNavStatusIndicators = (...a) => workspaceActions.updateTopNavStatusIndicators?.(...a);
const scheduleTopNavRefresh = (...a) => workspaceActions.scheduleTopNavRefresh?.(...a);
const updateCommandDockModeUI = (...a) => workspaceActions.updateCommandDockModeUI?.(...a);
const setGeneratingUI = (...a) => workspaceActions.setGeneratingUI?.(...a);
const refreshQuickBookSelect = (...a) => workspaceActions.refreshQuickBookSelect?.(...a);
const switchActiveChapter = (...a) => workspaceActions.switchActiveChapter?.(...a);
const handleGenerateVolumeSummary = (...a) => workspaceActions.handleGenerateVolumeSummary?.(...a);
const handleGenerateChapterSummary = (...a) => workspaceActions.handleGenerateChapterSummary?.(...a);
const handleBatchGenerateSummaries = (...a) => workspaceActions.handleBatchGenerateSummaries?.(...a);
const renderInlineThreadsBar = (...a) => workspaceActions.renderInlineThreadsBar?.(...a);

export function buildCenterModalElement() {
  const centerModal = document.createElement('div');
  centerModal.id = 'ns-center-modal';
  centerModal.className = 'ns-modal-backdrop ns-hidden';
  centerModal.innerHTML = `
    <div class="ns-center-dialog" role="dialog" aria-modal="true">
      <div class="ns-center-header">
        <span class="ns-center-title">工程与设定中心</span>
        <button id="ns-close-center-btn" class="ns-icon-btn" type="button" title="关闭 (Esc)">
          ${iconSvg('close')}
        </button>
      </div>
      <div class="ns-center-body">
        <nav class="ns-center-rail">
          <button class="ns-rail-tab ns-active" type="button" data-center-tab="shelf"><span>书架与快照</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="memory"><span>记忆金字塔</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="threads"><span>伏笔账本</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="consistency"><span>术语一致性</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="voice"><span>原作文风</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="wi"><span>世界书同步</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="io"><span>导入与导出</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="preset"><span>酒馆预设</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="inspector"><span>上下文透视</span></button>
          <button class="ns-rail-tab" type="button" data-center-tab="router"><span>模型路由</span></button>
        </nav>

        <div class="ns-center-main">
          <!-- 标签页 1：书架与快照 -->
          <section id="ns-pane-shelf" class="ns-tab-pane" data-pane="shelf">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">多小说书架与本地快照时光机</div>
                <div class="ns-pane-desc">作品独立保存于浏览器 IndexedDB，切换聊天不丢稿；每次危险操作前与定时均会自动创建快照。</div>
              </div>
              <div style="display:flex; gap:8px; flex-wrap:wrap;">
                <button id="ns-shelf-new-book-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">新建小说</button>
                <button id="ns-shelf-dup-book-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">复制当前书</button>
                <button id="ns-shelf-bind-chat-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">关联当前聊天</button>
                <button id="ns-shelf-manual-snap-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">创建快照</button>
              </div>
            </div>
            <div class="ns-shelf-grid">
              <div class="ns-shelf-col">
                <div class="ns-field-label"><span id="ns-shelf-books-count">书架列表</span></div>
                <div id="ns-shelf-books-list" style="display:flex; flex-direction:column; gap:8px;"></div>
              </div>
              <div class="ns-shelf-col">
                <div class="ns-field-label"><span id="ns-shelf-snaps-title">当前书历史快照</span></div>
                <div id="ns-shelf-snaps-list" style="display:flex; flex-direction:column; gap:6px;"></div>
              </div>
            </div>
          </section>

          <!-- 标签页 2：双层记忆金字塔 -->
          <section id="ns-pane-memory" class="ns-tab-pane ns-hidden" data-pane="memory">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">分卷宏观归档 + 章节明细双层记忆</div>
                <div class="ns-pane-desc">已开启卷归档的前序分卷以宏观总摘要常驻顶层（自动保留上一卷末尾 2 章衔接），当前卷按章注入明细摘要。</div>
              </div>
              <div style="display:flex; gap:8px;">
                <button id="ns-batch-prior-summary-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">补全前序缺漏摘要</button>
                <button id="ns-modal-batch-all-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">补全全书缺失摘要</button>
              </div>
            </div>
            <div>
              <div class="ns-field-label"><span style="font-weight:600; color:var(--ns-text-secondary);">第一层：分卷宏观归档记忆</span></div>
              <div id="ns-volume-memory-list" style="display:flex; flex-direction:column; gap:8px;"></div>
            </div>
            <div>
              <div class="ns-field-label"><span id="ns-memory-modal-stats" style="font-weight:600; color:var(--ns-text-secondary);">第二层：各章节明细摘要</span></div>
              <div id="ns-memory-timeline-list" style="display:flex; flex-direction:column; gap:8px;"></div>
            </div>
          </section>

          <!-- 标签页 3：伏笔与支线账本 -->
          <section id="ns-pane-threads" class="ns-tab-pane ns-hidden" data-pane="threads">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">未回收伏笔与活跃剧情线账本</div>
                <div class="ns-pane-desc">默认「保温防泄底」阻止模型仓促填坑；准备揭晓某条线索时切换为「本章推进填坑」。回改旧章节自动按时间线隐藏未来伏笔。</div>
              </div>
              <div style="display:flex; gap:8px;">
                <button id="ns-thread-add-manual-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">+ 手动登记</button>
                <button id="ns-thread-run-audit-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">盘点当前章伏笔</button>
              </div>
            </div>
            <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
              <div style="display:flex; align-items:center; gap:8px; font-size:12px;">
                <span style="color:var(--ns-text-muted);">筛选：</span>
                <select id="ns-threads-filter-select" class="ns-select" style="width:auto;">
                  <option value="active_all" selected>全部未完结 (活跃 + 近期推进)</option>
                  <option value="advance">本章重点推进 / 填坑</option>
                  <option value="resolved">已回收归档</option>
                  <option value="dormant">暂缓雪藏</option>
                  <option value="all">全部记录</option>
                </select>
              </div>
              <span id="ns-threads-stats-text" style="font-size:12px; color:var(--ns-text-secondary);"></span>
            </div>
            <div id="ns-threads-list" style="display:flex; flex-direction:column; gap:8px;"></div>
          </section>

          <!-- 标签页 3.5：全书人物称谓与专有名词一致性扫描及批量统一替换 (v1.9.0 新增) -->
          <section id="ns-pane-consistency" class="ns-tab-pane ns-hidden" data-pane="consistency">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">全书人物称谓与专有名词一致性校验</div>
                <div class="ns-pane-desc">扫描跨章节译名异形、同音错字与辈分称谓前后矛盾，支持按章节预览、长词保护批量统一替换及标准词表常驻锁定。</div>
              </div>
              <div class="ns-segmented">
                <button id="ns-cons-seg-scan" class="ns-seg-btn ns-active" type="button">扫描与批量替换</button>
                <button id="ns-cons-seg-glossary" class="ns-seg-btn" type="button">标准词表</button>
              </div>
            </div>

            <!-- 子视图 A：一致性扫描与批量统一替换 -->
            <div id="ns-cons-scan-subview" style="display:flex; flex-direction:column; gap:12px;">
              <div class="ns-card">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                  <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap; font-size:12.5px;">
                    <span style="color:var(--ns-text-muted);">范围：</span>
                    <select id="ns-cons-scope-select" class="ns-select" style="width:auto;">
                      <option value="all" selected>全书所有分卷与章节</option>
                      <option value="volume">当前章节所属分卷</option>
                      <option value="current">仅当前编辑章节</option>
                    </select>
                    <label class="ns-inline-check" title="替换正文的同时，一并净化章标题、细纲、记忆摘要、卷归档与伏笔账本中的错误旧称">
                      <input id="ns-cons-include-meta-cb" type="checkbox" checked />
                      <span>同步统一细纲、记忆摘要与伏笔</span>
                    </label>
                    <label class="ns-inline-check" title="无需调模型，本地自动聚类音译间隔号异形与一字之差的疑似错字">
                      <input id="ns-cons-include-heuristics-cb" type="checkbox" checked />
                      <span>自动聚类疑似异译与错字</span>
                    </label>
                  </div>
                  <div style="display:flex; gap:6px; flex-wrap:wrap;">
                    <button id="ns-cons-local-scan-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">本地快速扫描</button>
                    <button id="ns-cons-ai-audit-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button" title="调用后台副通道模型跨章节排查同人异译、人物辈分与设定称谓矛盾">AI 深度巡检全书</button>
                  </div>
                </div>

                <div style="border-top:1px solid var(--ns-border); padding-top:9px;">
                  <div class="ns-cons-quick-grid">
                    <div>
                      <div class="ns-field-label"><span>定向统一类别</span></div>
                      <select id="ns-cons-quick-cat" class="ns-select">
                        <option value="character" selected>人物与称谓</option>
                        <option value="location">地点与疆域</option>
                        <option value="faction">宗门与势力</option>
                        <option value="item">器物与功法</option>
                        <option value="term">译名与概念</option>
                      </select>
                    </div>
                    <div>
                      <div class="ns-field-label"><span>查找旧译名 / 误写变体（多个用顿号或逗号分隔）</span></div>
                      <input id="ns-cons-quick-variants" class="ns-input" type="text" placeholder="如：艾丽娅、阿莉亚 或 沈轻舟" />
                    </div>
                    <div>
                      <div class="ns-field-label"><span>统一替换为标准名</span></div>
                      <input id="ns-cons-quick-canonical" class="ns-input" type="text" placeholder="如：艾莉娅 或 沈青舟" />
                    </div>
                    <button id="ns-cons-quick-preview-btn" class="ns-btn ns-btn-subtle" type="button">定位预览</button>
                  </div>
                </div>
              </div>

              <div class="ns-preset-toolbar">
                <span id="ns-cons-scan-status" style="font-size:12px; color:var(--ns-text-secondary);">点击「本地快速扫描」或「AI 深度巡检全书」检测全书专有名词与称谓一致性。</span>
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button id="ns-cons-select-safe-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">仅选安全项</button>
                  <button id="ns-cons-select-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">全选</button>
                  <button id="ns-cons-clear-sel-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">清空勾选</button>
                  <button id="ns-cons-apply-batch-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button" disabled>一键统一替换已选</button>
                </div>
              </div>

              <div id="ns-cons-findings-list" style="display:flex; flex-direction:column; gap:9px;"></div>
            </div>

            <!-- 子视图 B：全书专有名词与人物称谓标准词表 -->
            <div id="ns-cons-glossary-subview" class="ns-hidden" style="display:flex; flex-direction:column; gap:12px;">
              <div class="ns-card">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:12.5px;">
                  <div style="display:flex; align-items:center; gap:16px; flex-wrap:wrap;">
                    <label class="ns-inline-check" style="color:var(--ns-text-main); font-weight:500;">
                      <input id="ns-glossary-inject-cb" type="checkbox" checked />
                      <span>续写与改写时自动注入相关专有名词与称谓规范</span>
                    </label>
                    <label class="ns-inline-check">
                      <input id="ns-glossary-autofix-cb" type="checkbox" checked />
                      <span>生成正文后自动按标准词表纠偏禁用误写</span>
                    </label>
                  </div>
                  <div style="display:flex; gap:8px; align-items:center;">
                    <button id="ns-glossary-export-btn" class="ns-text-link" type="button">导出词表 JSON</button>
                    <label class="ns-text-link" style="cursor:pointer; margin:0;">
                      导入词表 JSON
                      <input id="ns-glossary-import-file" class="ns-sr-file-input" type="file" />
                    </label>
                  </div>
                </div>
              </div>

              <div class="ns-preset-toolbar">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <button id="ns-glossary-add-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">+ 新增标准词条</button>
                  <button id="ns-glossary-seed-wi-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="从当前小说绑定的酒馆世界书中一键提取角色与设定名称填入标准词表">从关联世界书导入</button>
                  <select id="ns-glossary-filter-cat" class="ns-select" style="width:auto;">
                    <option value="all" selected>全部类别</option>
                    <option value="character">人物与称谓</option>
                    <option value="location">地点与疆域</option>
                    <option value="faction">宗门与势力</option>
                    <option value="item">器物与功法</option>
                    <option value="term">译名与概念</option>
                  </select>
                  <input id="ns-glossary-search-input" class="ns-input" type="text" placeholder="搜索标准名、变体或备注..." style="width:190px;" />
                </div>
                <span id="ns-glossary-stats-text" style="font-size:12px; color:var(--ns-text-secondary);">共 0 条标准词条</span>
              </div>

              <div id="ns-glossary-list" style="display:flex; flex-direction:column; gap:8px;"></div>
            </div>
          </section>

          <!-- 标签页 4：原作文风锚点 -->
          <section id="ns-pane-voice" class="ns-tab-pane ns-hidden" data-pane="voice">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">样章原作文风锚点</div>
                <div class="ns-pane-desc">从原作或代表作样章提取五维文风戒律与 200～360 字原句语调标本，续写与改写时复刻呼吸节奏且严禁串剧情。</div>
              </div>
              <div style="display:flex; gap:8px; align-items:center;">
                <label class="ns-inline-check" style="font-size:12.5px;">
                  <input id="ns-voice-enabled-cb" type="checkbox" checked />
                  <span>对当前书启用文风锚点</span>
                </label>
                <button id="ns-voice-clear-btn" class="ns-btn ns-btn-danger ns-btn-sm" type="button">清空</button>
              </div>
            </div>

            <div class="ns-card">
              <div class="ns-field-label">
                <span>参考样章原文（建议 600～4000 字）</span>
                <div style="display:flex; gap:6px;">
                  <button id="ns-voice-sample-cur-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">采样当前章</button>
                  <label class="ns-btn ns-btn-subtle ns-btn-sm" style="cursor:pointer; margin:0;">
                    上传样章文件
                    <input id="ns-voice-file-input" class="ns-sr-file-input" type="file" />
                  </label>
                  <button id="ns-voice-run-extract-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">提炼文风锚点</button>
                </div>
              </div>
              <textarea id="ns-voice-sample-textarea" class="ns-textarea" rows="4" placeholder="粘贴希望模仿笔触的小说原文段落..."></textarea>
            </div>

            <div>
              <div class="ns-field-label">
                <span>1. 本书统一叙事视角与文风戒律（与左侧栏文风框实时互通，单轨注入 System Prompt 绝不重复）</span>
              </div>
              <textarea id="ns-voice-analysis-textarea" class="ns-textarea" rows="5" placeholder="点击上方「提炼文风锚点」自动生成，也可手动修订（修改后与左侧栏基础文风框实时共享）..."></textarea>
            </div>

            <div>
              <div class="ns-field-label">
                <span>2. 原句语调与节奏标本（Few-Shot 仅复刻句式质感，不抄袭人名剧情）</span>
              </div>
              <textarea id="ns-voice-excerpt-textarea" class="ns-textarea" rows="3" placeholder="精选自样章的代表性原句片段..."></textarea>
            </div>
          </section>

          <!-- 标签页 5：世界书设定提取同步 -->
          <section id="ns-pane-wi" class="ns-tab-pane ns-hidden" data-pane="wi">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">酒馆世界书 (World Info) 设定提取与同步</div>
                <div class="ns-pane-desc">自动对比目标世界书既有条目，提取当前章节新登场角色、地点、物品与设定，支持一键追加合并或新建写入。</div>
              </div>
              <button id="ns-wi-sync-confirm-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button" disabled>同步勾选条目</button>
            </div>

            <div class="ns-card">
              <div style="display:grid; grid-template-columns: 1.2fr 1fr; gap:10px; align-items:end;">
                <div>
                  <div class="ns-field-label">
                    <span>当前小说关联世界书</span>
                    <span id="ns-wi-existing-count" style="color:var(--ns-text-secondary);"></span>
                  </div>
                  <select id="ns-wi-target-select" class="ns-select"></select>
                </div>
                <div style="display:flex; gap:6px;">
                  <input id="ns-wi-new-book-input" class="ns-input" type="text" placeholder="新世界书名称..." />
                  <button id="ns-wi-create-book-btn" class="ns-btn ns-btn-subtle" type="button">新建并绑定</button>
                </div>
              </div>

              <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; padding-top:4px;">
                <div style="display:flex; align-items:center; gap:12px; flex-wrap:wrap; font-size:12.5px;">
                  <span style="color:var(--ns-text-muted);">提取范围：</span>
                  <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="角色" checked /> 角色</label>
                  <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="地点" checked /> 地点</label>
                  <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="物品" checked /> 物品/功法</label>
                  <label class="ns-inline-check"><input type="checkbox" class="ns-wi-cat-cb" value="设定" checked /> 势力/设定</label>
                </div>
                <div style="display:flex; gap:6px;">
                  <button id="ns-wi-add-manual-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">+ 手动条目</button>
                  <button id="ns-wi-run-extract-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">从当前章提取设定</button>
                </div>
              </div>
            </div>

            <div id="ns-wi-extract-status" style="font-size:12px; color:var(--ns-text-muted);">
              点击「从当前章提取设定」，系统会自动去重识别新登场实体与重大设定补充。
            </div>
            <div id="ns-wi-candidates-list" style="display:flex; flex-direction:column; gap:10px;"></div>
          </section>

          <!-- 标签页 6：导入与导出 -->
          <section id="ns-pane-io" class="ns-tab-pane ns-hidden" data-pane="io">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">小说长文分章导入与全书合并导出</div>
                <div class="ns-pane-desc">支持 UTF-8 与中文 GBK/GB18030 防乱码自动识别，支持按章回正则、Markdown 标题或字数切分。</div>
              </div>
              <div class="ns-segmented">
                <button id="ns-io-seg-import" class="ns-seg-btn ns-active" type="button">导入分章</button>
                <button id="ns-io-seg-export" class="ns-seg-btn" type="button">合并导出</button>
              </div>
            </div>

            <div id="ns-io-import-box" style="display:flex; flex-direction:column; gap:12px;">
              <div>
                <div class="ns-field-label"><span>选择本地文件（支持 .txt / .md / .json，可直接点击或拖拽文件至此）</span></div>
                <div id="ns-import-dropzone" class="ns-file-dropzone" role="button" tabindex="0">
                  <button id="ns-import-pick-file-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">选择本地文件</button>
                  <span id="ns-import-file-name" class="ns-file-dropzone-name">未选择文件（点击按钮或将小说文件拖放到此处）</span>
                  <input id="ns-import-file-input" class="ns-sr-file-input" type="file" />
                </div>
              </div>
              <div>
                <div class="ns-field-label"><span>或直接粘贴小说文本</span></div>
                <textarea id="ns-import-raw-textarea" class="ns-textarea" rows="5" placeholder="粘贴整本或多章小说文本..."></textarea>
              </div>
              <div style="display:grid; grid-template-columns: 1fr 1fr 1fr; gap:10px;">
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
              <div style="display:flex; justify-content:flex-end; gap:8px;">
                <button id="ns-import-append-btn" class="ns-btn ns-btn-subtle" type="button">追加至当前小说</button>
                <button id="ns-import-newbook-btn" class="ns-btn ns-btn-primary" type="button">作为新小说独立上架</button>
              </div>
            </div>

            <div id="ns-io-export-box" class="ns-hidden" style="display:flex; flex-direction:column; gap:12px;">
              <div style="display:grid; grid-template-columns: 1fr 1fr; gap:10px;">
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
                <label class="ns-inline-check"><input id="ns-export-indent" type="checkbox" checked /> TXT 每段首行缩进两格</label>
                <label class="ns-inline-check"><input id="ns-export-outlines" type="checkbox" /> 附带总纲与本章细纲</label>
                <label class="ns-inline-check"><input id="ns-export-summaries" type="checkbox" /> 附带分卷归档与章摘要</label>
              </div>
              <div>
                <div class="ns-field-label"><span>导出预览</span></div>
                <textarea id="ns-export-preview-text" class="ns-textarea" rows="9" readonly></textarea>
              </div>
              <div style="display:flex; justify-content:flex-end; gap:8px;">
                <button id="ns-export-copy-btn" class="ns-btn ns-btn-subtle" type="button">复制全文到剪贴板</button>
                <button id="ns-export-download-btn" class="ns-btn ns-btn-primary" type="button">下载导出文件</button>
              </div>
            </div>
          </section>

          <!-- 标签页 7：酒馆预设借用（提示词与预填充 + 正则替换清洗双段视图，v1.8.0） -->
          <section id="ns-pane-preset" class="ns-tab-pane ns-hidden" data-pane="preset">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">酒馆对话预设与正则清洗脚本借用</div>
                <div class="ns-pane-desc">复用酒馆预设内的文风/破限/思维链条目与附带去套话正则脚本；仅挂载正文主通道，后台 JSON 提炼自动隔离。</div>
              </div>
              <div class="ns-segmented">
                <button id="ns-preset-seg-prompts" class="ns-seg-btn ns-active" type="button">提示词与预填充</button>
                <button id="ns-preset-seg-regex" class="ns-seg-btn" type="button">正则替换清洗</button>
              </div>
            </div>

            <!-- 共享预设来源卡（同时支持导入完整酒馆预设 JSON 或独立正则脚本 JSON） -->
            <div class="ns-card">
              <div style="display:grid; grid-template-columns: 1.4fr 1fr; gap:12px; align-items:end;">
                <div>
                  <div class="ns-field-label">
                    <span>选择酒馆对话预设来源</span>
                    <div style="display:flex; gap:8px;">
                      <button id="ns-preset-refresh-btn" class="ns-text-link" type="button">刷新列表</button>
                      <label class="ns-text-link" style="cursor:pointer; margin:0;">
                        载入预设或正则 JSON
                        <input id="ns-preset-file-input" class="ns-sr-file-input" type="file" />
                      </label>
                    </div>
                  </div>
                  <select id="ns-preset-source-select" class="ns-select"></select>
                </div>
                <div>
                  <div class="ns-field-label"><span>与工作台默认系统提示词关系</span></div>
                  <select id="ns-preset-sysmode-select" class="ns-select">
                    <option value="replace_base" selected>默认由预设接管（自动隐去内置重复系统提示词，无预设自动兜底）</option>
                    <option value="append">与工作台内置系统提示词叠加保留</option>
                  </select>
                </div>
              </div>
            </div>

            <!-- 子视图 A：提示词条目与 Assistant Prefill -->
            <div id="ns-preset-prompts-subview" style="display:flex; flex-direction:column; gap:12px;">
              <div class="ns-preset-toolbar">
                <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                  <label class="ns-inline-check" style="font-size:12.5px; font-weight:600; color:var(--ns-text-main); margin-right:4px;">
                    <input id="ns-preset-enabled-cb" type="checkbox" checked />
                    <span>默认优先复用预设提示词</span>
                  </label>
                  <button id="ns-preset-smart-select-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button" title="严格仅从原预设已启用项中筛选写作规范，自动排除未启用的备用文风以及防抢话、玩家选项菜单与状态栏条目">智能勾选写作条目</button>
                  <button id="ns-preset-sync-orig-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">同步原启用项</button>
                  <button id="ns-preset-select-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">全选</button>
                  <button id="ns-preset-clear-sel-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">清空</button>
                </div>
                <span id="ns-preset-stats-text" style="font-size:12px; color:var(--ns-text-secondary); font-variant-numeric:tabular-nums;">已勾选 0 条</span>
              </div>

              <div id="ns-preset-entries-list" class="ns-preset-entries-list"></div>

              <div class="ns-card">
                <div class="ns-field-label">
                  <label class="ns-inline-check" style="font-size:12.5px; color:var(--ns-text-main); font-weight:500;">
                    <input id="ns-preset-prefill-cb" type="checkbox" checked />
                    <span>默认读取末尾 Assistant 预填充（不支持的接口自动无感回退）</span>
                  </label>
                  <button id="ns-preset-prefill-reset-btn" class="ns-text-link" type="button">恢复预设原值</button>
                </div>
                <textarea id="ns-preset-prefill-input" class="ns-textarea" rows="2" placeholder="默认读取所选预设内的 assistant_prefill，也可在此自定义末尾引导文本..."></textarea>
              </div>
            </div>

            <!-- 子视图 B：预设附带正则替换脚本（Regex Scripts）清洗 (v1.8.0 新增) -->
            <div id="ns-preset-regex-subview" class="ns-hidden" style="display:flex; flex-direction:column; gap:12px;">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                <div style="display:flex; align-items:center; gap:14px; flex-wrap:wrap; font-size:12.5px;">
                  <label class="ns-inline-check" style="font-weight:600; color:var(--ns-text-main);">
                    <input id="ns-regex-enabled-cb" type="checkbox" />
                    <span>对新生成的续写与改写正文自动执行正则清洗</span>
                  </label>
                  <label class="ns-inline-check">
                    <input id="ns-regex-include-global-cb" type="checkbox" />
                    <span>合并读取酒馆全局 Regex 扩展脚本</span>
                  </label>
                </div>
                <button id="ns-regex-clear-pack-btn" class="ns-text-link ns-hidden" type="button" style="color:#e58380;">移除已导入独立正则包</button>
              </div>

              <div class="ns-preset-toolbar">
                <div style="display:flex; gap:6px; flex-wrap:wrap;">
                  <button id="ns-regex-smart-select-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button" title="自动勾选去套话与冗余标签清理脚本，自动避开注入 HTML 的聊天气泡美化脚本">智能勾选正文清洗脚本</button>
                  <button id="ns-regex-sync-orig-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">同步原启用项</button>
                  <button id="ns-regex-select-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">全选</button>
                  <button id="ns-regex-clear-sel-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">清空</button>
                </div>
                <div style="display:flex; align-items:center; gap:10px;">
                  <span id="ns-regex-stats-text" style="font-size:12px; color:var(--ns-text-secondary); font-variant-numeric:tabular-nums;">已勾选 0 条</span>
                  <button id="ns-regex-clean-chapter-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button" title="立即用已勾选的正则脚本清洗当前正在编辑章节的正文（可撤销）">清洗当前章正文</button>
                </div>
              </div>

              <div id="ns-regex-scripts-list" class="ns-preset-entries-list"></div>

              <details class="ns-card" style="padding:10px 14px;">
                <summary style="cursor:pointer; font-size:12.5px; font-weight:500; color:var(--ns-text-secondary);">
                  即时测试沙盒（粘贴或采样正文片段，预览当前已勾选正则流水线的实际清洗效果）
                </summary>
                <div style="display:flex; flex-direction:column; gap:8px; margin-top:10px;">
                  <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                    <span id="ns-regex-test-report" style="font-size:12px; color:var(--ns-text-muted);">点击右侧按钮即可验证规则命中情况</span>
                    <div style="display:flex; gap:6px;">
                      <button id="ns-regex-test-load-cur-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">采样当前章片段</button>
                      <button id="ns-regex-test-run-btn" class="ns-btn ns-btn-primary ns-btn-sm" type="button">执行预览清洗</button>
                    </div>
                  </div>
                  <div class="ns-regex-sandbox-grid">
                    <div>
                      <div class="ns-field-label"><span>测试输入原文</span></div>
                      <textarea id="ns-regex-test-input" class="ns-textarea" rows="4" placeholder="粘贴包含套话、状态栏标签或格式瑕疵的待测文本..."></textarea>
                    </div>
                    <div>
                      <div class="ns-field-label"><span>正则清洗后结果</span></div>
                      <textarea id="ns-regex-test-output" class="ns-textarea" rows="4" readonly placeholder="清洗后的纯文本结果将显示在此处..."></textarea>
                    </div>
                  </div>
                </div>
              </details>
            </div>
          </section>

          <!-- 标签页 7.5：上下文透视镜与世界书强挂 / 屏蔽预检 (v2.0.0 新增) -->
          <section id="ns-pane-inspector" class="ns-tab-pane ns-hidden" data-pane="inspector">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">上下文透视镜与世界书强挂预检</div>
                <div class="ns-pane-desc">零 API 消耗干跑（Dry-Run）组装当前续写或改写请求，透视七层上下文配额占比、跨卷唤醒章节、世界书触发状态与最终消息栈。</div>
              </div>
              <div class="ns-segmented">
                <button id="ns-insp-seg-overview" class="ns-seg-btn ns-active" type="button">配额与唤醒</button>
                <button id="ns-insp-seg-wi" class="ns-seg-btn" type="button">世界书强挂</button>
                <button id="ns-insp-seg-messages" class="ns-seg-btn" type="button">最终消息栈</button>
              </div>
            </div>

            <div class="ns-preset-toolbar">
              <span id="ns-insp-headline" style="font-size:12.5px; color:var(--ns-text-secondary); font-variant-numeric:tabular-nums;">正在核算当前章节上下文...</span>
              <div style="display:flex; gap:6px;">
                <button id="ns-insp-refresh-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">刷新重算</button>
                <button id="ns-insp-copy-all-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">复制完整提示词</button>
              </div>
            </div>

            <!-- 子视图 A：七层配额占比与跨卷远期记忆唤醒明细 -->
            <div id="ns-insp-overview-subview" style="display:flex; flex-direction:column; gap:12px;">
              <div class="ns-card">
                <div class="ns-field-label">
                  <span>七大上下文模块配额分布（字数与估算 Token 占比）</span>
                  <span id="ns-insp-total-pill" style="color:var(--ns-text-main); font-weight:600;"></span>
                </div>
                <div id="ns-insp-budget-bar" class="ns-budget-bar"></div>
                <div id="ns-insp-layers-grid" class="ns-inspector-layers-grid"></div>
              </div>

              <div class="ns-card">
                <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
                  <label class="ns-inline-check" style="font-size:12.5px; color:var(--ns-text-main); font-weight:600;">
                    <input id="ns-insp-recall-cb" type="checkbox" checked />
                    <span>启用「跨卷远期高相关旧章记忆」自动唤醒</span>
                  </label>
                  <span id="ns-insp-recall-count" style="font-size:12px; color:var(--ns-text-muted);"></span>
                </div>
                <div id="ns-insp-recall-list" style="display:flex; flex-direction:column; gap:6px; font-size:12px;"></div>
              </div>
            </div>

            <!-- 子视图 B：世界书条目命中诊断与手动强挂 / 屏蔽 -->
            <div id="ns-insp-wi-subview" class="ns-hidden" style="display:flex; flex-direction:column; gap:10px;">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; font-size:12px;">
                <span id="ns-insp-wi-summary" style="color:var(--ns-text-secondary);"></span>
                <button id="ns-insp-wi-reset-overrides-btn" class="ns-text-link" type="button">全部恢复自动触发</button>
              </div>
              <div id="ns-insp-wi-list" class="ns-wi-diag-list"></div>
            </div>

            <!-- 子视图 C：最终多角色消息栈全文预览 -->
            <div id="ns-insp-messages-subview" class="ns-hidden" style="display:flex; flex-direction:column; gap:10px;">
              <div id="ns-insp-messages-list" class="ns-msg-stack-list"></div>
            </div>
          </section>

          <!-- 标签页 8：Connection Manager 分任务模型路由 -->
          <section id="ns-pane-router" class="ns-tab-pane ns-hidden" data-pane="router">
            <div class="ns-pane-header">
              <div>
                <div class="ns-pane-title">分任务模型路由 (Connection Manager 联动)</div>
                <div class="ns-pane-desc">无需切换酒馆主界面配置档，为「正文创作」与「后台结构化提炼」分别指派不同模型配置档，兼顾文学质感与低成本高速提取。</div>
              </div>
              <button id="ns-router-refresh-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">刷新配置档列表</button>
            </div>

            <div id="ns-router-cm-status" style="font-size:12px; color:var(--ns-text-secondary);">正在检测酒馆 Connection Manager 服务...</div>

            <div class="ns-card ns-card-highlight">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <strong style="font-size:13.5px;">主通道：文学正文创作（定向续写 / 选段与整章改写）</strong>
                <button id="ns-router-test-prose-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">测试正文通道</button>
              </div>
              <div style="display:grid; grid-template-columns: 2fr 1fr; gap:10px;">
                <div>
                  <div class="ns-field-label"><span>绑定连接配置档</span></div>
                  <select id="ns-router-prose-select" class="ns-select"></select>
                </div>
                <div>
                  <div class="ns-field-label"><span>最大输出 Token</span></div>
                  <input id="ns-router-prose-tokens" class="ns-input" type="number" min="512" max="32768" step="256" />
                </div>
              </div>
            </div>

            <div class="ns-card">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <strong style="font-size:13.5px;">副通道：后台分析提炼（章摘要 / 卷归档 / 伏笔盘点 / 术语巡检 / 世界书 / 文风）</strong>
                <button id="ns-router-test-util-btn" class="ns-btn ns-btn-subtle ns-btn-sm" type="button">测试后台通道</button>
              </div>
              <div style="display:grid; grid-template-columns: 2fr 1fr; gap:10px;">
                <div>
                  <div class="ns-field-label"><span>绑定连接配置档</span></div>
                  <select id="ns-router-util-select" class="ns-select"></select>
                </div>
                <div>
                  <div class="ns-field-label"><span>最大输出 Token</span></div>
                  <input id="ns-router-util-tokens" class="ns-input" type="number" min="512" max="16384" step="256" />
                </div>
              </div>
            </div>

            <div style="display:flex; gap:18px; flex-wrap:wrap; font-size:12.5px;">
              <label class="ns-inline-check">
                <input id="ns-router-include-preset-cb" type="checkbox" checked />
                <span>携带配置档关联采样参数（Temperature / Top-P 等）</span>
              </label>
              <label class="ns-inline-check">
                <input id="ns-router-strict-cb" type="checkbox" />
                <span>严格路由（所选配置档失效时直接报错，不自动回退主连接）</span>
              </label>
            </div>

            <details class="ns-card" style="padding:10px 14px;">
              <summary style="cursor:pointer; font-size:12.5px; font-weight:500; color:var(--ns-text-secondary);">
                按 8 项子任务单独覆盖配置档（可选，默认继承上方正/副通道）
              </summary>
              <div id="ns-router-overrides-grid" class="ns-router-subgrid" style="margin-top:10px;"></div>
            </details>
          </section>
        </div>
      </div>
    </div>
  `;
  return centerModal;
}

/* ---------------- 单轨统一文风面板逻辑 (v2.1.0) ---------------- */

export function populateVoicePaneFields() {
  const book = getCurrentBook();
  if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
  const unifiedStyle = resolveUnifiedStyleText(book);
  syncBookUnifiedStyle(book, unifiedStyle);
  const vp = book.voiceProfile;

  const cb = document.getElementById('ns-voice-enabled-cb');
  const sampleTa = document.getElementById('ns-voice-sample-textarea');
  const analysisTa = document.getElementById('ns-voice-analysis-textarea');
  const excerptTa = document.getElementById('ns-voice-excerpt-textarea');
  const sidebarStyleTa = document.getElementById('ns-style-guide');

  if (cb) cb.checked = Boolean(vp.enabled);
  if (sampleTa) sampleTa.value = vp.sourceSample || '';
  if (analysisTa) analysisTa.value = unifiedStyle || '';
  if (sidebarStyleTa) sidebarStyleTa.value = unifiedStyle || '';
  if (excerptTa) excerptTa.value = vp.representativeExcerpt || '';
}

export async function handleRunVoiceExtraction() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const sampleTa = document.getElementById('ns-voice-sample-textarea');
  const sampleText = (sampleTa?.value || '').trim();

  if (countWords(sampleText) < 120) {
    notify('warning', '参考样章字数过少（建议至少 150～500 字以上），请粘贴样章或点击「采样当前章」');
    return;
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'voice');
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在剖析样章文风指纹与语调标本...`);
  try {
    const req = buildVoiceExtractionRequest(sampleText, book.bookTitle);
    const rawOut = await callTavernLLM(req, 'voice');
    const result = parseVoiceExtractionResult(rawOut, sampleText);

    book.voiceProfile = {
      enabled: true,
      summaryTag: result.summaryTag,
      sourceSample: sampleText,
      styleAnalysis: result.styleAnalysis,
      representativeExcerpt: result.representativeExcerpt,
      updatedAt: Date.now(),
    };
    syncBookUnifiedStyle(book, result.styleAnalysis);

    populateVoicePaneFields();
    saveCurrentBookDebounced();
    updateTopNavStatusIndicators(book);
    notify('success', `文风锚点提炼完成${result.summaryTag ? `：「${result.summaryTag}」` : ''}`);
  } catch (err) {
    notify('error', `提炼文风锚点失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

export async function openCenterModal(tabName = 'shelf', subMode = '') {
  runtimeState.activeCenterTab = tabName;
  if (tabName === 'io' && subMode) runtimeState.ioSubMode = subMode;
  if (tabName === 'preset' && subMode) runtimeState.presetSubMode = subMode;
  if (tabName === 'consistency' && subMode) runtimeState.consistencySubMode = subMode;
  if (tabName === 'inspector' && subMode) runtimeState.inspectorSubMode = subMode;

  document.querySelectorAll('[data-center-tab]').forEach((btn) => {
    btn.classList.toggle('ns-active', btn.dataset.centerTab === tabName);
  });
  document.querySelectorAll('[data-pane]').forEach((pane) => {
    pane.classList.toggle('ns-hidden', pane.dataset.pane !== tabName);
  });

  if (tabName === 'shelf') {
    await renderBookshelfAndSnapshotsModal();
  } else if (tabName === 'memory') {
    renderMemoryTimelineModal();
  } else if (tabName === 'threads') {
    renderThreadsLedgerModal();
  } else if (tabName === 'consistency') {
    switchConsistencySubMode(runtimeState.consistencySubMode || 'scan');
    await renderConsistencyPane(true);
  } else if (tabName === 'voice') {
    populateVoicePaneFields();
  } else if (tabName === 'wi') {
    await refreshWITargetBookSelector();
    renderWICandidatesList();
  } else if (tabName === 'io') {
    switchIOSubMode(runtimeState.ioSubMode || 'import');
  } else if (tabName === 'preset') {
    switchPresetSubMode(runtimeState.presetSubMode || 'prompts');
    renderPresetBridgePane(false);
  } else if (tabName === 'inspector') {
    switchInspectorSubMode(runtimeState.inspectorSubMode || 'overview');
    await renderContextInspectorPane();
  } else if (tabName === 'router') {
    renderRouterModalFields();
  }

  document.getElementById('ns-center-modal')?.classList.remove('ns-hidden');
}

export function closeCenterModal() {
  document.getElementById('ns-center-modal')?.classList.add('ns-hidden');
}

export function switchIOSubMode(mode = 'import') {
  runtimeState.ioSubMode = mode;
  const isImport = mode !== 'export';
  document.getElementById('ns-io-seg-import')?.classList.toggle('ns-active', isImport);
  document.getElementById('ns-io-seg-export')?.classList.toggle('ns-active', !isImport);
  document.getElementById('ns-io-import-box')?.classList.toggle('ns-hidden', !isImport);
  document.getElementById('ns-io-export-box')?.classList.toggle('ns-hidden', isImport);

  if (isImport) {
    populateImportVolumeSelect();
    refreshImportPreview();
  } else {
    refreshExportPreview();
  }
}

export function switchPresetSubMode(mode = 'prompts') {
  runtimeState.presetSubMode = mode === 'regex' ? 'regex' : 'prompts';
  const isPrompts = runtimeState.presetSubMode === 'prompts';
  document.getElementById('ns-preset-seg-prompts')?.classList.toggle('ns-active', isPrompts);
  document.getElementById('ns-preset-seg-regex')?.classList.toggle('ns-active', !isPrompts);
  document.getElementById('ns-preset-prompts-subview')?.classList.toggle('ns-hidden', !isPrompts);
  document.getElementById('ns-preset-regex-subview')?.classList.toggle('ns-hidden', isPrompts);
}

/* ---------------- 酒馆对话预设与正则清洗面板渲染 (v1.8.0) ---------------- */

export function syncPresetBridgeTogglesUI() {
  const ctx = getSTContext();
  const settings = getSettings();
  const promptEnabled = Boolean(settings.presetBridge?.enabled);
  const regexEnabled = Boolean(settings.presetBridge?.regexEnabled);

  const panePromptCb = document.getElementById('ns-preset-enabled-cb');
  const dockPromptCb = document.getElementById('ns-quick-inject-preset-toggle');
  const extPromptCb = document.getElementById('ns-setting-enable-preset-bridge');
  if (panePromptCb) panePromptCb.checked = promptEnabled;
  if (dockPromptCb) dockPromptCb.checked = promptEnabled;
  if (extPromptCb) extPromptCb.checked = promptEnabled;

  const paneRegexCb = document.getElementById('ns-regex-enabled-cb');
  const dockRegexCb = document.getElementById('ns-quick-inject-regex-toggle');
  const extRegexCb = document.getElementById('ns-setting-enable-preset-regex');
  if (paneRegexCb) paneRegexCb.checked = regexEnabled;
  if (dockRegexCb) dockRegexCb.checked = regexEnabled;
  if (extRegexCb) extRegexCb.checked = regexEnabled;

  // v2.1.0：顶栏已合并为单一上下文胶囊，由 updateTopNavStatusIndicators 统一刷新
}

export function renderPresetBridgePane(autoRecommendIfNoMatch = false) {
  const ctx = getSTContext();
  const settings = getSettings();
  const cfg = normalizePresetBridgeConfig(settings.presetBridge);
  settings.presetBridge = cfg;

  const sourceSelect = document.getElementById('ns-preset-source-select');
  const sysModeSelect = document.getElementById('ns-preset-sysmode-select');
  const entriesListEl = document.getElementById('ns-preset-entries-list');
  const statsEl = document.getElementById('ns-preset-stats-text');
  const prefillCb = document.getElementById('ns-preset-prefill-cb');
  const prefillInput = document.getElementById('ns-preset-prefill-input');
  const segPromptsBtn = document.getElementById('ns-preset-seg-prompts');
  const segRegexBtn = document.getElementById('ns-preset-seg-regex');
  if (!sourceSelect || !entriesListEl) return;

  const { options } = listTavernPresets(ctx, cfg, settings);
  const validValues = new Set(options.map((o) => o.value));
  if (!validValues.has(cfg.sourcePresetName)) {
    cfg.sourcePresetName = options[0]?.value || PRESET_SOURCE_AUTO;
  }

  sourceSelect.innerHTML = options
    .map(
      (opt) =>
        `<option value="${escapeHtml(opt.value)}" ${opt.value === cfg.sourcePresetName ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`
    )
    .join('');

  if (sysModeSelect) sysModeSelect.value = cfg.systemPromptMode;

  const resolvedSource = resolveEffectivePresetSource(ctx, cfg, settings, 'continue');
  const presetData = loadTavernPresetData(ctx, resolvedSource.effectiveKey, cfg, settings, 'continue');
  const { entries, assistantPrefill } = parsePresetPromptEntries(presetData);
  const regexScripts = parsePresetRegexScripts(presetData, ctx, cfg);

  if (autoRecommendIfNoMatch) {
    cfg.manualEmptySelection = false;
    if (entries.length > 0) {
      const existingValid = cfg.selectedEntryIds.filter((id) => entries.some((e) => e.identifier === id));
      if (existingValid.length === 0) {
        cfg.selectedEntryIds = resolveEffectiveEntryIds(entries, cfg).entryIds;
      }
    }
    if (regexScripts.length > 0) {
      const existingValidRx = cfg.selectedRegexIds.filter((id) => regexScripts.some((s) => s.id === id));
      if (existingValidRx.length === 0) {
        cfg.selectedRegexIds = recommendProseRegexIds(regexScripts);
      }
    }
    saveSettings();
  }

  // 计算当前实际生效条目（包含开箱自动筛选或配置档预设切换后的自动匹配）
  const { entryIds: effectiveEntryIds, isAutoSelected } = resolveEffectiveEntryIds(entries, cfg);
  const selectedEntrySet = new Set(effectiveEntryIds);
  const checkedEntries = entries.filter((e) => selectedEntrySet.has(e.identifier));
  const selectedRxSet = new Set(cfg.selectedRegexIds);
  const checkedRegexes = regexScripts.filter((s) => s.valid && selectedRxSet.has(s.id));

  if (segPromptsBtn) {
    segPromptsBtn.textContent = entries.length
      ? `提示词与预填充 (${checkedEntries.length}/${entries.length})`
      : '提示词与预填充';
  }
  if (segRegexBtn) {
    segRegexBtn.textContent = regexScripts.length
      ? `正则替换清洗 (${checkedRegexes.length}/${regexScripts.length})`
      : '正则替换清洗';
  }

  if (prefillCb) prefillCb.checked = Boolean(cfg.useAssistantPrefill);
  if (prefillInput) {
    prefillInput.value = cfg.customPrefillOverride !== null ? cfg.customPrefillOverride : assistantPrefill;
    prefillInput.placeholder = assistantPrefill
      ? `预设自带预填充：${assistantPrefill.slice(0, 60)}`
      : '当前所选预设未定义 assistant_prefill，可在此手动输入引导前缀...';
  }

  const checkedWords = checkedEntries.reduce((sum, e) => sum + e.wordCount, 0);
  if (statsEl) {
    const srcBadge = resolvedSource.viaRouteProfile
      ? `已跟随主通道配置档预设「${resolvedSource.resolvedName}」 · `
      : '';
    const autoBadge = isAutoSelected ? '（自动筛选）' : '';
    statsEl.textContent = entries.length
      ? `${srcBadge}已启用 ${checkedEntries.length} / ${entries.length} 条${autoBadge} · 约 ${formatWordCount(checkedWords)}`
      : '当前无可用预设条目（已自动使用内置系统提示词兜底）';
  }

  renderPresetRegexListSection(cfg, regexScripts, checkedRegexes);
  syncPresetBridgeTogglesUI();

  if (!presetData || !entries.length) {
    entriesListEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:22px; text-align:center; border:1px dashed var(--ns-border); border-radius:6px;">未在当前来源读取到有效的对话预设提示词条目（请确认酒馆处于「聊天补全 / Chat Completion」模式，或点击上方「载入预设或正则 JSON」导入预设文件）。</div>`;
    return;
  }

  const roleLabels = { system: 'System', user: 'User', assistant: 'Assistant' };

  entriesListEl.innerHTML = entries
    .map((e) => {
      const isChecked = selectedEntrySet.has(e.identifier);
      const isExpanded = runtimeState.expandedPresetIds.has(e.identifier);
      const catClass =
        e.category === 'style'
          ? 'ns-pill-accent'
          : e.category === 'jb' || e.category === 'cot'
          ? 'ns-pill-gold'
          : e.category === 'rp'
          ? 'ns-pill-muted'
          : '';
      return `
        <div class="ns-preset-entry-row ${isChecked ? 'ns-entry-checked' : ''}" data-peid="${escapeHtml(e.identifier)}">
          <div class="ns-preset-entry-head">
            <label class="ns-preset-entry-title-label">
              <input type="checkbox" class="ns-preset-entry-cb" data-peid="${escapeHtml(e.identifier)}" ${isChecked ? 'checked' : ''} />
              <span>${escapeHtml(e.name)}</span>
            </label>
            <div class="ns-preset-entry-meta">
              <span class="ns-pill-tag ${e.slot !== 'before' ? 'ns-pill-gold' : ''}">${escapeHtml(e.slotLabel || (e.slot === 'after' ? '后置' : '前置'))}</span>
              <span class="ns-pill-tag">${roleLabels[e.role] || 'System'}</span>
              <span class="ns-pill-tag ${catClass}">${escapeHtml(e.categoryLabel)}</span>
              ${e.presetEnabled ? '<span class="ns-pill-tag ns-pill-success">原启</span>' : ''}
              <span style="font-size:11px; color:var(--ns-text-muted); min-width:44px; text-align:right;">${e.wordCount} 字</span>
              <button class="ns-text-link ns-preset-preview-toggle" type="button" data-peid="${escapeHtml(e.identifier)}">${isExpanded ? '收起' : '预览'}</button>
            </div>
          </div>
          ${isExpanded ? `<div class="ns-preset-entry-preview">${escapeHtml(e.content)}</div>` : ''}
        </div>
      `;
    })
    .join('');

  entriesListEl.querySelectorAll('.ns-preset-entry-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.peid;
      const nextSet = new Set(effectiveEntryIds);
      if (cb.checked) {
        nextSet.add(id);
        settings.presetBridge.manualEmptySelection = false;
        if (!settings.presetBridge.enabled) settings.presetBridge.enabled = true;
      } else {
        nextSet.delete(id);
        settings.presetBridge.manualEmptySelection = nextSet.size === 0;
      }
      settings.presetBridge.selectedEntryIds = [...nextSet];
      saveSettings();
      renderPresetBridgePane(false);
      updateTopNavStatusIndicators();
    });
  });

  entriesListEl.querySelectorAll('.ns-preset-preview-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.peid;
      if (runtimeState.expandedPresetIds.has(id)) runtimeState.expandedPresetIds.delete(id);
      else runtimeState.expandedPresetIds.add(id);
      renderPresetBridgePane(false);
    });
  });
}

function renderPresetRegexListSection(cfg, regexScripts, checkedRegexes) {
  const settings = getSettings();
  const listEl = document.getElementById('ns-regex-scripts-list');
  const statsEl = document.getElementById('ns-regex-stats-text');
  const globalCb = document.getElementById('ns-regex-include-global-cb');
  const clearPackBtn = document.getElementById('ns-regex-clear-pack-btn');
  if (!listEl) return;

  if (globalCb) globalCb.checked = Boolean(cfg.includeGlobalTavernRegex);
  if (clearPackBtn) {
    const uploadedRx = getEffectiveUploadedRegexScripts(cfg);
    const hasPack = uploadedRx.length > 0;
    clearPackBtn.classList.toggle('ns-hidden', !hasPack);
    if (hasPack) {
      clearPackBtn.textContent = `移除导入正则包 (${cfg.uploadedRegexPackName || uploadedRx.length + '条'})`;
    }
  }

  if (statsEl) {
    statsEl.textContent = regexScripts.length
      ? `已勾选 ${checkedRegexes.length} / ${regexScripts.length} 条`
      : '未发现附带正则';
  }

  if (!regexScripts.length) {
    listEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:22px; text-align:center; border:1px dashed var(--ns-border); border-radius:6px;">当前所选预设未内嵌正则替换脚本。你可以勾选上方「合并读取酒馆全局 Regex 扩展脚本」，或点击「载入预设或正则 JSON」导入任意酒馆去套话/清洗正则 JSON 文件。</div>`;
    return;
  }

  const selectedSet = new Set(cfg.selectedRegexIds);

  listEl.innerHTML = regexScripts
    .map((s) => {
      const isChecked = s.valid && selectedSet.has(s.id);
      const isExpanded = runtimeState.expandedRegexIds.has(s.id);
      const catClass = !s.valid
        ? 'ns-pill-danger'
        : s.category === 'cleanup'
        ? 'ns-pill-accent'
        : s.category === 'polish'
        ? 'ns-pill-gold'
        : 'ns-pill-muted';
      const catText = !s.valid ? '语法不兼容' : s.categoryLabel;
      const repPreview = s.replaceString === '' ? '（空字符串 · 直接剥离删除）' : s.replaceString;

      return `
        <div class="ns-preset-entry-row ${isChecked ? 'ns-entry-checked' : ''}" data-rxid="${escapeHtml(s.id)}">
          <div class="ns-preset-entry-head">
            <label class="ns-preset-entry-title-label">
              <input type="checkbox" class="ns-regex-item-cb" data-rxid="${escapeHtml(s.id)}" ${isChecked ? 'checked' : ''} ${!s.valid ? 'disabled' : ''} />
              <span>${escapeHtml(s.name)}</span>
            </label>
            <div class="ns-preset-entry-meta">
              <span class="ns-pill-tag">${escapeHtml(s.sourceLabel)}</span>
              <span class="ns-pill-tag ${catClass}">${escapeHtml(catText)}</span>
              ${s.presetEnabled ? '<span class="ns-pill-tag ns-pill-success">原启</span>' : ''}
              <button class="ns-text-link ns-regex-detail-toggle" type="button" data-rxid="${escapeHtml(s.id)}">${isExpanded ? '收起' : '规则'}</button>
            </div>
          </div>
          ${
            isExpanded
              ? `<div class="ns-regex-mono-box">
                   <div><span style="color:var(--ns-text-muted);">查找正则：</span>${escapeHtml(s.patternDisplay || s.findRegex)}</div>
                   <div><span style="color:var(--ns-text-muted);">替换内容：</span>${escapeHtml(repPreview)}</div>
                   ${s.trimStrings.length ? `<div><span style="color:var(--ns-text-muted);">裁剪子串：</span>${escapeHtml(s.trimStrings.join(' | '))}</div>` : ''}
                   ${!s.valid ? `<div style="color:#f3a6a3;">编译错误：${escapeHtml(s.compileError)}</div>` : ''}
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.ns-regex-item-cb').forEach((cb) => {
    cb.addEventListener('change', () => {
      const id = cb.dataset.rxid;
      const nextSet = new Set(settings.presetBridge.selectedRegexIds);
      if (cb.checked) {
        nextSet.add(id);
        if (!settings.presetBridge.regexEnabled) settings.presetBridge.regexEnabled = true;
      } else {
        nextSet.delete(id);
      }
      settings.presetBridge.selectedRegexIds = [...nextSet];
      saveSettings();
      renderPresetBridgePane(false);
    });
  });

  listEl.querySelectorAll('.ns-regex-detail-toggle').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.rxid;
      if (runtimeState.expandedRegexIds.has(id)) runtimeState.expandedRegexIds.delete(id);
      else runtimeState.expandedRegexIds.add(id);
      renderPresetBridgePane(false);
    });
  });
}


/* ---------------- 上下文透视镜、世界书强挂调控与全书全文检索逻辑 (v2.0.0) ---------------- */

const LAYER_BAR_COLORS = Object.freeze({
  sys_voice: '#4f7cf0',
  preset: '#c8a468',
  world_char: '#389e66',
  memory_recall: '#7b8cde',
  threads_glossary: '#c77d58',
  recent_prose: '#4ea3a8',
  plan_task: '#b07cc6',
});

function switchInspectorSubMode(mode = 'overview') {
  runtimeState.inspectorSubMode = ['overview', 'wi', 'messages'].includes(mode) ? mode : 'overview';
  const cur = runtimeState.inspectorSubMode;
  document.getElementById('ns-insp-seg-overview')?.classList.toggle('ns-active', cur === 'overview');
  document.getElementById('ns-insp-seg-wi')?.classList.toggle('ns-active', cur === 'wi');
  document.getElementById('ns-insp-seg-messages')?.classList.toggle('ns-active', cur === 'messages');
  document.getElementById('ns-insp-overview-subview')?.classList.toggle('ns-hidden', cur !== 'overview');
  document.getElementById('ns-insp-wi-subview')?.classList.toggle('ns-hidden', cur !== 'wi');
  document.getElementById('ns-insp-messages-subview')?.classList.toggle('ns-hidden', cur !== 'messages');
}


export async function renderContextInspectorPane() {
  const settings = getSettings();
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);

  const headlineEl = document.getElementById('ns-insp-headline');
  const totalPillEl = document.getElementById('ns-insp-total-pill');
  const barEl = document.getElementById('ns-insp-budget-bar');
  const gridEl = document.getElementById('ns-insp-layers-grid');
  const recallCb = document.getElementById('ns-insp-recall-cb');
  const recallCountEl = document.getElementById('ns-insp-recall-count');
  const recallListEl = document.getElementById('ns-insp-recall-list');
  const wiSumEl = document.getElementById('ns-insp-wi-summary');
  const wiListEl = document.getElementById('ns-insp-wi-list');
  const msgListEl = document.getElementById('ns-insp-messages-list');
  const segWiBtn = document.getElementById('ns-insp-seg-wi');
  const segMsgBtn = document.getElementById('ns-insp-seg-messages');
  if (!headlineEl || !gridEl) return;

  if (recallCb) recallCb.checked = settings.enableEpisodicRecall !== false;

  const report = await computeCurrentInspectorReport();
  const modeText = report.taskType === 'rewrite' ? '选段/整章改写请求' : '定向续写请求';
  headlineEl.textContent = `当前干跑目标：「${chapter.title}」 · ${modeText} · 路由至 [${report.routeLabel}]`;
  if (totalPillEl) {
    totalPillEl.textContent = `总计 ${formatWordCount(report.totalChars)} · 约 ${report.totalTokens.toLocaleString('zh-CN')} Tokens`;
  }

  if (segWiBtn) {
    const wiInc = report.wiReport?.includedCount || 0;
    const wiAll = report.wiReport?.diagnostics?.length || 0;
    segWiBtn.textContent = wiAll > 0 ? `世界书强挂 (${wiInc}/${wiAll})` : '世界书强挂';
  }
  if (segMsgBtn) {
    segMsgBtn.textContent = `最终消息栈 (${report.messageCount})`;
  }

  if (barEl) {
    barEl.innerHTML = report.layers
      .filter((l) => l.tokens > 0)
      .map(
        (l) =>
          `<div class="ns-budget-seg" style="width:${Math.max(2, l.sharePercent)}%; background:${
            LAYER_BAR_COLORS[l.key] || 'var(--ns-accent)'
          };" title="${escapeHtml(l.label)}：${l.chars} 字 / 约 ${l.tokens} Tokens (${l.sharePercent}%)"></div>`
      )
      .join('');
  }

  gridEl.innerHTML = report.layers
    .map((l) => {
      const color = LAYER_BAR_COLORS[l.key] || 'var(--ns-text-muted)';
      return `
        <div class="ns-inspector-layer-item">
          <div style="display:flex; align-items:center; gap:7px; min-width:0;">
            <span class="ns-dot" style="background:${l.chars > 0 ? color : 'rgba(255,255,255,0.12)'};"></span>
            <span style="color:${l.chars > 0 ? 'var(--ns-text-main)' : 'var(--ns-text-muted)'}; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(
        l.label
      )}</span>
          </div>
          <span style="color:var(--ns-text-secondary); white-space:nowrap;">
            ${l.chars > 0 ? `${l.chars.toLocaleString('zh-CN')} 字 (${l.sharePercent}%)` : '未启用'}
          </span>
        </div>
      `;
    })
    .join('');

  if (recallCountEl && recallListEl) {
    const recalled = report.recalledChapters || [];
    recallCountEl.textContent =
      settings.enableEpisodicRecall === false
        ? '已关闭跨卷唤醒'
        : recalled.length > 0
        ? `本轮自动唤醒 ${recalled.length} 章早期高相关明细`
        : '本轮无需额外跨卷唤醒（相关章节已在近期窗口内或尚无早期归档章匹配）';

    recallListEl.innerHTML = recalled.length
      ? recalled
          .map(
            (r) => `
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; background:var(--ns-bg-input); border:1px solid var(--ns-border); border-radius:4px; padding:6px 10px;">
            <div>
              <strong style="color:var(--ns-text-main);">${escapeHtml(r.volumeTitle ? `${r.volumeTitle} · ` : '')}${escapeHtml(
              r.title
            )}</strong>
              <span style="color:var(--ns-text-secondary); margin-left:6px;">命中要素：${escapeHtml(
                r.matchedTerms.join('、')
              )}</span>
            </div>
            <button class="ns-text-link ns-insp-jump-ch" type="button" data-chid="${escapeHtml(r.id)}">查看该章</button>
          </div>
        `
          )
          .join('')
      : `<div style="color:var(--ns-text-muted);">当你的作品跨入第二卷及以后（或超过近期摘要携带上限），只要本章细纲、指令或推进伏笔中提到早年人物、器物或事件，系统会自动从全部历史章节摘要中精准召回最相关的早期章节。</div>`;

    recallListEl.querySelectorAll('.ns-insp-jump-ch').forEach((btn) => {
      btn.addEventListener('click', () => {
        switchActiveChapter(btn.dataset.chid);
        closeCenterModal();
      });
    });
  }

  // 子视图 B：世界书条目诊断与强挂 / 屏蔽切换
  if (wiSumEl && wiListEl) {
    const wiRep = report.wiReport || { includedCount: 0, pinnedCount: 0, mutedCount: 0, diagnostics: [] };
    wiSumEl.textContent = `本轮实际注入 ${wiRep.includedCount} 条（约 ${formatWordCount(
      wiRep.usedChars || 0
    )}） · 手动强挂 ${wiRep.pinnedCount} 条 · 手动屏蔽 ${wiRep.mutedCount} 条`;

    if (!wiRep.diagnostics.length) {
      wiListEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:22px; text-align:center; border:1px dashed var(--ns-border); border-radius:6px;">当前小说尚未关联非空的酒馆世界书。可在「世界书同步」标签页绑定或从章节提取创建设定条目。</div>`;
    } else {
      wiListEl.innerHTML = wiRep.diagnostics
        .map((d) => {
          const pillClass =
            d.overrideMode === 'pinned'
              ? 'ns-pill-gold'
              : d.overrideMode === 'muted'
              ? 'ns-pill-danger'
              : d.included
              ? 'ns-pill-success'
              : 'ns-pill-muted';
          return `
            <div class="ns-wi-diag-row ${d.included ? 'ns-wi-included' : ''}">
              <div style="display:flex; flex-direction:column; gap:2px; min-width:0; flex:1;">
                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                  <strong style="color:var(--ns-text-main);">${escapeHtml(d.title)}</strong>
                  <span class="ns-pill-tag">${escapeHtml(d.sourceName)}</span>
                  <span class="ns-pill-tag ${pillClass}">${escapeHtml(d.reasonLabel)}</span>
                  <span style="font-size:11px; color:var(--ns-text-muted);">${d.charCount} 字</span>
                </div>
                <div style="font-size:11px; color:var(--ns-text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">
                  ${d.keys.length ? `触发词：${escapeHtml(d.keys.slice(0, 6).join(' / '))}` : '无关键词'}${
            d.preview ? ` — ${escapeHtml(d.preview)}` : ''
          }
                </div>
              </div>
              <div class="ns-mini-seg" data-wistable="${escapeHtml(d.stableId)}">
                <button type="button" class="ns-mini-seg-btn ${
                  d.overrideMode === 'auto' ? 'ns-active-auto' : ''
                }" data-wimode="auto">自动</button>
                <button type="button" class="ns-mini-seg-btn ${
                  d.overrideMode === 'pinned' ? 'ns-active-pin' : ''
                }" data-wimode="pinned" title="无论本章是否出现触发词，强制常驻注入上下文">强挂</button>
                <button type="button" class="ns-mini-seg-btn ${
                  d.overrideMode === 'muted' ? 'ns-active-mute' : ''
                }" data-wimode="muted" title="即便命中关键词或常驻，也暂时屏蔽不注入">屏蔽</button>
              </div>
            </div>
          `;
        })
        .join('');

      wiListEl.querySelectorAll('.ns-mini-seg-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const wrap = btn.closest('[data-wistable]');
          const stableId = wrap?.dataset?.wistable;
          const nextMode = btn.dataset.wimode;
          if (!stableId) return;

          book.wiOverrides = normalizeWIOverrides(book.wiOverrides);
          const pinSet = new Set(book.wiOverrides.pinnedIds);
          const muteSet = new Set(book.wiOverrides.mutedIds);
          pinSet.delete(stableId);
          muteSet.delete(stableId);
          if (nextMode === 'pinned') pinSet.add(stableId);
          if (nextMode === 'muted') muteSet.add(stableId);

          book.wiOverrides = { pinnedIds: [...pinSet], mutedIds: [...muteSet] };
          saveCurrentBookDebounced();
          await renderContextInspectorPane();
          updateTopNavStatusIndicators(book, chapter);
        });
      });
    }
  }

  // 子视图 C：最终发送消息栈全文预览
  if (msgListEl) {
    msgListEl.innerHTML = report.messages
      .map((m, i) => {
        const roleUpper = String(m.role || 'user').toUpperCase();
        const roleClass =
          m.role === 'assistant' ? 'ns-pill-gold' : m.role === 'system' ? 'ns-pill-accent' : '';
        const cCount = countWords(m.content || '');
        const tCount = estimateTokens(m.content || '');
        return `
          <div class="ns-msg-stack-card">
            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
              <div style="display:flex; align-items:center; gap:6px;">
                <span style="font-size:12px; font-weight:600; color:var(--ns-text-main);">#${i + 1}</span>
                <span class="ns-pill-tag ${roleClass}">${escapeHtml(roleUpper)}</span>
              </div>
              <span style="font-size:11px; color:var(--ns-text-muted); font-variant-numeric:tabular-nums;">${cCount.toLocaleString(
                'zh-CN'
              )} 字 · 约 ${tCount.toLocaleString('zh-CN')} Tokens</span>
            </div>
            <pre class="ns-msg-stack-pre">${escapeHtml(m.content || '')}</pre>
          </div>
        `;
      })
      .join('');
  }
}

/* ---------------- 左侧栏全书全文毫秒级搜索与精准偏移跳转 (v2.0.0) ---------------- */

function buildProfileSelectOptionsHtml(profiles, selectedId = '', defaultLabel = '跟随酒馆当前主界面连接') {
  const opts = [`<option value="" ${!selectedId ? 'selected' : ''}>${escapeHtml(defaultLabel)}</option>`];
  let matched = !selectedId;

  for (const p of profiles) {
    const isSel = p.id === selectedId;
    if (isSel) matched = true;
    opts.push(`<option value="${escapeHtml(p.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(p.displayLabel)}</option>`);
  }

  if (!matched && selectedId) {
    opts.push(`<option value="${escapeHtml(selectedId)}" selected>已失效配置档 (${escapeHtml(selectedId.slice(0, 8))})</option>`);
  }
  return opts.join('');
}

export function updateRouterBadgeUI() {
  const dotEl = document.getElementById('ns-router-dot');
  if (!dotEl) return;
  const ctx = getSTContext();
  const settings = getSettings();
  const proseRoute = describeTaskRoute(ctx, settings, 'continue');
  const utilRoute = describeTaskRoute(ctx, settings, 'summary');
  dotEl.className = proseRoute.mode === 'main' && utilRoute.mode === 'main' ? 'ns-dot' : 'ns-dot ns-dot-active';
}
export function refreshSettingsProfileDropdowns() {
  const ctx = getSTContext();
  const settings = getSettings();
  const profiles = listConnectionProfiles(ctx);

  const proseSel = document.getElementById('ns-setting-prose-profile');
  const utilSel = document.getElementById('ns-setting-utility-profile');
  if (proseSel) proseSel.innerHTML = buildProfileSelectOptionsHtml(profiles, settings.proseProfileId);
  if (utilSel) utilSel.innerHTML = buildProfileSelectOptionsHtml(profiles, settings.utilityProfileId);
  updateRouterBadgeUI();
}

export function renderRouterModalFields() {
  const ctx = getSTContext();
  const settings = getSettings();
  const cmAvailable = isConnectionManagerAvailable(ctx);
  const profiles = listConnectionProfiles(ctx);

  const statusSpan = document.getElementById('ns-router-cm-status');
  if (statusSpan) {
    if (!cmAvailable) {
      statusSpan.textContent = '未检测到酒馆 Connection Manager 服务（需 SillyTavern 1.12.14 及以上版本且启用内置 Connection Manager 扩展）';
      statusSpan.style.color = '#e58380';
    } else if (!profiles.length) {
      statusSpan.textContent = 'Connection Manager 已就绪，但尚未在酒馆 API 面板保存任何连接配置档（当前默认跟随主连接）';
      statusSpan.style.color = 'var(--ns-gold)';
    } else {
      statusSpan.textContent = `已连接酒馆 Connection Manager，共读取到 ${profiles.length} 个模型配置档`;
      statusSpan.style.color = '#86d9ab';
    }
  }

  const proseSel = document.getElementById('ns-router-prose-select');
  const utilSel = document.getElementById('ns-router-util-select');
  const proseTok = document.getElementById('ns-router-prose-tokens');
  const utilTok = document.getElementById('ns-router-util-tokens');
  const presetCb = document.getElementById('ns-router-include-preset-cb');
  const strictCb = document.getElementById('ns-router-strict-cb');
  const overridesGrid = document.getElementById('ns-router-overrides-grid');

  if (proseSel) proseSel.innerHTML = buildProfileSelectOptionsHtml(profiles, settings.proseProfileId);
  if (utilSel) utilSel.innerHTML = buildProfileSelectOptionsHtml(profiles, settings.utilityProfileId);
  if (proseTok) proseTok.value = settings.proseMaxTokens || 4096;
  if (utilTok) utilTok.value = settings.utilityMaxTokens || 2048;
  if (presetCb) presetCb.checked = settings.cmIncludePreset !== false;
  if (strictCb) strictCb.checked = Boolean(settings.strictProfileRouting);

  if (overridesGrid) {
    overridesGrid.innerHTML = Object.entries(TASK_META)
      .map(([taskKey, info]) => {
        const curVal = settings.taskProfileOverrides?.[taskKey] || '__INHERIT__';
        const inheritLabel = info.channel === 'prose' ? '继承 [正文创作主通道]' : '继承 [后台分析副通道]';
        const opts = [
          `<option value="__INHERIT__" ${curVal === '__INHERIT__' ? 'selected' : ''}>${inheritLabel}</option>`,
          `<option value="__MAIN_API__" ${curVal === '__MAIN_API__' ? 'selected' : ''}>强制使用酒馆主连接</option>`,
          ...profiles.map(
            (p) => `<option value="${escapeHtml(p.id)}" ${curVal === p.id ? 'selected' : ''}>${escapeHtml(p.displayLabel)}</option>`
          ),
        ].join('');
        return `
          <div>
            <div class="ns-field-label"><span>${escapeHtml(info.label)}</span></div>
            <select class="ns-select ns-task-override-select" data-task="${escapeHtml(taskKey)}">${opts}</select>
          </div>
        `;
      })
      .join('');

    overridesGrid.querySelectorAll('.ns-task-override-select').forEach((sel) => {
      sel.addEventListener('change', () => {
        const tKey = sel.dataset.task;
        if (sel.value === '__INHERIT__') {
          delete settings.taskProfileOverrides[tKey];
        } else {
          settings.taskProfileOverrides[tKey] = sel.value;
        }
        saveSettings();
        updateRouterBadgeUI();
      });
    });
  }
}

/* ---------------- 界面状态渲染同步 ---------------- */

export function renderThreadsLedgerModal() {
  const book = getCurrentBook();
  if (!Array.isArray(book.plotThreads)) book.plotThreads = [];

  const listEl = document.getElementById('ns-threads-list');
  const statsEl = document.getElementById('ns-threads-stats-text');
  const filterSel = document.getElementById('ns-threads-filter-select');
  if (!listEl) return;

  const filter = filterSel?.value || runtimeState.threadsFilter || 'active_all';
  runtimeState.threadsFilter = filter;

  const activeTotal = book.plotThreads.filter((t) => t.status === 'active' || t.status === 'progressed').length;
  const advanceTotal = book.plotThreads.filter(
    (t) => (t.status === 'active' || t.status === 'progressed') && t.injectMode === 'advance'
  ).length;
  const resolvedTotal = book.plotThreads.filter((t) => t.status === 'resolved').length;

  if (statsEl) {
    statsEl.textContent = `未完结 ${activeTotal} 条（本章推进 ${advanceTotal} 条） · 已回收 ${resolvedTotal} 条`;
  }

  const filtered = book.plotThreads.filter((t) => {
    if (filter === 'active_all') return t.status === 'active' || t.status === 'progressed';
    if (filter === 'advance') return (t.status === 'active' || t.status === 'progressed') && t.injectMode === 'advance';
    if (filter === 'resolved') return t.status === 'resolved';
    if (filter === 'dormant') return t.status === 'dormant';
    return true;
  });

  if (!filtered.length) {
    listEl.innerHTML = `<div style="font-size:12.5px; color:var(--ns-text-muted); padding:24px; text-align:center;">当前筛选条件下暂无伏笔或支线记录。</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((t) => {
      const isAdv = (t.status === 'active' || t.status === 'progressed') && t.injectMode === 'advance';
      const isRes = t.status === 'resolved';
      return `
        <div class="ns-card ${isAdv ? 'ns-card-gold' : ''} ${isRes ? 'ns-thread-card-resolved' : ''}" data-tid="${escapeHtml(t.id)}">
          <div class="ns-thread-row-grid">
            <div>
              <div class="ns-field-label"><span>类型</span></div>
              <select class="ns-select ns-thr-type" data-tid="${escapeHtml(t.id)}">
                <option value="foreshadow" ${t.type !== 'subplot' ? 'selected' : ''}>伏笔悬念</option>
                <option value="subplot" ${t.type === 'subplot' ? 'selected' : ''}>剧情支线</option>
              </select>
            </div>
            <div>
              <div class="ns-field-label">
                <span>线索标题</span>
                <span style="font-size:11px; color:var(--ns-text-muted);">
                  ${t.plantedChapterTitle ? `初埋：${escapeHtml(t.plantedChapterTitle)}` : ''}
                  ${t.resolvedChapterTitle ? ` · 回收：${escapeHtml(t.resolvedChapterTitle)}` : ''}
                </span>
              </div>
              <input class="ns-input ns-thr-title" type="text" data-tid="${escapeHtml(t.id)}" value="${escapeHtml(t.title)}" />
            </div>
            <div>
              <div class="ns-field-label"><span>当前状态</span></div>
              <select class="ns-select ns-thr-status" data-tid="${escapeHtml(t.id)}">
                <option value="active" ${t.status === 'active' ? 'selected' : ''}>活跃未回收</option>
                <option value="progressed" ${t.status === 'progressed' ? 'selected' : ''}>近期有进展</option>
                <option value="dormant" ${t.status === 'dormant' ? 'selected' : ''}>暂缓雪藏</option>
                <option value="resolved" ${t.status === 'resolved' ? 'selected' : ''}>已回收完结</option>
              </select>
            </div>
            <div>
              <div class="ns-field-label">
                <span>注入策略</span>
                <button class="ns-text-link ns-thr-del" type="button" data-tid="${escapeHtml(t.id)}" style="color:#e58380;">删除</button>
              </div>
              <select class="ns-select ns-thr-mode" data-tid="${escapeHtml(t.id)}" ${isRes || t.status === 'dormant' ? 'disabled' : ''}>
                <option value="guard" ${t.injectMode !== 'advance' ? 'selected' : ''}>保温防泄底</option>
                <option value="advance" ${t.injectMode === 'advance' ? 'selected' : ''}>本章重点填坑</option>
              </select>
            </div>
          </div>
          <div>
            <textarea class="ns-textarea ns-thr-note" rows="2" data-tid="${escapeHtml(t.id)}" placeholder="记录伏笔埋设细节或最新剧情进展...">${escapeHtml(t.latestNote || '')}</textarea>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.ns-thr-type').forEach((el) => {
    el.addEventListener('change', () => {
      const t = book.plotThreads.find((x) => x.id === el.dataset.tid);
      if (t) {
        t.type = el.value;
        saveCurrentBookDebounced();
        renderInlineThreadsBar(book);
      }
    });
  });
  listEl.querySelectorAll('.ns-thr-title').forEach((el) => {
    el.addEventListener('input', () => {
      const t = book.plotThreads.find((x) => x.id === el.dataset.tid);
      if (t) {
        t.title = el.value;
        saveCurrentBookDebounced();
        renderInlineThreadsBar(book);
      }
    });
  });
  listEl.querySelectorAll('.ns-thr-status').forEach((el) => {
    el.addEventListener('change', () => {
      const t = book.plotThreads.find((x) => x.id === el.dataset.tid);
      if (t) {
        t.status = el.value;
        if (t.status === 'resolved' && !t.resolvedChapterTitle) {
          t.resolvedChapterTitle = getActiveChapter(book).title;
        }
        saveCurrentBookDebounced();
        renderThreadsLedgerModal();
        renderChapterList(book);
        updateTopNavStatusIndicators(book);
      }
    });
  });
  listEl.querySelectorAll('.ns-thr-mode').forEach((el) => {
    el.addEventListener('change', () => {
      const t = book.plotThreads.find((x) => x.id === el.dataset.tid);
      if (t) {
        t.injectMode = el.value;
        saveCurrentBookDebounced();
        renderThreadsLedgerModal();
        renderInlineThreadsBar(book);
      }
    });
  });
  listEl.querySelectorAll('.ns-thr-note').forEach((el) => {
    el.addEventListener('input', () => {
      const t = book.plotThreads.find((x) => x.id === el.dataset.tid);
      if (t) {
        t.latestNote = el.value;
        saveCurrentBookDebounced();
      }
    });
  });
  listEl.querySelectorAll('.ns-thr-del').forEach((el) => {
    el.addEventListener('click', () => {
      const idx = book.plotThreads.findIndex((x) => x.id === el.dataset.tid);
      if (idx !== -1) {
        book.plotThreads.splice(idx, 1);
        saveCurrentBookDebounced();
        renderThreadsLedgerModal();
        renderChapterList(book);
        updateTopNavStatusIndicators(book);
      }
    });
  });
}

export async function handleRunThreadsAudit(targetChapterId = null, silent = false) {
  if (runtimeState.isGenerating && !silent) return false;
  const book = getCurrentBook();
  const chapter = targetChapterId ? book.chapters.find((c) => c.id === targetChapterId) : getActiveChapter(book);
  if (!chapter) return false;

  if (countWords(chapter.content) < 40) {
    if (!silent) notify('warning', `「${chapter.title}」正文过短（不足 40 字），请先撰写内容后再盘点伏笔`);
    return false;
  }

  const routeInfo = describeTaskRoute(getSTContext(), getSettings(), 'threads');
  if (!silent) {
    setGeneratingUI(true, `[${routeInfo.badgeText}] 正在盘点「${chapter.title}」的伏笔与支线进展...`);
  }
  try {
    if (!silent) await createSafetySnapshotNow(`盘点「${chapter.title}」伏笔前快照`);
    const req = buildThreadsAuditRequest(book, chapter);
    const rawOut = await callTavernLLM(req, 'threads');
    const stats = mergeThreadsAuditIntoBook(book, chapter, rawOut, uid);

    saveCurrentBookDebounced();
    await renderStudioAll();
    if (
      !document.getElementById('ns-center-modal')?.classList.contains('ns-hidden') &&
      runtimeState.activeCenterTab === 'threads'
    ) {
      renderThreadsLedgerModal();
    }

    if (!silent) {
      notify('success', `伏笔盘点完成：新增 ${stats.added} 条，推进 ${stats.progressed} 条，回收 ${stats.resolved} 条`);
    }
    return stats;
  } catch (err) {
    if (!silent) notify('error', `盘点伏笔失败：${err.message}`);
    return null;
  } finally {
    if (!silent) setGeneratingUI(false, '');
  }
}

/* ---------------- 一键「章节收尾」流水线（v2.2.0 优先单次合并请求，失败自动降级双步兜底） ---------------- */

export async function handleOneClickChapterSettle(targetChapterId = null) {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = targetChapterId ? book.chapters.find((c) => c.id === targetChapterId) : getActiveChapter(book);
  if (!chapter) return;

  if (getChapterWordsFast(chapter) < 40) {
    notify('warning', `「${chapter.title}」正文字数不足 40 字，请先完成正文创作再执行章节收尾`);
    return;
  }

  const settings = getSettings();
  const sumRoute = describeTaskRoute(getSTContext(), settings, 'summary');
  const thrRoute = describeTaskRoute(getSTContext(), settings, 'threads');
  const sameUtilityRoute = sumRoute.badgeText === thrRoute.badgeText;

  setGeneratingUI(
    true,
    sameUtilityRoute
      ? `[${sumRoute.badgeText}] 章节收尾：正在一次性提炼「${chapter.title}」摘要并盘点伏笔...`
      : `[${sumRoute.badgeText}] 章节收尾 (1/2)：正在提炼「${chapter.title}」记忆摘要...`
  );
  try {
    await createSafetySnapshotNow(`「${chapter.title}」章节收尾前自动快照`);

    let stats = null;
    if (sameUtilityRoute) {
      try {
        const settleReq = buildChapterSettleRequest(book, chapter, settings.summaryPromptTemplate || '');
        const rawCombined = await callTavernLLM(settleReq, 'summary');
        const parsed = parseChapterSettleResult(rawCombined);
        pushUndoSnapshot(chapter);
        chapter.summary = parsed.summary;
        chapter.updatedAt = Date.now();
        stats = applyParsedThreadsAuditIntoBook(book, chapter, parsed, uid);
      } catch (singlePassErr) {
        console.warn('[NovelStudio] 单次合并章节收尾解析失败，自动回退两步串行收尾:', singlePassErr);
      }
    }

    if (!stats) {
      setGeneratingUI(true, `[${sumRoute.badgeText}] 章节收尾 (1/2)：正在提炼「${chapter.title}」记忆摘要...`);
      const sumReq = buildChapterSummaryRequest(book, chapter);
      const summaryText = await callTavernLLM(sumReq, 'summary');
      if (summaryText) {
        pushUndoSnapshot(chapter);
        chapter.summary = summaryText;
        chapter.updatedAt = Date.now();
      }

      setGeneratingUI(true, `[${thrRoute.badgeText}] 章节收尾 (2/2)：正在盘点本章新埋伏笔与填坑进展...`);
      const thrReq = buildThreadsAuditRequest(book, chapter);
      const thrRaw = await callTavernLLM(thrReq, 'threads');
      stats = mergeThreadsAuditIntoBook(book, chapter, thrRaw, uid);
    }

    saveCurrentBookDebounced();
    runtimeState.showOutline = true;
    await renderStudioAll();
    notify(
      'success',
      `「${chapter.title}」收尾完成：摘要已更新，伏笔新增 ${stats.added} / 推进 ${stats.progressed} / 回收 ${stats.resolved}`
    );
  } catch (err) {
    notify('error', `章节收尾中断：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
  }
}

/* ---------------- 书架与快照面板渲染 ---------------- */

export async function renderBookshelfAndSnapshotsModal() {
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
  if (snapsTitleEl) snapsTitleEl.textContent = `《${current.bookTitle}》历史快照 (${snaps.length} 份)`;

  booksListEl.innerHTML = books
    .map((b) => {
      const meta = summarizeBookMeta(b);
      const isCurrent = meta.bookId === current.bookId;
      return `
        <div class="ns-card ${isCurrent ? 'ns-card-highlight' : ''}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <strong style="font-size:13.5px;">
              《${escapeHtml(meta.bookTitle)}》
              ${isCurrent ? '<span class="ns-pill-tag ns-pill-accent" style="margin-left:4px;">当前编辑</span>' : ''}
            </strong>
            <span style="font-size:11px; color:var(--ns-text-muted);">${formatTime(meta.updatedAt)}</span>
          </div>
          <div style="font-size:12px; color:var(--ns-text-secondary); display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
            <span>${meta.volumeCount} 卷 · ${meta.chapterCount} 章 · ${formatWordCount(meta.totalWords)}</span>
            ${meta.hasVoiceAnchor ? '<span class="ns-pill-tag ns-pill-gold">文风锚点</span>' : ''}
            ${meta.activeThreadCount > 0 ? `<span class="ns-pill-tag">伏笔 ${meta.activeThreadCount}</span>` : ''}
            ${meta.glossaryCount > 0 ? `<span class="ns-pill-tag">词表 ${meta.glossaryCount}</span>` : ''}
            ${meta.linkedWorldBook ? `<span class="ns-pill-tag ns-pill-success">${escapeHtml(meta.linkedWorldBook)}</span>` : ''}
          </div>
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:2px;">
            ${
              isCurrent
                ? ''
                : `<button class="ns-btn ns-btn-primary ns-btn-sm ns-shelf-open-book" type="button" data-bid="${escapeHtml(meta.bookId)}">切换至此书</button>`
            }
            <button class="ns-btn ns-btn-subtle ns-btn-sm ns-shelf-export-book" type="button" data-bid="${escapeHtml(meta.bookId)}">导出 JSON</button>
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
          <div style="display:flex; flex-direction:column; gap:2px; min-width:0;">
            <div style="font-weight:500; color:var(--ns-text-main);">${escapeHtml(s.reason || '历史快照')}</div>
            <div style="color:var(--ns-text-muted); font-size:11px;">${formatTime(s.createdAt)} · ${s.volumeCount || 1}卷 ${s.chapterCount}章 / ${formatWordCount(s.totalWords)}</div>
          </div>
          <div style="display:flex; gap:6px; flex-shrink:0;">
            <button class="ns-btn ns-btn-subtle ns-btn-sm ns-snap-restore-btn" type="button" data-sid="${escapeHtml(s.snapshotId)}">回滚恢复</button>
            <button class="ns-icon-btn ns-snap-del-btn" type="button" data-sid="${escapeHtml(s.snapshotId)}" title="删除此快照">${iconSvg('close', true)}</button>
          </div>
        </div>
      `
        )
        .join('')
    : `<div style="font-size:12px; color:var(--ns-text-muted); padding:12px;">暂无快照，按 Ctrl+S 或点击上方「创建快照」即可备份。</div>`;

  booksListEl.querySelectorAll('.ns-shelf-open-book').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await switchBookFromShelf(btn.dataset.bid);
      await renderBookshelfAndSnapshotsModal();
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
      const targetId = btn.dataset.bid;
      const targetBook = books.find((x) => x.bookId === targetId);
      if (!targetBook) return;
      if (!globalThis.confirm(`确定要从本地书架删除《${targetBook.bookTitle}》及其全部快照吗？`)) return;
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
      await renderBookshelfAndSnapshotsModal();
      await refreshQuickBookSelect();
    });
  });

  snapsListEl.querySelectorAll('.ns-snap-restore-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const snap = await dbGetSnapshot(btn.dataset.sid);
      if (!snap?.payload) return;
      if (!globalThis.confirm(`确定将《${current.bookTitle}》恢复至【${formatTime(snap.createdAt)} · ${snap.reason}】吗？`)) return;
      cancelPendingBookSave();
      await createSafetySnapshotNow('恢复旧快照前的自动保护备份');
      const restored = normalizeBookStructure({ ...snap.payload, bookId: current.bookId });
      runtimeState.currentBook = restored;
      runtimeState.activeChapterId = restored.activeChapterId;
      runtimeState.undoStack = [];
      runtimeState.redoStack = [];
      await dbSaveBook(restored);
      await renderStudioAll();
      await renderBookshelfAndSnapshotsModal();
      notify('success', `已恢复至 ${formatTime(snap.createdAt)} 的快照状态`);
    });
  });
  snapsListEl.querySelectorAll('.ns-snap-del-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await dbDeleteSnapshot(btn.dataset.sid);
      await renderBookshelfAndSnapshotsModal();
    });
  });
}

/* ---------------- 世界书提取与同步面板逻辑 ---------------- */

export async function refreshWITargetBookSelector() {
  const selectEl = document.getElementById('ns-wi-target-select');
  const countSpan = document.getElementById('ns-wi-existing-count');
  if (!selectEl) return;

  const book = getCurrentBook();
  const books = listAvailableWorldBooks();
  const preferred = book.linkedWorldBook || getDefaultBoundWorldName() || books[0] || '';

  if (!books.length) {
    selectEl.innerHTML = `<option value="">（当前酒馆尚无世界书，请在右侧新建）</option>`;
  } else {
    selectEl.innerHTML = books
      .map((name) => `<option value="${escapeHtml(name)}" ${name === preferred ? 'selected' : ''}>${escapeHtml(name)}</option>`)
      .join('');
  }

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
    if (countSpan) countSpan.textContent = `已有 ${entryCount} 条设定`;
  } else if (countSpan) {
    countSpan.textContent = '';
  }
}

async function handleCreateNewWorldBook() {
  const inputEl = document.getElementById('ns-wi-new-book-input');
  const book = getCurrentBook();
  const rawName = (inputEl?.value || '').trim() || `${book.bookTitle || '小说'}设定集`;
  const safeName = rawName.replace(/[\\/:*?"<>|]/g, '_');

  try {
    const existing = await loadWorldBookData(safeName);
    if (existing && existing.entries && Object.keys(existing.entries).length > 0) {
      book.linkedWorldBook = safeName;
      saveCurrentBookDebounced();
      await refreshWITargetBookSelector();
      notify('info', `世界书「${safeName}」已存在，已直接绑定到本书`);
      return;
    }

    await saveWorldBookData(safeName, { entries: {} });
    book.linkedWorldBook = safeName;
    saveCurrentBookDebounced();
    if (inputEl) inputEl.value = '';
    await refreshWITargetBookSelector();
    updateTopNavStatusIndicators(book);
    notify('success', `已创建并绑定世界书「${safeName}」`);
  } catch (err) {
    notify('error', `新建世界书失败：${err.message}`);
  }
}

function renderWICandidatesList() {
  const listEl = document.getElementById('ns-wi-candidates-list');
  const syncBtn = document.getElementById('ns-wi-sync-confirm-btn');
  if (!listEl || !syncBtn) return;

  const candidates = runtimeState.wiCandidates;
  const checkedCount = candidates.filter((c) => c.checked).length;
  syncBtn.disabled = checkedCount === 0 || runtimeState.isGenerating;
  syncBtn.textContent = checkedCount > 0 ? `同步已选 ${checkedCount} 条设定至世界书` : '请勾选要同步的条目';

  if (!candidates.length) {
    listEl.innerHTML = '';
    return;
  }

  listEl.innerHTML = candidates
    .map((item, idx) => {
      const hasMatch = item.matchedUid !== null && item.matchedUid !== undefined;
      return `
        <div class="ns-card ${hasMatch ? 'ns-card-gold' : ''}" data-cidx="${idx}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <label style="display:inline-flex; align-items:center; gap:8px; cursor:pointer; font-weight:600; font-size:13px;">
              <input type="checkbox" class="ns-wi-cand-check" data-cidx="${idx}" ${item.checked ? 'checked' : ''} />
              <span>#${idx + 1} [${escapeHtml(item.category)}] ${escapeHtml(item.name || '未命名设定')}</span>
            </label>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
              ${
                hasMatch
                  ? `<span class="ns-pill-tag ns-pill-gold">匹配已有「${escapeHtml(item.matchedComment)}」</span>
                     <select class="ns-select ns-wi-merge-mode" data-cidx="${idx}" style="width:auto; padding:2px 8px; font-size:12px;">
                       <option value="append" ${item.mergeMode === 'append' ? 'selected' : ''}>追加补充至原条目末尾</option>
                       <option value="overwrite" ${item.mergeMode === 'overwrite' ? 'selected' : ''}>覆盖替换原条目内容</option>
                       <option value="create_new" ${item.mergeMode === 'create_new' ? 'selected' : ''}>仍作为独立新条目新建</option>
                     </select>`
                  : `<span class="ns-pill-tag ns-pill-success">新条目</span>`
              }
              <button class="ns-icon-btn ns-wi-remove-cand" type="button" data-cidx="${idx}" title="移除此候选">${iconSvg('close', true)}</button>
            </div>
          </div>

          <div class="ns-wi-fields-row">
            <div>
              <div class="ns-field-label"><span>分类</span></div>
              <select class="ns-select ns-wi-cand-cat" data-cidx="${idx}">
                ${['角色', '地点', '物品', '设定']
                  .map((cat) => `<option value="${cat}" ${item.category === cat ? 'selected' : ''}>${cat}</option>`)
                  .join('')}
              </select>
            </div>
            <div>
              <div class="ns-field-label"><span>条目名称</span></div>
              <input class="ns-input ns-wi-cand-name" type="text" data-cidx="${idx}" value="${escapeHtml(item.name)}" />
            </div>
            <div>
              <div class="ns-field-label"><span>触发关键词 (逗号分隔)</span></div>
              <input class="ns-input ns-wi-cand-keys" type="text" data-cidx="${idx}" value="${escapeHtml(item.keysText)}" />
            </div>
            <div>
              <div class="ns-field-label"><span>激活方式</span></div>
              <select class="ns-select ns-wi-cand-const" data-cidx="${idx}">
                <option value="keyword" ${!item.constant ? 'selected' : ''}>关键词触发</option>
                <option value="constant" ${item.constant ? 'selected' : ''}>常驻激活</option>
              </select>
            </div>
          </div>

          <div>
            <div class="ns-field-label"><span>设定正文</span></div>
            <textarea class="ns-textarea ns-wi-cand-content" rows="3" data-cidx="${idx}">${escapeHtml(item.content)}</textarea>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.ns-wi-cand-check').forEach((el) => {
    el.addEventListener('change', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.checked = el.checked;
      renderWICandidatesList();
    });
  });
  listEl.querySelectorAll('.ns-wi-merge-mode').forEach((el) => {
    el.addEventListener('change', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.mergeMode = el.value;
    });
  });
  listEl.querySelectorAll('.ns-wi-remove-cand').forEach((el) => {
    el.addEventListener('click', () => {
      runtimeState.wiCandidates.splice(Number(el.dataset.cidx), 1);
      renderWICandidatesList();
    });
  });
  listEl.querySelectorAll('.ns-wi-cand-cat').forEach((el) => {
    el.addEventListener('change', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.category = el.value;
    });
  });
  listEl.querySelectorAll('.ns-wi-cand-name').forEach((el) => {
    el.addEventListener('input', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.name = el.value;
    });
  });
  listEl.querySelectorAll('.ns-wi-cand-keys').forEach((el) => {
    el.addEventListener('input', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.keysText = el.value;
    });
  });
  listEl.querySelectorAll('.ns-wi-cand-const').forEach((el) => {
    el.addEventListener('change', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.constant = el.value === 'constant';
    });
  });
  listEl.querySelectorAll('.ns-wi-cand-content').forEach((el) => {
    el.addEventListener('input', () => {
      const c = runtimeState.wiCandidates[Number(el.dataset.cidx)];
      if (c) c.content = el.value;
    });
  });
}

export async function handleRunWIExtraction() {
  if (runtimeState.isGenerating) return;
  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  if (countWords(chapter.content) < 30) {
    notify('warning', `「${chapter.title}」正文过短（不足 30 字），请先撰写内容`);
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
  if (statusEl) {
    statusEl.textContent = `[${routeInfo.badgeText}] 正在对比目标世界书（${existingEntriesList.length} 条既有设定）并提取新实体...`;
  }
  setGeneratingUI(true, `[${routeInfo.badgeText}] 正在从「${chapter.title}」提取世界书设定...`);

  try {
    const req = buildWIExtractionRequest(book, chapter, existingEntriesList, selectedCats);
    const rawResult = await callTavernLLM(req, 'worldinfo');
    const items = parseRobustLLMJson(rawResult, 'array');

    if (!Array.isArray(items) || !items.length) {
      runtimeState.wiCandidates = [];
      renderWICandidatesList();
      if (statusEl) statusEl.textContent = `分析完成：「${chapter.title}」未发现尚未收录的重要新设定。`;
      notify('info', '本章未检测到需要新增的设定条目');
      return;
    }

    runtimeState.wiCandidates = items.map((raw) => {
      const cat = ['角色', '地点', '物品', '设定'].includes(raw.category) ? raw.category : '设定';
      const cleanName = String(raw.name || '未命名').replace(/^\[.*?\]\s*/, '').trim();
      const rawKeys = Array.isArray(raw.keys)
        ? raw.keys.map((k) => String(k).trim()).filter(Boolean)
        : String(raw.keys || cleanName)
            .split(/[,，]/)
            .map((k) => k.trim())
            .filter(Boolean);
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

    const newCount = runtimeState.wiCandidates.filter((c) => c.matchedUid === null).length;
    const updCount = runtimeState.wiCandidates.length - newCount;
    if (statusEl) {
      statusEl.textContent = `共提取出 ${runtimeState.wiCandidates.length} 条候选设定（新条目 ${newCount} 条，既有补充 ${updCount} 条）：`;
    }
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

export async function handleSyncCandidatesToWorldInfo() {
  const selected = runtimeState.wiCandidates.filter((c) => c.checked && c.content.trim());
  if (!selected.length) {
    notify('warning', '请至少勾选一条非空设定条目');
    return;
  }

  const book = getCurrentBook();
  const chapter = getActiveChapter(book);
  let targetBookName = document.getElementById('ns-wi-target-select')?.value?.trim() || '';

  if (!targetBookName) {
    const autoName = `${book.bookTitle || '小说'}设定集`.replace(/[\\/:*?"<>|]/g, '_');
    await saveWorldBookData(autoName, { entries: {} });
    targetBookName = autoName;
    book.linkedWorldBook = autoName;
    saveCurrentBookDebounced();
  }

  setGeneratingUI(true, `正在写入酒馆世界书「${targetBookName}」...`);
  try {
    let wiData = await loadWorldBookData(targetBookName);
    if (!wiData || typeof wiData !== 'object') wiData = { entries: {} };
    if (!wiData.entries || typeof wiData.entries !== 'object') wiData.entries = {};

    const entriesValues = Object.values(wiData.entries);
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of selected) {
      const parsedKeys = item.keysText
        .split(/[,，]/)
        .map((k) => k.trim())
        .filter(Boolean);
      if (item.name.trim() && !parsedKeys.includes(item.name.trim())) parsedKeys.unshift(item.name.trim());
      const formattedComment = `[${item.category}] ${item.name.trim()}`;

      const targetExisting =
        item.matchedUid !== null && item.mergeMode !== 'create_new'
          ? entriesValues.find((e) => Number(e.uid) === Number(item.matchedUid))
          : null;

      if (targetExisting) {
        const mergedKeys = [
          ...new Set(
            []
              .concat(targetExisting.key || [])
              .flatMap((k) => String(k).split(','))
              .map((k) => k.trim())
              .concat(parsedKeys)
              .filter(Boolean)
          ),
        ];
        targetExisting.key = mergedKeys;
        if (!targetExisting.comment) targetExisting.comment = formattedComment;
        if (item.constant) targetExisting.constant = true;

        if (item.mergeMode === 'overwrite') {
          targetExisting.content = item.content.trim();
        } else {
          const prevContent = String(targetExisting.content || '').trim();
          targetExisting.content = prevContent
            ? `${prevContent}\n【${chapter.title}补充】${item.content.trim()}`
            : item.content.trim();
        }
        updatedCount++;
      } else {
        const newEntry = createStandardWIEntry(targetBookName, wiData);
        newEntry.comment = formattedComment;
        newEntry.key = parsedKeys;
        newEntry.content = item.content.trim();
        newEntry.constant = Boolean(item.constant);
        newEntry.disable = false;
        createdCount++;
      }
    }

    await saveWorldBookData(targetBookName, wiData);
    book.linkedWorldBook = targetBookName;

    // v2.1.0：世界书写入后自动将本次同步的条目登记进本书标准词表，省去二次手动导入
    const touchedComments = new Set(
      selected.map((item) => `[${item.category}] ${item.name.trim()}`)
    );
    const syncedEntriesForGlossary = Object.values(wiData.entries).filter(
      (e) => e && touchedComments.has(String(e.comment || '').trim())
    );
    const { addedCount: glossaryAdded } = seedGlossaryFromWorldInfoEntries(
      book,
      syncedEntriesForGlossary.length ? syncedEntriesForGlossary : Object.values(wiData.entries),
      uid
    );

    saveCurrentBookDebounced();
    runtimeState.wiCandidates = runtimeState.wiCandidates.filter((c) => !c.checked);
    await refreshWITargetBookSelector();
    renderWICandidatesList();
    syncGlossaryTogglesUI();
    updateConsistencySegCounts();
    updateTopNavStatusIndicators(book);
    notify(
      'success',
      `已写入世界书「${targetBookName}」：新建 ${createdCount} 条，更新 ${updatedCount} 条${
        glossaryAdded > 0 ? `（已自动登记 ${glossaryAdded} 条至标准词表）` : ''
      }`
    );
  } catch (err) {
    notify('error', `写入世界书失败：${err.message}`);
  } finally {
    setGeneratingUI(false, '');
    renderWICandidatesList();
  }
}

/* ---------------- 双层记忆金字塔面板渲染 ---------------- */

export function renderMemoryTimelineModal() {
  const book = getCurrentBook();
  const activeCh = getActiveChapter(book);
  const volListEl = document.getElementById('ns-volume-memory-list');
  const chListEl = document.getElementById('ns-memory-timeline-list');
  const statsEl = document.getElementById('ns-memory-modal-stats');
  if (!volListEl || !chListEl || !statsEl) return;

  const chaptersByVol = new Map();
  for (const ch of book.chapters) {
    let arr = chaptersByVol.get(ch.volumeId);
    if (!arr) {
      arr = [];
      chaptersByVol.set(ch.volumeId, arr);
    }
    arr.push(ch);
  }

  volListEl.innerHTML = book.volumes
    .map((vol, vIdx) => {
      const volChs = chaptersByVol.get(vol.id) || [];
      const volWords = volChs.reduce((s, c) => s + getChapterWordsFast(c), 0);
      const sumChs = volChs.filter((c) => c.summary?.trim()).length;
      return `
        <div class="ns-card" data-vid="${escapeHtml(vol.id)}">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
            <strong style="font-size:13px;">
              ${vIdx + 1}. ${escapeHtml(vol.title)}
              <span style="font-weight:400; color:var(--ns-text-muted);">(${volChs.length} 章 / ${formatWordCount(volWords)} · 已摘要 ${sumChs}/${volChs.length})</span>
            </strong>
            <div style="display:flex; align-items:center; gap:10px; flex-wrap:wrap;">
              <label class="ns-inline-check" style="font-size:12px;">
                <input type="checkbox" class="ns-vol-archive-toggle" data-vid="${escapeHtml(vol.id)}" ${vol.archivedInPrompt ? 'checked' : ''} />
                <span>启用卷归档折叠</span>
              </label>
              <button class="ns-btn ns-btn-subtle ns-btn-sm ns-modal-gen-vol-sum" type="button" data-vid="${escapeHtml(vol.id)}">
                ${vol.volumeSummary?.trim() ? '重新合成卷归档' : '合成本卷归档'}
              </button>
            </div>
          </div>
          <textarea class="ns-textarea ns-modal-vol-textarea" data-vid="${escapeHtml(vol.id)}" rows="3" placeholder="尚未生成本卷宏观归档记忆...">${escapeHtml(vol.volumeSummary || '')}</textarea>
        </div>
      `;
    })
    .join('');

  volListEl.querySelectorAll('.ns-vol-archive-toggle').forEach((cb) => {
    cb.addEventListener('change', () => {
      const vol = book.volumes.find((v) => v.id === cb.dataset.vid);
      if (vol) {
        vol.archivedInPrompt = cb.checked;
        saveCurrentBookDebounced();
        updateTopNavStatusIndicators(book);
      }
    });
  });
  volListEl.querySelectorAll('.ns-modal-vol-textarea').forEach((ta) => {
    ta.addEventListener('input', () => {
      const vol = book.volumes.find((v) => v.id === ta.dataset.vid);
      if (vol) {
        vol.volumeSummary = ta.value;
        saveCurrentBookDebounced();
        scheduleTopNavRefresh(180);
      }
    });
  });
  volListEl.querySelectorAll('.ns-modal-gen-vol-sum').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await handleGenerateVolumeSummary(btn.dataset.vid);
      renderMemoryTimelineModal();
    });
  });

  const summarizedCount = book.chapters.filter((c) => c.summary?.trim()).length;
  const unsummarizedWithProse = book.chapters.filter(
    (c) => !c.summary?.trim() && getChapterWordsFast(c) >= 50
  ).length;
  statsEl.textContent = `第二层：各章明细摘要（已摘要 ${summarizedCount}/${book.chapters.length} 章 · 待提炼 ${unsummarizedWithProse} 章）`;

  // 按分卷折叠渲染章节明细摘要，避免百章超长篇一次挂载数百个 textarea
  const openAllVols = book.chapters.length <= 30;
  let globalIdx = 0;
  chListEl.innerHTML = book.volumes
    .map((vol) => {
      const volChs = chaptersByVol.get(vol.id) || [];
      if (!volChs.length) return '';
      const sumInVol = volChs.filter((c) => c.summary?.trim()).length;
      const shouldOpen = openAllVols || vol.id === activeCh?.volumeId;
      const cardsHtml = volChs
        .map((ch) => {
          globalIdx++;
          return `
            <div class="ns-card" data-mem-chid="${escapeHtml(ch.id)}">
              <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap;">
                <strong style="font-size:13px;">
                  ${globalIdx}. ${escapeHtml(ch.title)}
                  <span style="font-weight:400; color:var(--ns-text-muted);">(${getChapterWordsFast(ch).toLocaleString('zh-CN')} 字)</span>
                </strong>
                <button class="ns-btn ns-btn-subtle ns-btn-sm ns-modal-single-sum-btn" type="button" data-chid="${escapeHtml(ch.id)}">
                  ${ch.summary?.trim() ? '重新提炼' : '生成摘要'}
                </button>
              </div>
              <textarea class="ns-textarea ns-modal-sum-textarea" data-chid="${escapeHtml(ch.id)}" rows="2" placeholder="暂无本章明细摘要...">${escapeHtml(ch.summary || '')}</textarea>
            </div>
          `;
        })
        .join('');
      return `
        <details class="ns-mem-vol-details" ${shouldOpen ? 'open' : ''}>
          <summary class="ns-mem-vol-summary">
            <span>${escapeHtml(vol.title)}</span>
            <span style="font-size:11.5px; color:var(--ns-text-muted);">共 ${volChs.length} 章 · 已摘要 ${sumInVol}/${volChs.length}</span>
          </summary>
          <div class="ns-mem-vol-body">${cardsHtml}</div>
        </details>
      `;
    })
    .join('');

  chListEl.querySelectorAll('.ns-modal-sum-textarea').forEach((ta) => {
    ta.addEventListener('input', () => {
      const target = book.chapters.find((c) => c.id === ta.dataset.chid);
      if (target) {
        target.summary = ta.value;
        saveCurrentBookDebounced();
        if (target.id === getActiveChapter(book).id) {
          const mainSumEl = document.getElementById('ns-chapter-summary');
          if (mainSumEl) mainSumEl.value = ta.value;
        }
        patchActiveChapterListMeta(book, target);
        scheduleTopNavRefresh(180);
      }
    });
  });
  chListEl.querySelectorAll('.ns-modal-single-sum-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await handleGenerateChapterSummary(btn.dataset.chid);
      renderMemoryTimelineModal();
    });
  });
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
    `<option value="__NEW_VOL__">+ 自动新建分卷存放</option>`,
  ].join('');
}

function clearImportWorkspaceBuffer() {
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
        const vCount = Array.isArray(parsed.volumes) ? parsed.volumes.length : 1;
        summaryEl.textContent = `识别到工作台工程备份：《${parsed.bookTitle || '未命名'}》，共 ${vCount} 卷 ${parsed.chapters.length} 章 / ${formatWordCount(total)}`;
        listEl.innerHTML = parsed.chapters
          .slice(0, 30)
          .map((c, i) => `<div>${i + 1}. ${escapeHtml(c.title)}（${countWords(c.content)} 字）</div>`)
          .join('');
        return parsed;
      }
    } catch {
      // 普通文本继续分章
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
    clearImportWorkspaceBuffer();
    closeCenterModal();
    notify('success', `已导入小说工程《${importedBook.bookTitle}》`);
    return;
  }

  if (!Array.isArray(previewResult) || !previewResult.length) {
    notify('warning', '没有可导入的有效文本内容');
    return;
  }

  const fileInput = document.getElementById('ns-import-file-input');
  const fileName = (runtimeState.importFileName || fileInput?.files?.[0]?.name || '').replace(
    /\.(txt|md|markdown|json)$/i,
    ''
  );

  if (asNewBookOnShelf) {
    const newBook = createDefaultBook(fileName || '导入小说', getDefaultBoundWorldName());
    const volId = newBook.volumes[0].id;
    newBook.chapters = previewResult.map((c, i) => createEmptyChapter(i + 1, c, volId));
    newBook.activeChapterId = newBook.chapters[0].id;
    recomputeBookWordCache(newBook);
    await dbSaveBook(newBook);
    await dbCreateSnapshot(newBook, '长文导入建书快照', getSettings().maxSnapshotsPerBook);
    await switchBookFromShelf(newBook.bookId);
    clearImportWorkspaceBuffer();
    closeCenterModal();
    notify('success', `已作为新书《${newBook.bookTitle}》上架（共 ${newBook.chapters.length} 章）`);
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
  saveCurrentBookDebounced();
  clearImportWorkspaceBuffer();
  closeCenterModal();
  await renderStudioAll();
  notify('success', `已导入 ${assigned.length} 章至当前小说`);
}

function refreshExportPreview() {
  const book = getCurrentBook();
  const format = document.getElementById('ns-export-format')?.value || 'txt';
  const scope = document.getElementById('ns-export-scope')?.value || 'all';
  const indentParagraphs = Boolean(document.getElementById('ns-export-indent')?.checked);
  const includeOutlines = Boolean(document.getElementById('ns-export-outlines')?.checked);
  const includeSummaries = Boolean(document.getElementById('ns-export-summaries')?.checked);

  const output = formatNovelExport(book, {
    format,
    scope,
    indentParagraphs,
    includeOutlines,
    includeSummaries,
  });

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
  if (
    !document.getElementById('ns-center-modal')?.classList.contains('ns-hidden') &&
    runtimeState.activeCenterTab === 'shelf'
  ) {
    await renderBookshelfAndSnapshotsModal();
  }
}

export function bindCenterModalEvents() {
  document.getElementById('ns-close-center-btn')?.addEventListener('click', closeCenterModal);
  let backdropMouseDown = false;
  const modalBackdrop = document.getElementById('ns-center-modal');
  modalBackdrop?.addEventListener('mousedown', (e) => {
    backdropMouseDown = e.target.id === 'ns-center-modal';
  });
  modalBackdrop?.addEventListener('click', (e) => {
    if (backdropMouseDown && e.target.id === 'ns-center-modal') closeCenterModal();
    backdropMouseDown = false;
  });
  document.querySelectorAll('[data-center-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => openCenterModal(tabBtn.dataset.centerTab));
  });

  // 术语一致性与标准词表面板事件
  bindConsistencyModalEvents();

  // 酒馆预设双段子标签切换（提示词与预填充 vs 正则替换清洗）
  document.getElementById('ns-preset-seg-prompts')?.addEventListener('click', () => switchPresetSubMode('prompts'));
  document.getElementById('ns-preset-seg-regex')?.addEventListener('click', () => switchPresetSubMode('regex'));

  const setPresetBridgeEnabled = (checked) => {
    const settings = getSettings();
    settings.presetBridge.enabled = Boolean(checked);
    if (checked && settings.presetBridge.selectedEntryIds.length === 0) {
      const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
      const { entries } = parsePresetPromptEntries(pData);
      if (entries.length > 0) {
        settings.presetBridge.selectedEntryIds = recommendWritingEntryIds(entries);
      }
    }
    saveSettings();
    syncPresetBridgeTogglesUI();
    updateTopNavStatusIndicators();
    if (
      !document.getElementById('ns-center-modal')?.classList.contains('ns-hidden') &&
      runtimeState.activeCenterTab === 'preset'
    ) {
      renderPresetBridgePane(false);
    }
  };

  const setPresetRegexEnabled = (checked) => {
    const ctx = getSTContext();
    const settings = getSettings();
    settings.presetBridge.regexEnabled = Boolean(checked);
    if (checked && settings.presetBridge.selectedRegexIds.length === 0) {
      const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
      const scripts = parsePresetRegexScripts(pData, ctx, settings.presetBridge);
      if (scripts.length > 0) {
        settings.presetBridge.selectedRegexIds = recommendProseRegexIds(scripts);
      }
    }
    saveSettings();
    syncPresetBridgeTogglesUI();
    updateTopNavStatusIndicators();
    if (
      !document.getElementById('ns-center-modal')?.classList.contains('ns-hidden') &&
      runtimeState.activeCenterTab === 'preset'
    ) {
      renderPresetBridgePane(false);
    }
  };

  document.getElementById('ns-preset-enabled-cb')?.addEventListener('change', (e) => setPresetBridgeEnabled(e.target.checked));
  document.getElementById('ns-quick-inject-preset-toggle')?.addEventListener('change', (e) => setPresetBridgeEnabled(e.target.checked));
  document.getElementById('ns-regex-enabled-cb')?.addEventListener('change', (e) => setPresetRegexEnabled(e.target.checked));
  document.getElementById('ns-quick-inject-regex-toggle')?.addEventListener('change', (e) => setPresetRegexEnabled(e.target.checked));

  document.getElementById('ns-regex-include-global-cb')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.presetBridge.includeGlobalTavernRegex = e.target.checked;
    saveSettings();
    renderPresetBridgePane(false);
  });
  document.getElementById('ns-regex-clear-pack-btn')?.addEventListener('click', async () => {
    const settings = getSettings();
    await clearUploadedRegexAsset(settings.presetBridge);
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('info', '已移除导入的独立正则包');
  });

  document.getElementById('ns-preset-refresh-btn')?.addEventListener('click', () => {
    renderPresetBridgePane(false);
    notify('info', '已刷新酒馆预设与正则列表');
  });
  document.getElementById('ns-preset-source-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.presetBridge.sourcePresetName = e.target.value;
    settings.presetBridge.customPrefillOverride = null;
    runtimeState.expandedPresetIds.clear();
    runtimeState.expandedRegexIds.clear();
    saveSettings();
    renderPresetBridgePane(true);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-sysmode-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.presetBridge.systemPromptMode = e.target.value === 'append' ? 'append' : 'replace_base';
    saveSettings();
    updateTopNavStatusIndicators();
  });

  document.getElementById('ns-preset-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const check = validateImportableFile(file, 'json');
    if (!check.ok) {
      notify('warning', check.reason);
      e.target.value = '';
      return;
    }
    try {
      const rawText = await decodeFileSmart(file);
      const parsed = JSON.parse(rawText);
      const baseName = file.name.replace(/\.json$/i, '');
      const settings = getSettings();

      const standaloneRegexList = extractStandaloneRegexArrayFromJson(parsed);
      if (standaloneRegexList) {
        await saveUploadedRegexAsset(settings.presetBridge, baseName, standaloneRegexList);
        const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
        const allScripts = parsePresetRegexScripts(pData, getSTContext(), settings.presetBridge);
        settings.presetBridge.selectedRegexIds = recommendProseRegexIds(allScripts);
        settings.presetBridge.regexEnabled = true;
        runtimeState.expandedRegexIds.clear();
        saveSettings();
        switchPresetSubMode('regex');
        renderPresetBridgePane(false);
        updateTopNavStatusIndicators();
        notify('success', `已导入正则包「${baseName}」（共 ${standaloneRegexList.length} 条规则，已外置存入本地数据库）并启用正文自动清洗`);
        return;
      }

      if (parsed && Array.isArray(parsed.prompts)) {
        await saveUploadedPresetAsset(settings.presetBridge, baseName, parsed);
        settings.presetBridge.sourcePresetName = PRESET_SOURCE_UPLOADED;
        settings.presetBridge.customPrefillOverride = null;

        const { entries } = parsePresetPromptEntries(parsed);
        settings.presetBridge.selectedEntryIds = recommendWritingEntryIds(entries);
        settings.presetBridge.enabled = settings.presetBridge.selectedEntryIds.length > 0;

        const scripts = parsePresetRegexScripts(parsed, getSTContext(), settings.presetBridge);
        const recRx = recommendProseRegexIds(scripts);
        if (recRx.length > 0) {
          settings.presetBridge.selectedRegexIds = recRx;
          settings.presetBridge.regexEnabled = true;
        }

        runtimeState.expandedPresetIds.clear();
        runtimeState.expandedRegexIds.clear();
        saveSettings();
        renderPresetBridgePane(false);
        updateTopNavStatusIndicators();
        notify(
          'success',
          `已载入预设「${baseName}」（已外置存入本地数据库）：智能预选 ${settings.presetBridge.selectedEntryIds.length} 条提示词${
            recRx.length ? `与 ${recRx.length} 条正文清洗正则` : ''
          }`
        );
        return;
      }

      notify('error', '未在该 JSON 中识别到有效的酒馆预设 prompts 或正则脚本 findRegex 字段');
    } catch (err) {
      notify('error', `解析 JSON 文件失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  document.getElementById('ns-preset-smart-select-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.manualEmptySelection = false;
    const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const { entries } = parsePresetPromptEntries(pData);
    if (!entries.length) return;
    settings.presetBridge.selectedEntryIds = recommendWritingEntryIds(entries);
    settings.presetBridge.enabled = settings.presetBridge.selectedEntryIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('success', `已智能勾选 ${settings.presetBridge.selectedEntryIds.length} 条写作相关提示词`);
  });
  document.getElementById('ns-preset-sync-orig-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.manualEmptySelection = false;
    const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const { entries } = parsePresetPromptEntries(pData);
    if (!entries.length) return;
    settings.presetBridge.selectedEntryIds = entries.filter((e) => e.presetEnabled).map((e) => e.identifier);
    settings.presetBridge.enabled = settings.presetBridge.selectedEntryIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('info', `已同步原启用提示词 ${settings.presetBridge.selectedEntryIds.length} 条`);
  });
  document.getElementById('ns-preset-select-all-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.manualEmptySelection = false;
    const pData = loadTavernPresetData(getSTContext(), settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const { entries } = parsePresetPromptEntries(pData);
    settings.presetBridge.selectedEntryIds = entries.map((e) => e.identifier);
    if (entries.length) settings.presetBridge.enabled = true;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-clear-sel-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.selectedEntryIds = [];
    settings.presetBridge.manualEmptySelection = true;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-prefill-cb')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.presetBridge.useAssistantPrefill = e.target.checked;
    if (e.target.checked) settings.presetBridge.enabled = true;
    saveSettings();
    syncPresetBridgeTogglesUI();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-preset-prefill-input')?.addEventListener('input', (e) => {
    const settings = getSettings();
    settings.presetBridge.customPrefillOverride = e.target.value;
    saveSettings();
  });
  document.getElementById('ns-preset-prefill-reset-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.customPrefillOverride = null;
    saveSettings();
    renderPresetBridgePane(false);
    notify('info', '已恢复为所选预设自带的预填充内容');
  });

  document.getElementById('ns-regex-smart-select-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    const settings = getSettings();
    const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const scripts = parsePresetRegexScripts(pData, ctx, settings.presetBridge);
    if (!scripts.length) return;
    settings.presetBridge.selectedRegexIds = recommendProseRegexIds(scripts);
    settings.presetBridge.regexEnabled = settings.presetBridge.selectedRegexIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('success', `已智能勾选 ${settings.presetBridge.selectedRegexIds.length} 条正文清洗脚本（已避开含 HTML 的气泡美化规则）`);
  });
  document.getElementById('ns-regex-sync-orig-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    const settings = getSettings();
    const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const scripts = parsePresetRegexScripts(pData, ctx, settings.presetBridge);
    if (!scripts.length) return;
    settings.presetBridge.selectedRegexIds = scripts.filter((s) => s.valid && s.presetEnabled).map((s) => s.id);
    settings.presetBridge.regexEnabled = settings.presetBridge.selectedRegexIds.length > 0;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
    notify('info', `已同步原启用的 ${settings.presetBridge.selectedRegexIds.length} 条正则脚本`);
  });
  document.getElementById('ns-regex-select-all-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    const settings = getSettings();
    const pData = loadTavernPresetData(ctx, settings.presetBridge.sourcePresetName, settings.presetBridge, settings, 'continue');
    const scripts = parsePresetRegexScripts(pData, ctx, settings.presetBridge);
    settings.presetBridge.selectedRegexIds = scripts.filter((s) => s.valid).map((s) => s.id);
    if (settings.presetBridge.selectedRegexIds.length) settings.presetBridge.regexEnabled = true;
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-regex-clear-sel-btn')?.addEventListener('click', () => {
    const settings = getSettings();
    settings.presetBridge.selectedRegexIds = [];
    saveSettings();
    renderPresetBridgePane(false);
    updateTopNavStatusIndicators();
  });

  document.getElementById('ns-regex-clean-chapter-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    if (!ch.content?.trim()) {
      notify('warning', '当前章节正文为空');
      return;
    }
    const settings = getSettings();
    if (!settings.presetBridge.selectedRegexIds.length) {
      notify('warning', '请先在列表中勾选至少一条要执行的正则脚本');
      return;
    }
    const res = applyBorrowedRegexScripts({
      text: ch.content,
      ctx: getSTContext(),
      settings,
      book,
      taskType: 'manual_prose',
      forceRun: true,
    });
    if (res.hitCount === 0 || res.text === ch.content.trim()) {
      notify('info', `已扫描 ${res.appliedCount} 条正则，当前章节未发现需替换匹配的片段`);
      return;
    }
    pushUndoSnapshot(ch);
    ch.content = res.text;
    ch.updatedAt = Date.now();
    recomputeBookWordCache(book);
    saveCurrentBookDebounced();
    await renderStudioAll();
    notify('success', `已完成当前章清洗（命中 ${res.hitCount} 条规则，可随时点击顶栏撤销回退）`);
  });

  document.getElementById('ns-regex-test-load-cur-btn')?.addEventListener('click', () => {
    const ch = getActiveChapter();
    const sample = String(ch.content || '').trim().slice(-1500);
    const inTa = document.getElementById('ns-regex-test-input');
    if (!sample) {
      notify('warning', '当前章节尚无正文可采样，请直接在左侧输入框粘贴待测文字');
      return;
    }
    if (inTa) inTa.value = sample;
  });
  document.getElementById('ns-regex-test-run-btn')?.addEventListener('click', () => {
    const inTa = document.getElementById('ns-regex-test-input');
    const outTa = document.getElementById('ns-regex-test-output');
    const reportEl = document.getElementById('ns-regex-test-report');
    const sample = inTa?.value || '';
    if (!sample.trim()) {
      notify('warning', '请先输入或采样一段待测试的文本');
      return;
    }
    const res = applyBorrowedRegexScripts({
      text: sample,
      ctx: getSTContext(),
      settings: getSettings(),
      book: getCurrentBook(),
      taskType: 'manual_prose',
      forceRun: true,
    });
    if (outTa) outTa.value = res.text;
    if (reportEl) {
      reportEl.textContent =
        res.appliedCount === 0
          ? '当前尚未勾选任何正则脚本'
          : res.hitCount > 0
          ? `共运行 ${res.appliedCount} 条脚本，命中 ${res.hitCount} 条（${res.hitNames.slice(0, 4).join('、')}）`
          : `共运行 ${res.appliedCount} 条脚本，未命中任何需替换内容`;
    }
  });

  // 书架与快照面板操作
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
    await dbCreateSnapshot(copy, '复制副本初始快照', getSettings().maxSnapshotsPerBook);
    await renderBookshelfAndSnapshotsModal();
    await refreshQuickBookSelect();
    notify('success', `已创建副本《${copy.bookTitle}》`);
  });
  document.getElementById('ns-shelf-bind-chat-btn')?.addEventListener('click', () => {
    const ctx = getSTContext();
    if (!ctx?.chatMetadata) {
      notify('warning', '请先在酒馆中选择一个角色或聊天');
      return;
    }
    const cur = getCurrentBook();
    ctx.chatMetadata.novel_studio_book_id = cur.bookId;
    ctx.saveMetadata?.();
    notify('success', `已将《${cur.bookTitle}》关联至当前聊天存档`);
  });
  document.getElementById('ns-shelf-manual-snap-btn')?.addEventListener('click', async () => {
    await createSafetySnapshotNow('书架面板手动快照');
    await renderBookshelfAndSnapshotsModal();
    notify('success', '快照已保存');
  });

  // 模型路由面板事件
  document.getElementById('ns-router-refresh-btn')?.addEventListener('click', () => {
    renderRouterModalFields();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
    notify('info', '已刷新 Connection Manager 配置档列表');
  });
  document.getElementById('ns-router-prose-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.proseProfileId = e.target.value;
    saveSettings();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-router-util-select')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.utilityProfileId = e.target.value;
    saveSettings();
    refreshSettingsProfileDropdowns();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-router-prose-tokens')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.proseMaxTokens = Math.max(512, Number(e.target.value) || 4096);
    saveSettings();
  });
  document.getElementById('ns-router-util-tokens')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.utilityMaxTokens = Math.max(512, Number(e.target.value) || 2048);
    saveSettings();
  });
  document.getElementById('ns-router-include-preset-cb')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.cmIncludePreset = e.target.checked;
    saveSettings();
  });
  document.getElementById('ns-router-strict-cb')?.addEventListener('change', (e) => {
    const settings = getSettings();
    settings.strictProfileRouting = e.target.checked;
    saveSettings();
  });

  const runChannelPing = async (channelName, selectId) => {
    if (runtimeState.isGenerating) return;
    const profileId = document.getElementById(selectId)?.value || '';
    const label = profileId ? '所选配置档' : '酒馆当前主连接';
    setGeneratingUI(true, `正在测试${channelName}（${label}）连通性...`);
    try {
      const res = await testProfileConnectivity(getSTContext(), getSettings(), profileId);
      notify('success', `${channelName}连通正常（耗时 ${res.elapsedMs}ms）：「${res.reply}」`);
    } catch (err) {
      notify('error', `${channelName}连接失败：${err.message}`);
    } finally {
      setGeneratingUI(false, '');
    }
  };
  document
    .getElementById('ns-router-test-prose-btn')
    ?.addEventListener('click', () => runChannelPing('正文创作主通道', 'ns-router-prose-select'));
  document
    .getElementById('ns-router-test-util-btn')
    ?.addEventListener('click', () => runChannelPing('后台分析副通道', 'ns-router-util-select'));

  // 单轨统一原作文风面板事件 (v2.1.0)
  document.getElementById('ns-voice-enabled-cb')?.addEventListener('change', (e) => {
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.enabled = e.target.checked;
    saveCurrentBookDebounced();
    updateTopNavStatusIndicators(book);
  });
  document.getElementById('ns-voice-sample-cur-btn')?.addEventListener('click', () => {
    const ch = getActiveChapter();
    if (countWords(ch.content) < 80) {
      notify('warning', '当前章节正文字数太少，请先切换到有正文的章节或粘贴外部样章');
      return;
    }
    const sampleSlice = ch.content.trim().slice(0, 4000);
    const sampleTa = document.getElementById('ns-voice-sample-textarea');
    if (sampleTa) sampleTa.value = sampleSlice;
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.sourceSample = sampleSlice;
    saveCurrentBookDebounced();
    notify('info', `已从「${ch.title}」采样 ${countWords(sampleSlice)} 字`);
  });
  document.getElementById('ns-voice-file-input')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const check = validateImportableFile(file, 'novel');
    if (!check.ok) {
      notify('warning', check.reason);
      e.target.value = '';
      return;
    }
    try {
      const decoded = (await decodeFileSmart(file)).trim().slice(0, 6000);
      const sampleTa = document.getElementById('ns-voice-sample-textarea');
      if (sampleTa) sampleTa.value = decoded;
      const book = getCurrentBook();
      if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
      book.voiceProfile.sourceSample = decoded;
      saveCurrentBookDebounced();
      notify('info', `已载入样章文件（截取前 ${countWords(decoded)} 字）`);
    } catch (err) {
      notify('error', `读取样章失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });
  document.getElementById('ns-voice-sample-textarea')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    if (!book.voiceProfile) book.voiceProfile = createDefaultVoiceProfile();
    book.voiceProfile.sourceSample = e.target.value;
    saveCurrentBookDebounced();
  });
  document.getElementById('ns-voice-analysis-textarea')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    syncBookUnifiedStyle(book, e.target.value);
    const sidebarStyleTa = document.getElementById('ns-style-guide');
    if (sidebarStyleTa) sidebarStyleTa.value = e.target.value;
    saveCurrentBookDebounced();
    scheduleTopNavRefresh(180);
  });
  document.getElementById('ns-voice-excerpt-textarea')?.addEventListener('input', (e) => {
    const book = getCurrentBook();
    book.voiceProfile.representativeExcerpt = e.target.value;
    saveCurrentBookDebounced();
    scheduleTopNavRefresh(180);
  });
  document.getElementById('ns-voice-run-extract-btn')?.addEventListener('click', handleRunVoiceExtraction);
  document.getElementById('ns-voice-clear-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    book.voiceProfile = createDefaultVoiceProfile({
      enabled: false,
      styleAnalysis: DEFAULT_BOILERPLATE_STYLE,
    });
    syncBookUnifiedStyle(book, DEFAULT_BOILERPLATE_STYLE);
    saveCurrentBookDebounced();
    populateVoicePaneFields();
    updateTopNavStatusIndicators(book);
    notify('info', '已重置当前书的样章文风锚点为默认基础规范');
  });

  // 伏笔账本弹窗事件
  document.getElementById('ns-threads-filter-select')?.addEventListener('change', renderThreadsLedgerModal);
  document.getElementById('ns-thread-run-audit-btn')?.addEventListener('click', () => handleRunThreadsAudit(null, false));
  document.getElementById('ns-thread-add-manual-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const ch = getActiveChapter(book);
    if (!Array.isArray(book.plotThreads)) book.plotThreads = [];
    book.plotThreads.unshift({
      id: uid('thr'),
      type: 'foreshadow',
      title: '新登记伏笔线索',
      status: 'active',
      injectMode: 'guard',
      plantedChapterId: ch.id,
      plantedChapterTitle: ch.title,
      resolvedChapterTitle: '',
      latestNote: '',
      updatedAt: Date.now(),
    });
    runtimeState.threadsFilter = 'active_all';
    const filterSel = document.getElementById('ns-threads-filter-select');
    if (filterSel) filterSel.value = 'active_all';
    saveCurrentBookDebounced();
    renderThreadsLedgerModal();
    renderChapterList(book);
    updateTopNavStatusIndicators(book, ch);
  });

  // 上下文透视镜事件
  document.getElementById('ns-insp-seg-overview')?.addEventListener('click', () => switchInspectorSubMode('overview'));
  document.getElementById('ns-insp-seg-wi')?.addEventListener('click', () => switchInspectorSubMode('wi'));
  document.getElementById('ns-insp-seg-messages')?.addEventListener('click', () => switchInspectorSubMode('messages'));
  document.getElementById('ns-insp-refresh-btn')?.addEventListener('click', async () => {
    await renderContextInspectorPane();
    notify('info', '已重新核算当前上下文配额与世界书命中状态');
  });
  document.getElementById('ns-insp-copy-all-btn')?.addEventListener('click', async () => {
    const rep = runtimeState.lastInspectorReport || (await computeCurrentInspectorReport());
    const dump = (rep.messages || [])
      .map((m, idx) => `=== #${idx + 1} [${String(m.role || 'user').toUpperCase()}] ===\n${m.content || ''}`)
      .join('\n\n');
    const ok = await copyTextToClipboard(dump);
    if (ok) notify('success', `已复制完整消息栈（共 ${rep.messageCount} 条消息）至剪贴板`);
    else notify('warning', '当前浏览器拦截了剪贴板写入，请在「最终消息栈」视图中手动选中复制');
  });
  document.getElementById('ns-insp-recall-cb')?.addEventListener('change', async (e) => {
    const settings = getSettings();
    settings.enableEpisodicRecall = Boolean(e.target.checked);
    saveSettings();
    const extCb = document.getElementById('ns-setting-enable-episodic-recall');
    if (extCb) extCb.checked = settings.enableEpisodicRecall;
    await renderContextInspectorPane();
    updateTopNavStatusIndicators();
  });
  document.getElementById('ns-insp-wi-reset-overrides-btn')?.addEventListener('click', async () => {
    const book = getCurrentBook();
    book.wiOverrides = { pinnedIds: [], mutedIds: [] };
    saveCurrentBookDebounced();
    await renderContextInspectorPane();
    updateTopNavStatusIndicators(book);
    notify('info', '已将所有世界书条目恢复为自动关键词触发');
  });

  // 世界书同步面板事件
  document.getElementById('ns-wi-target-select')?.addEventListener('change', async (e) => {
    const book = getCurrentBook();
    book.linkedWorldBook = e.target.value;
    saveCurrentBookDebounced();
    updateTopNavStatusIndicators(book);
    await refreshWITargetBookSelector();
  });
  document.getElementById('ns-wi-create-book-btn')?.addEventListener('click', handleCreateNewWorldBook);
  document.getElementById('ns-wi-run-extract-btn')?.addEventListener('click', handleRunWIExtraction);
  document.getElementById('ns-wi-add-manual-btn')?.addEventListener('click', () => {
    runtimeState.wiCandidates.unshift({
      checked: true,
      category: '角色',
      name: '',
      keysText: '',
      constant: false,
      content: '',
      matchedUid: null,
      matchedComment: '',
      mergeMode: 'append',
    });
    renderWICandidatesList();
  });
  document.getElementById('ns-wi-sync-confirm-btn')?.addEventListener('click', handleSyncCandidatesToWorldInfo);

  // 记忆金字塔批量补全事件
  document.getElementById('ns-modal-batch-all-btn')?.addEventListener('click', () => handleBatchGenerateSummaries('all'));
  document.getElementById('ns-batch-prior-summary-btn')?.addEventListener('click', () => handleBatchGenerateSummaries('prior'));

  // 导入与导出面板事件
  document.getElementById('ns-io-seg-import')?.addEventListener('click', () => switchIOSubMode('import'));
  document.getElementById('ns-io-seg-export')?.addEventListener('click', () => switchIOSubMode('export'));

  const loadNovelImportFile = async (file) => {
    if (!file) return;
    const check = validateImportableFile(file, 'novel');
    if (!check.ok) {
      notify('warning', check.reason);
      return;
    }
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

  const importFileInput = document.getElementById('ns-import-file-input');
  const importDropzone = document.getElementById('ns-import-dropzone');
  const openImportPicker = () => {
    if (importFileInput) importFileInput.click();
  };

  document.getElementById('ns-import-pick-file-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openImportPicker();
  });
  importDropzone?.addEventListener('click', (e) => {
    if (e.target === importFileInput) return;
    openImportPicker();
  });
  importDropzone?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openImportPicker();
    }
  });
  importDropzone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    importDropzone.classList.add('ns-drag-over');
  });
  importDropzone?.addEventListener('dragleave', () => {
    importDropzone.classList.remove('ns-drag-over');
  });
  importDropzone?.addEventListener('drop', async (e) => {
    e.preventDefault();
    importDropzone.classList.remove('ns-drag-over');
    const droppedFile = e.dataTransfer?.files?.[0];
    if (droppedFile) await loadNovelImportFile(droppedFile);
  });

  importFileInput?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    try {
      if (file) await loadNovelImportFile(file);
    } finally {
      e.target.value = '';
    }
  });
  let importPreviewDebounceTimer = null;
  const scheduleImportPreview = () => {
    clearTimeout(importPreviewDebounceTimer);
    importPreviewDebounceTimer = setTimeout(() => {
      importPreviewDebounceTimer = null;
      refreshImportPreview();
    }, 220);
  };
  document.getElementById('ns-import-raw-textarea')?.addEventListener('input', (e) => {
    runtimeState.importBufferText = e.target.value;
    if (!e.target.value.trim()) {
      runtimeState.importFileName = '';
      const nameEl = document.getElementById('ns-import-file-name');
      if (nameEl) {
        nameEl.textContent = '未选择文件（点击按钮或将小说文件拖放到此处）';
        nameEl.style.color = '';
      }
    }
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
    if (ok) notify('success', '已复制导出文本到剪贴板');
    else notify('warning', '当前浏览器拦截了剪贴板写入，请直接点击「下载导出文件」或在预览框手动复制');
  });
  document.getElementById('ns-export-download-btn')?.addEventListener('click', () => {
    const book = getCurrentBook();
    const { output, format, scope } = refreshExportPreview();
    const safeBookName = (book.bookTitle || '小说导出').replace(/[\\/:*?"<>|]/g, '_');
    const suffix = scope === 'current' ? `_${getActiveChapter(book).title.replace(/[\\/:*?"<>|]/g, '_')}` : '';
    const mimeMap = {
      txt: 'text/plain;charset=utf-8',
      md: 'text/markdown;charset=utf-8',
      json: 'application/json;charset=utf-8',
    };
    triggerBrowserDownload(`${safeBookName}${suffix}.${format}`, output, mimeMap[format]);
  });
}
