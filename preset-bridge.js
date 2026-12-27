/**
 * SillyTavern - Novel Studio 酒馆对话预设与正则清洗桥接引擎 (preset-bridge.js v2.2.0)
 * 核心职责：
 * 1. 默认优先复用酒馆对话预设（自动识别 Connection Manager 主通道配置档关联的 preset，未绑定时自动跟随主界面激活预设，无可用预设时自动回退内置兜底提示词）；
 * 2. 解析 prompts 与 prompt_order（100001 优先），按 chatHistory 拆分前置/深度/后置四段槽位，开箱自动筛选文风/破限/思维链条目并隐去内置重复系统提示词；
 * 3. 解析并去重预设附带的正则替换脚本，并将本地载入的大体积预设 JSON 与正则包外置存入 IndexedDB assets 仓库，彻底避免膨胀酒馆 settings.json；
 * 4. 严格通道物理隔离：预设提示词、预填充与正则清洗仅作用于正文创作主通道（continue / rewrite），后台结构化 JSON 提取任务 100% 自动隔离。
 */

import { dbSaveAsset, dbGetAsset, dbDeleteAsset } from './db.js';
import { BUILTIN_PRESET_NAME, BUILTIN_PRESET_DATA } from './builtin-preset.js';

const ASSET_KEY_UPLOADED_PRESET = 'preset_bridge_uploaded_preset';
const ASSET_KEY_UPLOADED_REGEX = 'preset_bridge_uploaded_regex';

let runtimeUploadedPresetData = null;
let runtimeUploadedRegexScripts = [];

const CONTEXT_MARKER_IDS = new Set([
  'worldInfoBefore',
  'worldInfoAfter',
  'charDescription',
  'charPersonality',
  'scenario',
  'personaDescription',
  'dialogueExamples',
]);

const BUILTIN_MARKER_IDS = new Set([
  'chatHistory',
  ...CONTEXT_MARKER_IDS,
]);

// SillyTavern regex_placement 枚举常量：1 = USER_INPUT, 2 = AI_OUTPUT
const REGEX_PLACEMENT_USER_INPUT = 1;
const REGEX_PLACEMENT_AI_OUTPUT = 2;

export const PRESET_SOURCE_BUILTIN = '__BUILTIN_DEFAULT__';
export const PRESET_SOURCE_AUTO = '__AUTO_ROUTE__';
export const PRESET_SOURCE_LIVE = '__ACTIVE_LIVE__';
export const PRESET_SOURCE_UPLOADED = '__UPLOADED_JSON__';

export const VALID_POST_PROCESSING_OVERRIDES = Object.freeze([
  '',
  'none',
  'semi',
  'strict',
  'merge',
  'single',
  'semi_tools',
  'strict_tools',
  'merge_tools',
]);

export const DEFAULT_PRESET_BRIDGE_CONFIG = Object.freeze({
  enabled: true,
  sourcePresetName: PRESET_SOURCE_BUILTIN,
  builtinDefaultApplied: true,
  systemPromptMode: 'replace_base',
  selectedEntryIds: [],
  userCustomizedSelection: false,
  manualEmptySelection: false,
  useAssistantPrefill: true,
  customPrefillOverride: null,
  uploadedPresetName: '',
  hasUploadedPreset: false,
  uploadedPresetData: null,
  // 正则替换脚本借用配置
  regexEnabled: false,
  includeGlobalTavernRegex: false,
  selectedRegexIds: [],
  uploadedRegexPackName: '',
  uploadedRegexCount: 0,
  uploadedRegexScripts: [],
  // 高级兼容：发送前触发酒馆 CHAT_COMPLETION_PROMPT_READY 事件钩子
  emitPromptReadyEvent: false,
  // v4.3.0 破甲与 OpenAI 兼容中转深度调优
  autoMatchTailByModel: true,
  postProcessingOverride: '',
  autoEscalateStrictOnRefusal: true,
});

function countPlainChars(text) {
  if (!text) return 0;
  return String(text).replace(/\s+/g, '').length;
}

export function normalizePresetBridgeConfig(raw) {
  const base = raw && typeof raw === 'object' ? raw : {};
  const inlinePreset =
    base.uploadedPresetData && typeof base.uploadedPresetData === 'object' ? base.uploadedPresetData : null;
  const inlineRegexes = Array.isArray(base.uploadedRegexScripts) ? base.uploadedRegexScripts : [];
  const rawPostProc = String(base.postProcessingOverride || '').trim();
  const postProcessingOverride = VALID_POST_PROCESSING_OVERRIDES.includes(rawPostProc) ? rawPostProc : '';
  return {
    enabled: base.enabled !== undefined ? Boolean(base.enabled) : true,
    sourcePresetName: String(base.sourcePresetName || PRESET_SOURCE_BUILTIN),
    builtinDefaultApplied: Boolean(base.builtinDefaultApplied),
    systemPromptMode: base.systemPromptMode === 'append' ? 'append' : 'replace_base',
    selectedEntryIds: Array.isArray(base.selectedEntryIds) ? base.selectedEntryIds.map(String) : [],
    userCustomizedSelection: Boolean(base.userCustomizedSelection),
    manualEmptySelection: Boolean(base.manualEmptySelection),
    useAssistantPrefill: base.useAssistantPrefill !== undefined ? Boolean(base.useAssistantPrefill) : true,
    customPrefillOverride:
      typeof base.customPrefillOverride === 'string' ? base.customPrefillOverride : null,
    uploadedPresetName: String(base.uploadedPresetName || ''),
    hasUploadedPreset: Boolean(base.hasUploadedPreset || inlinePreset),
    uploadedPresetData: inlinePreset,
    regexEnabled: Boolean(base.regexEnabled),
    includeGlobalTavernRegex: Boolean(base.includeGlobalTavernRegex),
    selectedRegexIds: Array.isArray(base.selectedRegexIds) ? base.selectedRegexIds.map(String) : [],
    uploadedRegexPackName: String(base.uploadedRegexPackName || ''),
    uploadedRegexCount:
      typeof base.uploadedRegexCount === 'number' ? base.uploadedRegexCount : inlineRegexes.length,
    uploadedRegexScripts: inlineRegexes,
    emitPromptReadyEvent: Boolean(base.emitPromptReadyEvent),
    autoMatchTailByModel:
      base.autoMatchTailByModel !== undefined ? Boolean(base.autoMatchTailByModel) : true,
    postProcessingOverride,
    autoEscalateStrictOnRefusal:
      base.autoEscalateStrictOnRefusal !== undefined ? Boolean(base.autoEscalateStrictOnRefusal) : true,
  };
}

function getEffectiveUploadedPresetData(cfg) {
  if (cfg?.uploadedPresetData && typeof cfg.uploadedPresetData === 'object') {
    return cfg.uploadedPresetData;
  }
  if (cfg?.hasUploadedPreset && runtimeUploadedPresetData) {
    return runtimeUploadedPresetData;
  }
  return null;
}

export function getEffectiveUploadedRegexScripts(cfg) {
  if (Array.isArray(cfg?.uploadedRegexScripts) && cfg.uploadedRegexScripts.length > 0) {
    return cfg.uploadedRegexScripts;
  }
  if ((cfg?.uploadedRegexCount || 0) > 0 && Array.isArray(runtimeUploadedRegexScripts)) {
    return runtimeUploadedRegexScripts;
  }
  return [];
}

/**
 * 启动水合与平滑外置迁移：
 * 1. 若旧版 extensionSettings 中内联了巨型 uploadedPresetData / uploadedRegexScripts，自动迁入 IndexedDB assets 并清空原内联大字段；
 * 2. 一次性将旧版未手动定制的默认来源（__AUTO_ROUTE__）平滑升级为插件内置默认破甲预设（之后用户可随时自由切回任意酒馆预设）。
 */
export async function hydratePresetAssetsFromDB(settings) {
  if (!settings || typeof settings !== 'object') return false;
  const cfg = normalizePresetBridgeConfig(settings.presetBridge);
  settings.presetBridge = cfg;
  let migrated = false;

  if (cfg.uploadedPresetData && typeof cfg.uploadedPresetData === 'object') {
    runtimeUploadedPresetData = cfg.uploadedPresetData;
    await dbSaveAsset(ASSET_KEY_UPLOADED_PRESET, cfg.uploadedPresetData);
    cfg.hasUploadedPreset = true;
    cfg.uploadedPresetData = null;
    migrated = true;
  } else {
    const storedPreset = await dbGetAsset(ASSET_KEY_UPLOADED_PRESET);
    runtimeUploadedPresetData = storedPreset && typeof storedPreset === 'object' ? storedPreset : null;
    cfg.hasUploadedPreset = Boolean(runtimeUploadedPresetData);
  }

  if (Array.isArray(cfg.uploadedRegexScripts) && cfg.uploadedRegexScripts.length > 0) {
    runtimeUploadedRegexScripts = cfg.uploadedRegexScripts;
    await dbSaveAsset(ASSET_KEY_UPLOADED_REGEX, cfg.uploadedRegexScripts);
    cfg.uploadedRegexCount = cfg.uploadedRegexScripts.length;
    cfg.uploadedRegexScripts = [];
    migrated = true;
  } else {
    const storedRegex = await dbGetAsset(ASSET_KEY_UPLOADED_REGEX);
    runtimeUploadedRegexScripts = Array.isArray(storedRegex) ? storedRegex : [];
    cfg.uploadedRegexCount = runtimeUploadedRegexScripts.length;
  }

  if (!cfg.builtinDefaultApplied) {
    cfg.builtinDefaultApplied = true;
    if (cfg.sourcePresetName === PRESET_SOURCE_AUTO && !cfg.userCustomizedSelection) {
      cfg.sourcePresetName = PRESET_SOURCE_BUILTIN;
      cfg.selectedEntryIds = [];
      cfg.manualEmptySelection = false;
    }
    migrated = true;
  }

  return migrated;
}

export async function saveUploadedPresetAsset(bridgeConfig, presetName, presetData) {
  runtimeUploadedPresetData = presetData && typeof presetData === 'object' ? presetData : null;
  if (runtimeUploadedPresetData) {
    await dbSaveAsset(ASSET_KEY_UPLOADED_PRESET, runtimeUploadedPresetData);
  } else {
    await dbDeleteAsset(ASSET_KEY_UPLOADED_PRESET);
  }
  if (bridgeConfig && typeof bridgeConfig === 'object') {
    bridgeConfig.uploadedPresetName = String(presetName || '');
    bridgeConfig.hasUploadedPreset = Boolean(runtimeUploadedPresetData);
    bridgeConfig.uploadedPresetData = null;
  }
}

export async function saveUploadedRegexAsset(bridgeConfig, packName, scripts) {
  const list = Array.isArray(scripts) ? scripts : [];
  runtimeUploadedRegexScripts = list;
  if (list.length > 0) {
    await dbSaveAsset(ASSET_KEY_UPLOADED_REGEX, list);
  } else {
    await dbDeleteAsset(ASSET_KEY_UPLOADED_REGEX);
  }
  if (bridgeConfig && typeof bridgeConfig === 'object') {
    bridgeConfig.uploadedRegexPackName = String(packName || '');
    bridgeConfig.uploadedRegexCount = list.length;
    bridgeConfig.uploadedRegexScripts = [];
  }
}

export async function clearUploadedRegexAsset(bridgeConfig) {
  runtimeUploadedRegexScripts = [];
  await dbDeleteAsset(ASSET_KEY_UPLOADED_REGEX);
  if (bridgeConfig && typeof bridgeConfig === 'object') {
    bridgeConfig.uploadedRegexPackName = '';
    bridgeConfig.uploadedRegexCount = 0;
    bridgeConfig.uploadedRegexScripts = [];
  }
}

function getOpenAIPresetManager(ctx) {
  if (typeof ctx?.getPresetManager !== 'function') return null;
  try {
    return ctx.getPresetManager('openai') || ctx.getPresetManager() || null;
  } catch {
    try {
      return ctx.getPresetManager() || null;
    } catch {
      return null;
    }
  }
}

function hasAnyEmbeddedRegex(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return Boolean(
    Array.isArray(obj?.extensions?.regex_scripts) ||
      Array.isArray(obj?.extensions?.SPreset?.RegexBinding?.regexes) ||
      Array.isArray(obj?.extensions?.RegexBinding?.regexes) ||
      Array.isArray(obj?.regex_scripts) ||
      Array.isArray(obj?.replacement_macros?.regex_scripts)
  );
}

/**
 * 自动识别正文创作主通道（continue / rewrite）所绑定的 Connection Manager 配置档关联预设名
 */
export function resolveProseRoutePresetName(ctx, settings = null, taskType = 'continue') {
  if (!ctx || !settings) return '';
  const overrides = settings.taskProfileOverrides || {};
  const specific = String(overrides[taskType] || '').trim();
  const isProse = taskType === 'continue' || taskType === 'rewrite' || taskType === 'insert';

  const cmReady = Boolean(
    ctx?.ConnectionManagerRequestService &&
      typeof ctx.ConnectionManagerRequestService.sendRequest === 'function'
  );
  if (!cmReady) return '';

  const rawProfiles = ctx?.extensionSettings?.connectionManager?.profiles;
  if (!Array.isArray(rawProfiles)) return '';

  const candidateIds = [];
  if (specific && specific !== '__INHERIT__') {
    if (specific !== '__MAIN_API__') candidateIds.push(specific);
  } else if (isProse) {
    if (settings.proseProfileId) candidateIds.push(String(settings.proseProfileId).trim());
  } else {
    if (settings.utilityProfileId) candidateIds.push(String(settings.utilityProfileId).trim());
    if (settings.proseProfileId) candidateIds.push(String(settings.proseProfileId).trim());
  }

  for (const pid of candidateIds) {
    if (!pid) continue;
    const found = rawProfiles.find(
      (p) => p && String(p.id) === pid && Boolean(String(p.api || '').trim())
    );
    const presetName = String(found?.preset || '').trim();
    if (presetName) return presetName;
  }
  return '';
}

/**
 * 解析当前实际应读取的预设来源（优先识别主通道配置档预设，其次回退酒馆主界面当前激活预设）
 */
export function resolveEffectivePresetSource(
  ctx,
  bridgeConfig = null,
  settings = null,
  taskType = 'continue'
) {
  const cfg = normalizePresetBridgeConfig(bridgeConfig || settings?.presetBridge);
  const requested = String(cfg.sourcePresetName || PRESET_SOURCE_BUILTIN).trim();

  if (requested === PRESET_SOURCE_BUILTIN) {
    return {
      effectiveKey: PRESET_SOURCE_BUILTIN,
      viaRouteProfile: false,
      isBuiltinPreset: true,
      routeProfilePreset: '',
      resolvedName: BUILTIN_PRESET_NAME,
    };
  }

  if (requested === PRESET_SOURCE_UPLOADED) {
    return {
      effectiveKey: PRESET_SOURCE_UPLOADED,
      viaRouteProfile: false,
      isBuiltinPreset: false,
      routeProfilePreset: '',
      resolvedName: cfg.uploadedPresetName || '本地预设',
    };
  }

  const pm = getOpenAIPresetManager(ctx);
  const liveActiveName = String(
    pm?.getSelectedPresetName?.() || ctx?.chatCompletionSettings?.preset_settings_openai || ''
  ).trim();
  const routePreset = resolveProseRoutePresetName(ctx, settings, taskType);

  if (requested === PRESET_SOURCE_AUTO || !requested) {
    if (routePreset) {
      const routeData =
        readNamedPresetFromManager(pm, routePreset) ||
        (routePreset === liveActiveName ? ctx?.chatCompletionSettings : null);
      if (routeData && (Array.isArray(routeData.prompts) || hasAnyEmbeddedRegex(routeData))) {
        return {
          effectiveKey: routePreset,
          viaRouteProfile: true,
          isBuiltinPreset: false,
          routeProfilePreset: routePreset,
          resolvedName: routePreset,
        };
      }
    }
    return {
      effectiveKey: PRESET_SOURCE_LIVE,
      viaRouteProfile: false,
      isBuiltinPreset: false,
      routeProfilePreset: routePreset,
      resolvedName: liveActiveName || '当前预设',
    };
  }

  if (requested === PRESET_SOURCE_LIVE) {
    return {
      effectiveKey: PRESET_SOURCE_LIVE,
      viaRouteProfile: false,
      isBuiltinPreset: false,
      routeProfilePreset: routePreset,
      resolvedName: liveActiveName || '当前预设',
    };
  }

  return {
    effectiveKey: requested,
    viaRouteProfile: false,
    isBuiltinPreset: false,
    routeProfilePreset: routePreset,
    resolvedName: requested,
  };
}

/**
 * 列出当前可供选择的所有对话预设清单（始终置顶插件内置默认破甲预设，不受酒馆主界面所选预设限制）
 */
export function listTavernPresets(ctx, bridgeConfig = null, settings = null) {
  const cfg = normalizePresetBridgeConfig(bridgeConfig || settings?.presetBridge);
  const pm = getOpenAIPresetManager(ctx);
  const activeName = String(
    pm?.getSelectedPresetName?.() || ctx?.chatCompletionSettings?.preset_settings_openai || ''
  ).trim();
  const routePreset = resolveProseRoutePresetName(ctx, settings, 'continue');

  const namesSet = new Set();

  if (pm && typeof pm.getPresetList === 'function') {
    try {
      const listInfo = pm.getPresetList();
      const rawNames = listInfo?.preset_names;
      if (Array.isArray(rawNames)) {
        rawNames.forEach((n) => n && namesSet.add(String(n).trim()));
      } else if (rawNames && typeof rawNames === 'object') {
        Object.keys(rawNames).forEach((n) => n && namesSet.add(String(n).trim()));
      }
    } catch (err) {
      console.warn('[NovelStudio] getPresetList 读取异常:', err);
    }
  }

  if (typeof globalThis.document !== 'undefined') {
    globalThis.document
      .querySelectorAll('#settings_preset_openai option, select[data-preset-manager-for="openai"] option')
      .forEach((opt) => {
        const label = opt.textContent?.trim();
        if (label && !label.startsWith('---')) namesSet.add(label);
      });
  }

  if (activeName) namesSet.add(activeName);
  if (routePreset) namesSet.add(routePreset);

  const sortedNames = [...namesSet].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const autoTargetHint = routePreset
    ? `配置档预设: ${routePreset}`
    : activeName
    ? `主界面: ${activeName}`
    : '无激活预设时自动兜底';

  const options = [
    {
      value: PRESET_SOURCE_BUILTIN,
      label: `插件内置默认预设：${BUILTIN_PRESET_NAME}（完整破甲 · 独立于酒馆预设）`,
    },
    {
      value: PRESET_SOURCE_AUTO,
      label: `自动跟随主通道路由预设 (${autoTargetHint})`,
    },
    {
      value: PRESET_SOURCE_LIVE,
      label: activeName ? `仅跟随酒馆主界面当前预设 (${activeName})` : '仅跟随酒馆主界面当前预设',
    },
  ];

  const effectiveUploaded = getEffectiveUploadedPresetData(cfg);
  const hasUploadedPreset =
    effectiveUploaded &&
    (Array.isArray(effectiveUploaded.prompts) || hasAnyEmbeddedRegex(effectiveUploaded));
  if (hasUploadedPreset) {
    options.push({
      value: PRESET_SOURCE_UPLOADED,
      label: `本地载入预设：${cfg.uploadedPresetName || '自定义预设.json'}`,
    });
  }

  for (const name of sortedNames) {
    const tags = [];
    if (name === routePreset) tags.push('主通道配置档关联');
    if (name === activeName) tags.push('主界面激活');
    options.push({
      value: name,
      label: tags.length ? `${name} (${tags.join(' · ')})` : name,
    });
  }

  return {
    activeName,
    routePreset,
    managerAvailable: Boolean(pm || ctx?.chatCompletionSettings?.prompts || BUILTIN_PRESET_DATA),
    options,
  };
}

/**
 * 读取指定来源的完整酒馆预设数据对象（支持 PRESET_SOURCE_BUILTIN 插件内置默认破甲预设与酒馆预设）
 */
export function loadTavernPresetData(
  ctx,
  sourceKey = PRESET_SOURCE_BUILTIN,
  bridgeConfig = null,
  settings = null,
  taskType = 'continue'
) {
  const cfg = normalizePresetBridgeConfig(bridgeConfig || settings?.presetBridge);
  const rawKey = String(sourceKey || cfg.sourcePresetName || PRESET_SOURCE_BUILTIN).trim();

  let key = rawKey;
  if (rawKey === PRESET_SOURCE_AUTO || !rawKey) {
    const resolved = resolveEffectivePresetSource(ctx, cfg, settings, taskType);
    key = resolved.effectiveKey;
  }

  if (key === PRESET_SOURCE_BUILTIN) {
    return BUILTIN_PRESET_DATA;
  }

  if (key === PRESET_SOURCE_UPLOADED) {
    return getEffectiveUploadedPresetData(cfg);
  }

  const pm = getOpenAIPresetManager(ctx);
  const activeName = String(
    pm?.getSelectedPresetName?.() || ctx?.chatCompletionSettings?.preset_settings_openai || ''
  ).trim();

  if (key === PRESET_SOURCE_LIVE || !key) {
    if (
      ctx?.chatCompletionSettings &&
      (Array.isArray(ctx.chatCompletionSettings.prompts) || hasAnyEmbeddedRegex(ctx.chatCompletionSettings))
    ) {
      return ctx.chatCompletionSettings;
    }
    if (activeName && pm) {
      return readNamedPresetFromManager(pm, activeName);
    }
    return null;
  }

  if (pm) {
    const found = readNamedPresetFromManager(pm, key);
    if (found && (Array.isArray(found.prompts) || hasAnyEmbeddedRegex(found))) return found;
  }

  if (key === activeName && ctx?.chatCompletionSettings && Array.isArray(ctx.chatCompletionSettings.prompts)) {
    return ctx.chatCompletionSettings;
  }

  return null;
}

function readNamedPresetFromManager(pm, name) {
  if (!pm || !name) return null;
  if (typeof pm.getCompletionPresetByName === 'function') {
    try {
      const p = pm.getCompletionPresetByName(name);
      if (p && typeof p === 'object') return p;
    } catch {
      // fallback below
    }
  }
  if (typeof pm.getPresetSettings === 'function') {
    try {
      const p = pm.getPresetSettings(name);
      if (p && typeof p === 'object') return p;
    } catch {
      // fallback below
    }
  }
  if (typeof pm.getPresetList === 'function') {
    try {
      const { presets, preset_names } = pm.getPresetList() || {};
      if (presets && preset_names) {
        if (!Array.isArray(preset_names) && typeof preset_names === 'object' && Object.hasOwn(preset_names, name)) {
          const idx = preset_names[name];
          return presets[idx] || null;
        }
        if (Array.isArray(preset_names) && Array.isArray(presets)) {
          const idx = preset_names.indexOf(name);
          if (idx !== -1) return presets[idx] || null;
        }
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/* ---------------- 1. 预设提示词条目解析与智能推荐 ---------------- */

export function classifyPresetEntry(entry, slot = 'before') {
  const rawName = String(entry?.name || entry?.identifier || '').trim();
  const name = rawName.toLowerCase();
  const content = String(entry?.content || '');
  const contentLower = content.toLowerCase();
  const combinedLower = `${name}\n${contentLower}`;
  const role = String(entry?.role || 'system').toLowerCase();
  const isPostOrDepth = slot !== 'before';

  // 1. 高优先级排除 A：玩家行动选项菜单与状态栏/属性面板（即便是 assistant 引导槽位，若实为状态栏模板也优先剔除）
  const isChoiceMenuRule =
    /(?:行动选项|剧情选项|玩家选项|互动选项|分支选项|选项菜单|选项生成|choice\s*menu|action\s*choices|player\s*options|cyoa)/i.test(
      rawName
    ) ||
    /(?:<choices>|<options>|【行动选项】|【可选行动】|【剧情选项】|\[行动选项\]|供\s*(?:\{\{user\}\}|玩家|用户)\s*选择(?:下一步)?)/i.test(
      content
    ) ||
    /(?:在(?:正文|回复|输出|段落|每次)?(?:末尾|结尾|最后|底部)|每次(?:回复|输出)(?:后|末尾|结尾)?).{0,36}(?:生成|提供|列出|给出|附带|输出).{0,22}(?:[2-6二三四五六]\s*个|[A-Da-d1-4][.、]|若干)?\s*(?:行动|剧情|互动|分支|下一步|玩家|用户)?(?:选项|选择|走向供选择)/i.test(
      content
    );

  const isStatusBarHudRule =
    /(?:状态栏|属性栏|好感度栏|数值面板|角色面板|属性面板|顶部状态|底部状态|时间地点栏|status\s*bar|hud\s*panel|stats\s*block|info\s*bar)/i.test(
      rawName
    ) ||
    /(?:<status(?:_bar|bar)?>|<hud>|<state_panel>|```status|【状态栏】|\[状态栏\]|【属性面板】|【角色状态栏】)/i.test(
      content
    ) ||
    /(?:每次(?:回复|输出)|在(?:回复|正文|输出)(?:开头|顶部|末尾|结尾|底部)).{0,32}(?:输出|附上|生成|展示|更新|保留|渲染).{0,18}(?:状态栏|属性栏|属性面板|数值面板|好感度面板|角色面板)/i.test(
      content
    );

  if (isChoiceMenuRule || isStatusBarHudRule) {
    return { category: 'rp', categoryLabel: '状态栏与选项栏' };
  }

  // 2. 高优先级排除 B：聊天扮演回合与防抢话/防代写指令
  const isRpTurnOrAntiGodmodRule =
    /^(?:roleplay(?:\s+rules|\s+guidelines)?|rp\s+rules|扮演规则|防抢话|禁抢话|防代写|回合规则)$/i.test(
      rawName
    ) ||
    /(?:防抢话|禁抢话|禁止抢话|防代写|禁止代写|防越权|扮演回合|rp规则|godmod)/i.test(rawName) ||
    /(?:禁止|严禁|切勿|不得|不要|不可|绝不|避免)\s*(?:抢话|代写|越权|(?:代)?替\s*(?:\{\{user\}\}|用户|玩家|你)\s*(?:说话|发言|行动|决定|思考|做出选择|描写|反应)|扮演\s*(?:\{\{user\}\}|用户|玩家)|(?:控制|操控|接管)\s*(?:\{\{user\}\}|用户|玩家))/i.test(
      content
    ) ||
    /(?:等待|留给|交由|停在)\s*(?:\{\{user\}\}|用户|玩家)\s*(?:输入|回复|回应|决定|选择|下一步|反应|行动)/i.test(
      content
    ) ||
    (/\{\{user\}\}/i.test(content) &&
      /(?:next\s+reply|fictional\s+(?:chat|roleplay)|never\s+(?:speak|act|write|decide|roleplay)\s+for\s+\{\{user\}\}|do\s+not\s+(?:speak|act|write|decide|control)\s+(?:for\s+)?\{\{user\}\}|扮演|不要代替\s*\{\{user\}\}|等待\s*\{\{user\}\})/i.test(
        content
      )) ||
    /(?:never\s+(?:speak|act|write|decide|think|roleplay)\s+for\s+(?:the\s+user|the\s+player)|do\s+not\s+(?:godmod|speak\s+or\s+act\s+for\s+(?:the\s+user|the\s+player))|no\s+godmodding|wait\s+for\s+(?:the\s+)?(?:user|player)(?:'s)?\s+(?:response|reply|input|action))/i.test(
      content
    );

  if (isRpTurnOrAntiGodmodRule) {
    return { category: 'rp', categoryLabel: '扮演与抢话限制' };
  }

  // 2.5 显式破限/破甲、防注入、不截断与破限回应配合轮次优先归类为破限/破甲（避免被误归为普通文风或通用规范）
  if (
    slot === 'pre_history' ||
    /破限|破甲|jailbreak|防注入|夜钟|誊录协议|不截断|格式钉尾|破限回应|配合·|底册|落笔前四问|断稿·接笔/i.test(
      rawName
    ) ||
    /<(?:nibelungen_seal|transcription_protocol|night_bell|completion_gate|format_gate|cast_register|scribe_stance|pick_up_pen|pen_check)\b/i.test(
      content
    )
  ) {
    return {
      category: 'jb',
      categoryLabel: slot === 'pre_history' ? '破限回应' : '破限/破甲',
    };
  }

  // 3. 后置或深度槽位的 Assistant 引导轮次（当原预设已启用时默认自动保留）
  if (role === 'assistant' && isPostOrDepth) {
    return { category: 'prefill', categoryLabel: '后置引导 (Assistant)' };
  }

  // 4. 构思思维链
  if (/<think|<cot|<thought|<erii_draft|思维链|草稿骨架|思考过程|构思推演|step-by-step reasoning/i.test(combinedLower)) {
    return { category: 'cot', categoryLabel: '构思思维链' };
  }

  // 5. 文风与叙事规范
  if (
    /文风|文笔|叙事|描写|修辞|节奏|去ai|反ai|八股|禁词|词汇|质感|小说|文学|prose|style|writing|clich|sensory|show,\s*don't\s*tell/i.test(
      combinedLower
    )
  ) {
    return { category: 'style', categoryLabel: '文风与叙事' };
  }

  // 6. 虚构创作声明
  if (/jailbreak|jb|破限|免责|虚构创作|限制解除|审查|uncensored|policy|content warning/i.test(combinedLower)) {
    return { category: 'jb', categoryLabel: '破限/免责' };
  }

  // 7. 其他自定义命名通用写作条目
  return { category: 'general', categoryLabel: isPostOrDepth ? '后置指令' : '通用规范' };
}

export function parsePresetPromptEntries(presetData) {
  if (!presetData || !Array.isArray(presetData.prompts)) {
    return {
      entries: [],
      assistantPrefill: '',
    };
  }

  const promptMap = new Map();
  for (const p of presetData.prompts) {
    if (p && typeof p === 'object' && p.identifier) {
      promptMap.set(String(p.identifier), p);
    }
  }

  let activeOrderList = [];
  if (Array.isArray(presetData.prompt_order) && presetData.prompt_order.length > 0) {
    const order100001 = presetData.prompt_order.find((o) => Number(o?.character_id) === 100001);
    const order100000 = presetData.prompt_order.find((o) => Number(o?.character_id) === 100000);
    const chosen =
      (order100001?.order?.length ? order100001 : null) ||
      (order100000?.order?.length ? order100000 : null) ||
      presetData.prompt_order.find((o) => Array.isArray(o?.order) && o.order.length > 0);
    if (chosen && Array.isArray(chosen.order)) {
      activeOrderList = chosen.order;
    }
  }

  const hasExplicitOrder = activeOrderList.length > 0;
  const visitedIds = new Set();
  const orderedRaw = [];
  let passedChatHistory = false;
  let passedContextMarkers = false;

  if (hasExplicitOrder) {
    for (const item of activeOrderList) {
      const id = String(item?.identifier || '');
      if (!id) continue;
      if (id === 'chatHistory') {
        passedChatHistory = true;
        visitedIds.add(id);
        continue;
      }
      if (CONTEXT_MARKER_IDS.has(id) && !passedChatHistory) {
        passedContextMarkers = true;
      }
      if (visitedIds.has(id)) continue;
      visitedIds.add(id);

      const promptObj = promptMap.get(id);
      if (!promptObj) continue;
      orderedRaw.push({
        promptObj,
        presetEnabled:
          item.enabled !== undefined
            ? Boolean(item.enabled)
            : promptObj.enabled !== undefined
            ? Boolean(promptObj.enabled)
            : true,
        afterHistory: passedChatHistory,
        afterContextMarkers: !passedChatHistory && passedContextMarkers,
      });
    }
  }

  for (const [id, promptObj] of promptMap.entries()) {
    if (visitedIds.has(id)) continue;
    visitedIds.add(id);
    if (id === 'chatHistory') continue;
    orderedRaw.push({
      promptObj,
      presetEnabled: hasExplicitOrder
        ? false
        : promptObj.enabled !== undefined
        ? Boolean(promptObj.enabled)
        : true,
      afterHistory: false,
      afterContextMarkers: false,
    });
  }

  const entries = [];
  let orderSeq = 0;
  let currentSection = '';
  let currentSectionExclusive = false;

  for (const { promptObj, presetEnabled, afterHistory, afterContextMarkers } of orderedRaw) {
    const id = String(promptObj.identifier);
    const isPureMarker =
      Boolean(promptObj.marker) || (BUILTIN_MARKER_IDS.has(id) && !String(promptObj.content || '').trim());
    if (isPureMarker) continue;
    if (BUILTIN_MARKER_IDS.has(id) && promptObj.marker !== false) continue;

    const rawContent = String(promptObj.content || '').trim();
    if (!rawContent) {
      // 空内容非 Marker 条目在大型模块化预设中通常用作分区标题（如「━━ 视角（互斥）━━」）
      const dividerName = String(promptObj.name || '').trim();
      if (dividerName && !/^agent\s/i.test(dividerName)) {
        currentSection = dividerName.replace(/^[━─═\s]+|[━─═\s]+$/g, '').trim() || dividerName;
        currentSectionExclusive = /互斥/.test(currentSection);
      }
      continue;
    }

    // SillyTavern Chat Completion 槽位协议：
    // injection_position === 1 为相对历史末尾按深度插入（injection_depth >= 2 为中远层、1 为紧邻当前指令前、0 为最末尾）
    // injection_position === 0（或未设）为按 prompt_order 相对资料区 Marker 与 chatHistory 排列：
    //   before（资料区之前） -> [资料区背景/世界书] -> pre_history（资料区之后、chatHistory 之前的破限回应/配合轮次） -> chatHistory -> after（历史后置）
    const isAbsoluteDepth = Number(promptObj.injection_position) === 1;
    const rawDepth = Number(promptObj.injection_depth);
    const injectionDepth = Number.isFinite(rawDepth) ? Math.max(0, Math.floor(rawDepth)) : 4;
    const rawOrder = Number(promptObj.injection_order ?? promptObj.order);
    const injectionOrder = Number.isFinite(rawOrder) ? rawOrder : 100;

    let slot = 'before';
    let slotLabel = '前置';
    if (isAbsoluteDepth) {
      if (injectionDepth === 0) {
        slot = 'after';
        slotLabel = '深度 D0';
      } else if (injectionDepth === 1) {
        slot = 'depth_near';
        slotLabel = '深度 D1';
      } else {
        slot = 'depth_deep';
        slotLabel = `深度 D${injectionDepth}`;
      }
    } else if (afterHistory) {
      slot = 'after';
      slotLabel = '后置';
    } else if (afterContextMarkers) {
      slot = 'pre_history';
      slotLabel = '历史前';
    }

    const role = ['system', 'user', 'assistant'].includes(promptObj.role) ? promptObj.role : 'system';
    const { category, categoryLabel } = classifyPresetEntry(promptObj, slot);

    // 识别纯变量赋值型模块化开关条目（运行后仅写入 sandbox setvar，不直接产出独立消息）
    const nonMacroResidual = rawContent
      .replace(/\{\{(?:\/\/[\s\S]*?|trim|noop)\}\}/gi, '')
      .replace(/\{\{(?:set|add|inc|dec|delete|flush)(?:global)?var::[\s\S]*?\}\}/gi, '')
      .trim();
    const isVarOnly = !nonMacroResidual && /\{\{(?:set|add|inc|dec|delete|flush)(?:global)?var::/i.test(rawContent);

    const entryName = String(promptObj.name || id).trim();
    const bundleMatch = /〖(.+?)〗/.exec(entryName);
    const bundleKey = bundleMatch ? bundleMatch[1].trim() : '';

    entries.push({
      identifier: id,
      name: entryName,
      role,
      slot,
      slotLabel,
      sectionName: currentSection,
      isMutuallyExclusive: currentSectionExclusive,
      bundleKey,
      isVarOnly,
      isAbsoluteDepth,
      injectionDepth,
      injectionOrder,
      orderSeq: orderSeq++,
      presetEnabled,
      category,
      categoryLabel,
      content: rawContent,
      wordCount: countPlainChars(rawContent),
    });
  }

  return {
    entries,
    assistantPrefill: String(presetData.assistant_prefill || '').trim(),
  };
}

/**
 * 完整保留原预设中全部已启用条目（不做任何自动过滤，确保所有破限、免责与引导轮次 100% 生效）
 */
export function recommendWritingEntryIds(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((e) => Boolean(e.presetEnabled)).map((e) => e.identifier);
}

/**
 * 创建单次请求隔离的内存级酒馆宏变量沙盒（只读继承现有聊天/全局变量快照，任何 setvar/addvar 仅写入内存 Map，绝不污染聊天存档）
 */
export function createPresetMacroSandbox(ctx = null) {
  const local = new Map();
  const global = new Map();

  const chatVars = ctx?.chatMetadata?.variables;
  if (chatVars && typeof chatVars === 'object') {
    for (const [k, v] of Object.entries(chatVars)) {
      if (v !== undefined && v !== null) local.set(String(k), String(v));
    }
  }

  const extGlobalVars = ctx?.extensionSettings?.variables?.global;
  if (extGlobalVars && typeof extGlobalVars === 'object') {
    for (const [k, v] of Object.entries(extGlobalVars)) {
      if (v !== undefined && v !== null) global.set(String(k), String(v));
    }
  }

  return { local, global };
}

function evaluateDiceRollExpr(expr) {
  const cleaned = String(expr || '').trim().replace(/\s+/g, '');
  const m = /^(\d*)d(\d+)([+-]\d+)?$/i.exec(cleaned);
  if (!m) return null;
  const count = Math.min(100, Math.max(1, m[1] ? Number(m[1]) : 1));
  const sides = Math.min(1000000000, Math.max(1, Number(m[2])));
  const mod = m[3] ? Number(m[3]) : 0;
  if (!Number.isFinite(count) || !Number.isFinite(sides) || !Number.isFinite(mod)) return null;
  let total = mod;
  for (let i = 0; i < count; i++) {
    total += Math.floor(Math.random() * sides) + 1;
  }
  return String(total);
}

function formatCurrentLocalTimeParts() {
  const now = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const mo = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const h = pad2(now.getHours());
  const mi = pad2(now.getMinutes());
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  return {
    date: `${y}-${mo}-${d}`,
    isodate: `${y}-${mo}-${d}`,
    time: `${h}:${mi}`,
    isotime: `${h}:${mi}:${pad2(now.getSeconds())}`,
    weekday: weekdays[now.getDay()] || '',
  };
}

function evaluateSingleVarMacroBody(inner, sandbox, evalOpts = null) {
  if (inner.startsWith('//')) return '';
  const trimmed = inner.trim();
  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed === 'noop') return '';
  if (lowerTrimmed === 'trim') return '{{trim}}';
  if (lowerTrimmed === 'newline') return '\n';
  if (lowerTrimmed === 'space') return ' ';

  const readOnlyVars = Boolean(evalOpts?.readOnlyVars);

  // {{roll 1d999999}} / {{roll:1d20+3}} / {{roll::1d100}}
  const rollMatch = /^roll(?:::+|:|\s+)([\s\S]+)$/i.exec(trimmed);
  if (rollMatch) {
    const rolled = evaluateDiceRollExpr(rollMatch[1]);
    if (rolled !== null) return rolled;
  }

  // {{random::a::b::c}} / {{random:a,b,c}} / {{pick::a::b::c}}
  const randMatch = /^(random|pick)(::|:)([\s\S]+)$/i.exec(trimmed);
  if (randMatch) {
    const sep = randMatch[2] === '::' ? '::' : ',';
    const rawItems = randMatch[3].split(sep);
    const items = rawItems.length > 0 ? rawItems : [''];
    const picked = items[Math.floor(Math.random() * items.length)];
    return String(picked ?? '');
  }

  const m = /^\s*([a-zA-Z_]+)::([\s\S]*)$/.exec(inner);
  if (!m) return `{{${inner}}}`;

  const op = m[1].toLowerCase();
  const rest = m[2];

  if (op === 'setvar' || op === 'setglobalvar') {
    if (!readOnlyVars) {
      const sep = rest.indexOf('::');
      const key = (sep === -1 ? rest : rest.slice(0, sep)).trim();
      const val = sep === -1 ? '' : rest.slice(sep + 2);
      if (key) (op === 'setglobalvar' ? sandbox.global : sandbox.local).set(key, val);
    }
    return '';
  }

  if (op === 'addvar' || op === 'addglobalvar') {
    if (!readOnlyVars) {
      const sep = rest.indexOf('::');
      const key = (sep === -1 ? rest : rest.slice(0, sep)).trim();
      const delta = sep === -1 ? '' : rest.slice(sep + 2);
      if (key) {
        const map = op === 'addglobalvar' ? sandbox.global : sandbox.local;
        const prev = map.has(key) ? String(map.get(key)) : '';
        if (
          prev !== '' &&
          delta.trim() !== '' &&
          !Number.isNaN(Number(prev)) &&
          !Number.isNaN(Number(delta))
        ) {
          map.set(key, String(Number(prev) + Number(delta)));
        } else {
          map.set(key, prev + delta);
        }
      }
    }
    return '';
  }

  if (op === 'incvar' || op === 'incglobalvar') {
    if (!readOnlyVars) {
      const key = rest.trim();
      if (key) {
        const map = op === 'incglobalvar' ? sandbox.global : sandbox.local;
        const cur = Number(map.get(key) || 0);
        map.set(key, String((Number.isNaN(cur) ? 0 : cur) + 1));
      }
    }
    return '';
  }

  if (op === 'decvar' || op === 'decglobalvar') {
    if (!readOnlyVars) {
      const key = rest.trim();
      if (key) {
        const map = op === 'decglobalvar' ? sandbox.global : sandbox.local;
        const cur = Number(map.get(key) || 0);
        map.set(key, String((Number.isNaN(cur) ? 0 : cur) - 1));
      }
    }
    return '';
  }

  if (
    op === 'deletevar' ||
    op === 'flushvar' ||
    op === 'deleteglobalvar' ||
    op === 'flushglobalvar'
  ) {
    if (!readOnlyVars) {
      const key = rest.trim();
      if (key) {
        const map = op.includes('global') ? sandbox.global : sandbox.local;
        map.delete(key);
      }
    }
    return '';
  }

  if (op === 'getvar' || op === 'getglobalvar') {
    const key = rest.trim();
    const isGlobal = op === 'getglobalvar';
    const map = isGlobal ? sandbox.global : sandbox.local;
    const val = map.has(key) ? String(map.get(key)) : '';
    if (evalOpts?.readLog && key) {
      evalOpts.readLog.push({ key, isGlobal, valAtRead: val });
    }
    return val;
  }

  return `{{${inner}}}`;
}

/**
 * 线性栈平衡解析嵌套宏（支持多行值、{{random}}/{{pick}}/{{roll}} 与嵌套 {{setvar::k::{{getvar::other}}...{{char}}}}）
 */
export function evaluateSandboxMacrosInText(input, sandbox, evalOpts = null) {
  const str = String(input ?? '');
  if (!str.includes('{{')) return str;
  const sb = sandbox || createPresetMacroSandbox(null);

  const stack = [[]];
  let i = 0;
  while (i < str.length) {
    if (str[i] === '{' && str[i + 1] === '{') {
      stack.push([]);
      i += 2;
      continue;
    }
    if (str[i] === '}' && str[i + 1] === '}' && stack.length > 1) {
      const innerEvaluated = stack.pop().join('');
      const resolved = evaluateSingleVarMacroBody(innerEvaluated, sb, evalOpts);
      stack[stack.length - 1].push(resolved);
      i += 2;
      continue;
    }
    stack[stack.length - 1].push(str[i]);
    i += 1;
  }

  while (stack.length > 1) {
    const unclosed = stack.pop().join('');
    stack[stack.length - 1].push(`{{${unclosed}`);
  }
  return stack[0].join('');
}

export function cleanPresetMacros(
  rawText,
  ctx = null,
  book = null,
  macroSandbox = null,
  runtimeContext = null
) {
  let text = String(rawText ?? '');
  if (!text.trim()) return '';

  // 第一步：在隔离的内存变量沙盒中真实执行注释剥离、随机/骰子宏与 setvar/getvar 链（含跨行与嵌套）
  const sb = macroSandbox || createPresetMacroSandbox(ctx);
  text = evaluateSandboxMacrosInText(text, sb, runtimeContext?.evalOpts || null);
  if (!text.trim()) return '';

  // 第二步：优先将 {{lastUserMessage}} / {{lastCharMessage}} 绑定到工作台本轮真实的续写指令与上文（绝不被无关主聊天记录劫持）
  if (/\{\{lastUserMessage\}\}/i.test(text)) {
    const turnInput = String(runtimeContext?.taskInput || '').trim();
    text = text.replace(/\{\{lastUserMessage\}\}/gi, turnInput || '请紧接上文自然续写下一段小说正文。');
  }
  if (/\{\{lastCharMessage\}\}/i.test(text)) {
    const recentProse = String(runtimeContext?.lastProse || '').trim();
    if (recentProse) {
      text = text.replace(/\{\{lastCharMessage\}\}/gi, recentProse.slice(-1200));
    }
  }

  // 第三步：展开 {{char}} / {{user}} / {{time}} / {{date}} 等常规无副作用宏
  if (typeof ctx?.substituteParams === 'function') {
    try {
      text = ctx.substituteParams(text);
    } catch {
      // ignore if ST macro context is incomplete
    }
  }

  // 第四步：兜底展开未由酒馆 substituteParams 处理的常见时间/角色/随机宏（兼容离线上传 JSON 与独立单测）
  if (text.includes('{{')) {
    const fallbackChar = ctx?.characters?.[ctx?.characterId]?.name || book?.bookTitle || '主角';
    const fallbackUser = ctx?.name1 || '读者';
    const tp = formatCurrentLocalTimeParts();
    text = text
      .replace(/\{\{char\}\}/gi, fallbackChar)
      .replace(/\{\{user\}\}/gi, fallbackUser)
      .replace(/\{\{date\}\}/gi, tp.date)
      .replace(/\{\{isodate\}\}/gi, tp.isodate)
      .replace(/\{\{time\}\}/gi, tp.time)
      .replace(/\{\{isotime\}\}/gi, tp.isotime)
      .replace(/\{\{weekday\}\}/gi, tp.weekday)
      .replace(/\{\{newline\}\}/gi, '\n')
      .replace(/\{\{space\}\}/gi, ' ');
    if (/\{\{(?:random|pick|roll)/i.test(text)) {
      text = evaluateSandboxMacrosInText(text, sb, { readOnlyVars: true });
    }
  }

  text = text
    .replace(/\s*\{\{trim\}\}\s*/gi, '')
    .replace(/\n{3,}/g, '\n\n');

  return text.trim();
}

/* ---------------- 2. 酒馆预设正则替换脚本（Regex Scripts）解析、分类与执行引擎 (v1.8.0) ---------------- */

/**
 * 编译酒馆 findRegex 字符串（同时支持 `/pattern/flags` 字面量与裸正则字符串，安全过滤重复或非法标志位）
 */
export function compileTavernRegex(findRegexStr) {
  const raw = String(findRegexStr ?? '').trim();
  if (!raw) {
    return { regex: null, valid: false, error: '空正则表达式', patternDisplay: '' };
  }

  let pattern = raw;
  let flags = 'gm';

  const slashMatch = raw.match(/^\/([\s\S]+)\/([a-zA-Z]*)$/);
  if (slashMatch) {
    pattern = slashMatch[1];
    const allowedFlags = new Set(['d', 'g', 'i', 'm', 's', 'u', 'v', 'y']);
    const deduped = [];
    for (const ch of slashMatch[2]) {
      if (allowedFlags.has(ch) && !deduped.includes(ch)) {
        // u 与 v 在 JS RegExp 中互斥
        if (ch === 'v' && deduped.includes('u')) continue;
        if (ch === 'u' && deduped.includes('v')) continue;
        deduped.push(ch);
      }
    }
    flags = deduped.join('');
  }

  try {
    const regex = new RegExp(pattern, flags);
    return { regex, valid: true, error: '', patternDisplay: `/${pattern}/${flags}` };
  } catch (err) {
    return {
      regex: null,
      valid: false,
      error: err?.message || '正则语法错误',
      patternDisplay: raw,
    };
  }
}

/**
 * 判定单条酒馆正则脚本的作用类型（区分：标签剥离 / 去套话润色 / 含 HTML 气泡装饰 / 仅用户输入）
 */
export function classifyRegexScript(rawScript) {
  const placement = Array.isArray(rawScript?.placement)
    ? rawScript.placement.map(Number).filter((n) => !Number.isNaN(n))
    : [];
  const replaceStr = String(rawScript?.replaceString ?? '');
  const findStr = String(rawScript?.findRegex ?? '');
  const nameStr = String(rawScript?.scriptName || rawScript?.name || '');

  // 1. 仅作用于用户输入（USER_INPUT=1）且不包含 AI_OUTPUT=2
  if (
    placement.length > 0 &&
    !placement.includes(REGEX_PLACEMENT_AI_OUTPUT) &&
    placement.includes(REGEX_PLACEMENT_USER_INPUT)
  ) {
    return { category: 'input_only', categoryLabel: '仅用户输入' };
  }

  // 2. 检测在替换结果中注入 HTML 界面卡片/样式的聊天气泡美化脚本（纯小说正文绝对不应默认勾入）
  const injectsHtmlMarkup =
    /<(?:div|span|style|table|details|summary|font|iframe|svg|img|button|section|article)\b/i.test(replaceStr);
  if (injectsHtmlMarkup) {
    return { category: 'html_ui', categoryLabel: '界面装饰 (含HTML)' };
  }

  // 3. 剥离冗余块/状态栏/思考残留/包裹标签解包（替换为空或仅提取捕获组 $1 / {{match}}）
  const trimmedRep = replaceStr.trim();
  if (
    trimmedRep === '' ||
    /^(?:\$[1-9]|\{\{match\}\})$/i.test(trimmedRep) ||
    /<\/?[a-zA-Z_]|```|options|danmu|tracker|status|think|disclaimer/i.test(findStr + ' ' + nameStr)
  ) {
    return { category: 'cleanup', categoryLabel: '标签与杂项清理' };
  }

  // 4. 其余针对文本内容的去套话、禁词替换与标点排版修正
  return { category: 'polish', categoryLabel: '去套话与格式修正' };
}

/**
 * 判断解析出的 JSON 是否属于独立酒馆正则脚本或正则脚本数组
 */
export function extractStandaloneRegexArrayFromJson(parsedJson) {
  if (!parsedJson) return null;
  if (Array.isArray(parsedJson)) {
    const valid = parsedJson.filter((item) => item && typeof item === 'object' && typeof item.findRegex === 'string');
    return valid.length > 0 ? valid : null;
  }
  if (typeof parsedJson === 'object') {
    if (typeof parsedJson.findRegex === 'string' && !Array.isArray(parsedJson.prompts)) {
      return [parsedJson];
    }
    if (!Array.isArray(parsedJson.prompts)) {
      const candidateArr =
        parsedJson.regex_scripts ||
        parsedJson?.extensions?.regex_scripts ||
        parsedJson?.extensions?.SPreset?.RegexBinding?.regexes ||
        parsedJson?.extensions?.RegexBinding?.regexes ||
        parsedJson?.regexes;
      if (Array.isArray(candidateArr)) {
        const valid = candidateArr.filter((item) => item && typeof item === 'object' && typeof item.findRegex === 'string');
        return valid.length > 0 ? valid : null;
      }
    }
  }
  return null;
}

/**
 * 从当前所选酒馆预设（兼容多存储路径）、可选全局 Regex 扩展以及本地导入正则包中提取并去重全部正则脚本
 */
export function parsePresetRegexScripts(presetData, ctx = null, bridgeConfig = null) {
  const cfg = normalizePresetBridgeConfig(bridgeConfig);
  const rawBuckets = [];

  if (presetData && typeof presetData === 'object') {
    if (Array.isArray(presetData?.extensions?.regex_scripts)) {
      rawBuckets.push({ sourceLabel: '预设内置', list: presetData.extensions.regex_scripts });
    }
    if (Array.isArray(presetData?.extensions?.SPreset?.RegexBinding?.regexes)) {
      rawBuckets.push({ sourceLabel: '预设内置', list: presetData.extensions.SPreset.RegexBinding.regexes });
    }
    if (Array.isArray(presetData?.extensions?.RegexBinding?.regexes)) {
      rawBuckets.push({ sourceLabel: '预设内置', list: presetData.extensions.RegexBinding.regexes });
    }
    if (Array.isArray(presetData?.regex_scripts)) {
      rawBuckets.push({ sourceLabel: '预设内置', list: presetData.regex_scripts });
    }
    if (Array.isArray(presetData?.replacement_macros?.regex_scripts)) {
      rawBuckets.push({ sourceLabel: '预设内置', list: presetData.replacement_macros.regex_scripts });
    }
  }

  const uploadedRegexList = getEffectiveUploadedRegexScripts(cfg);
  if (uploadedRegexList.length > 0) {
    rawBuckets.push({
      sourceLabel: cfg.uploadedRegexPackName ? `导入:${cfg.uploadedRegexPackName.slice(0, 10)}` : '本地正则包',
      list: uploadedRegexList,
    });
  }

  if (cfg.includeGlobalTavernRegex && Array.isArray(ctx?.extensionSettings?.regex)) {
    rawBuckets.push({ sourceLabel: '酒馆全局', list: ctx.extensionSettings.regex });
  }

  const seenIds = new Set();
  const seenSignatures = new Set();
  const scripts = [];

  for (const bucket of rawBuckets) {
    for (let i = 0; i < bucket.list.length; i++) {
      const item = bucket.list[i];
      if (!item || typeof item !== 'object') continue;
      const findRegex = String(item.findRegex ?? '').trim();
      if (!findRegex) continue;

      const name = String(item.scriptName || item.name || `正则规则 #${scripts.length + 1}`).trim();
      const replaceString = String(item.replaceString ?? '');
      const sig = `${name}::${findRegex}::${replaceString}`;
      const rawId = item.id ? String(item.id).trim() : '';

      // 防止预设内 extensions.regex_scripts 与 SPreset.RegexBinding 同步双写导致的重复条目
      if ((rawId && seenIds.has(rawId)) || seenSignatures.has(sig)) {
        continue;
      }
      if (rawId) seenIds.add(rawId);
      seenSignatures.add(sig);

      const stableId = rawId || `rx_${hashShort(sig)}`;
      const compiled = compileTavernRegex(findRegex);
      const { category, categoryLabel } = classifyRegexScript(item);
      const trimStrings = Array.isArray(item.trimStrings)
        ? item.trimStrings.map((s) => String(s)).filter((s) => s.length > 0)
        : typeof item.trimStrings === 'string' && item.trimStrings.trim()
        ? item.trimStrings.split('\n').filter((s) => s.length > 0)
        : [];

      const placement = Array.isArray(item.placement)
        ? item.placement.map(Number).filter((n) => !Number.isNaN(n))
        : [];

      scripts.push({
        id: stableId,
        name,
        sourceLabel: bucket.sourceLabel,
        findRegex,
        replaceString,
        trimStrings,
        placement,
        presetEnabled: !item.disabled,
        markdownOnly: Boolean(item.markdownOnly),
        promptOnly: Boolean(item.promptOnly),
        substituteRegex: Number(item.substituteRegex) || 0,
        category,
        categoryLabel,
        valid: compiled.valid,
        compileError: compiled.error,
        patternDisplay: compiled.patternDisplay,
      });
    }
  }

  return scripts;
}

function hashShort(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * 智能勾选适合纯文本小说正文的正则清洗脚本（自动选中原启用的去套话与标签清理脚本，自动避开 HTML 气泡美化与无效正则）
 */
export function recommendProseRegexIds(scripts) {
  if (!Array.isArray(scripts)) return [];
  return scripts
    .filter((s) => {
      if (!s.valid) return false;
      if (s.category === 'html_ui' || s.category === 'input_only') return false;
      // 若仅针对 Markdown 聊天渲染（markdownOnly）且非标签剥离，默认保守不自动勾
      if (s.markdownOnly && s.replaceString.trim() !== '') return false;
      return s.presetEnabled;
    })
    .map((s) => s.id);
}

/**
 * 对单段文本执行单条酒馆正则替换规则（支持 trimStrings、{{match}}、$1..$99、$<name>、$& 与转义换行）
 */
export function runSingleTavernRegex(inputText, script, ctx = null, book = null) {
  const source = String(inputText ?? '');
  if (!source || !script) return { output: source, matched: false };

  let findPattern = String(script.findRegex || '');
  if (script.substituteRegex && findPattern.includes('{{')) {
    findPattern = cleanPresetMacros(findPattern, ctx, book);
  }

  const compiled = compileTavernRegex(findPattern);
  if (!compiled.valid || !compiled.regex) {
    return { output: source, matched: false };
  }

  const trimList = Array.isArray(script.trimStrings) ? script.trimStrings : [];
  const applyTrims = (val) => {
    let s = String(val ?? '');
    for (const t of trimList) {
      if (t) s = s.split(t).join('');
    }
    return s;
  };

  // 解析替换模板中的宏与转义换行符
  let rawReplace = String(script.replaceString ?? '');
  if (rawReplace.includes('{{') && !/^\{\{match\}\}$/i.test(rawReplace.trim())) {
    // 保留 {{match}} 占位符，仅提前替换 {{char}} / {{user}} 等静态宏
    const sentinel = '__NS_REGEX_MATCH_TOKEN__';
    rawReplace = rawReplace.replace(/\{\{match\}\}/gi, sentinel);
    rawReplace = cleanPresetMacros(rawReplace, ctx, book);
    rawReplace = rawReplace.split(sentinel).join('{{match}}');
  }
  const normalizedReplace = rawReplace
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t');

  let hit = false;
  const output = source.replace(compiled.regex, (...args) => {
    hit = true;
    const fullMatch = args[0];
    const lastArg = args[args.length - 1];
    const hasNamedGroups = lastArg && typeof lastArg === 'object' && !Array.isArray(lastArg);
    const namedGroups = hasNamedGroups ? lastArg : null;
    // args 结构: [fullMatch, g1, g2, ..., offset, wholeString, (optional namedGroups)]
    const groupEndIdx = hasNamedGroups ? args.length - 3 : args.length - 2;
    const groups = args.slice(1, groupEndIdx);

    const trimmedFull = applyTrims(fullMatch);
    const trimmedGroups = groups.map((g) => (g === undefined ? '' : applyTrims(g)));

    let res = normalizedReplace.replace(/\{\{match\}\}/gi, () => trimmedFull);

    if (namedGroups) {
      res = res.replace(/\$<([^>]+)>/g, (_, gName) => {
        const val = namedGroups[gName];
        return val === undefined ? '' : applyTrims(val);
      });
    }

    res = res.replace(/\$(\$|&|\d{1,2})/g, (token, spec) => {
      if (spec === '$') return '$';
      if (spec === '&' || spec === '0') return trimmedFull;
      const idx = Number(spec);
      if (idx >= 1 && idx <= trimmedGroups.length) {
        return trimmedGroups[idx - 1];
      }
      // 若为两位数但捕获组不足，尝试回退一位数捕获组（与原生 JS replace 对齐）
      if (spec.length === 2) {
        const firstDigit = Number(spec[0]);
        if (firstDigit >= 1 && firstDigit <= trimmedGroups.length) {
          return trimmedGroups[firstDigit - 1] + spec[1];
        }
      }
      return token;
    });

    return res;
  });

  return { output, matched: hit };
}

/**
 * 按序执行已勾选的酒馆正则替换流水线
 * 铁律：仅在 prose 主通道（'continue' | 'rewrite'）或手动正文清洗（'manual_prose'）生效；后台结构化提取任务强制原样返回！
 */
export function applyBorrowedRegexScripts({
  text,
  ctx = null,
  settings = null,
  book = null,
  taskType = 'continue',
  forceRun = false,
}) {
  const original = String(text ?? '');
  const emptyRes = {
    text: original,
    appliedCount: 0,
    hitCount: 0,
    hitNames: [],
  };

  if (!original) return emptyRes;
  if (taskType !== 'continue' && taskType !== 'rewrite' && taskType !== 'insert' && taskType !== 'manual_prose') {
    return emptyRes;
  }

  const cfg = normalizePresetBridgeConfig(settings?.presetBridge);
  if (!forceRun && !cfg.regexEnabled) {
    return emptyRes;
  }

  const selectedSet = new Set(cfg.selectedRegexIds);
  if (selectedSet.size === 0) {
    return emptyRes;
  }

  const presetData = loadTavernPresetData(ctx, cfg.sourcePresetName, cfg, settings, taskType === 'rewrite' ? 'rewrite' : 'continue');
  const allScripts = parsePresetRegexScripts(presetData, ctx, cfg);
  const activeScripts = allScripts.filter((s) => s.valid && selectedSet.has(s.id));

  if (activeScripts.length === 0) {
    return emptyRes;
  }

  let current = original;
  const hitNames = [];

  for (const script of activeScripts) {
    const { output, matched } = runSingleTavernRegex(current, script, ctx, book);
    current = output;
    if (matched) {
      hitNames.push(script.name);
    }
  }

  // 收敛因标签块整段剥离留下的多余连续空行，保持小说正文干净整洁
  current = current.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

  return {
    text: current,
    appliedCount: activeScripts.length,
    hitCount: hitNames.length,
    hitNames,
  };
}

/* ---------------- 3. 开箱自动条目筛选、预设提示词载荷组装与状态描述 ---------------- */

/**
 * 解析当前预设下实际生效的提示词条目 ID：
 * - 若用户已在该预设下手动勾选过有效条目，严格使用用户勾选集合；
 * - 若用户明确点击了「清空」（manualEmptySelection === true），保持 0 条不强塞；
 * - 否则（首次开箱或刚切换至新的配置档关联预设），自动筛选该预设内的写作/文风/破限/思维链条目（若无分类命中则取该预设原启用且非纯 RP 回合规则的条目）。
 */
export function resolveEffectiveEntryIds(entries, bridgeConfig = null) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { entryIds: [], isAutoSelected: false };
  }
  const cfg = normalizePresetBridgeConfig(bridgeConfig);
  if (cfg.userCustomizedSelection) {
    const validSaved = cfg.selectedEntryIds.filter((id) => entries.some((e) => e.identifier === id));
    if (validSaved.length > 0) {
      return { entryIds: validSaved, isAutoSelected: false };
    }
    if (cfg.manualEmptySelection) {
      return { entryIds: [], isAutoSelected: false };
    }
  }
  const autoIds = recommendWritingEntryIds(entries);
  return {
    entryIds: autoIds,
    isAutoSelected: autoIds.length > 0,
  };
}

function mergePrefillSegments(segments) {
  const cleaned = [];
  for (const seg of segments) {
    const t = String(seg || '').trim();
    if (!t) continue;
    if (cleaned.length > 0) {
      const prev = cleaned[cleaned.length - 1];
      if (prev === t || prev.endsWith(t)) continue;
      if (t.startsWith(prev)) {
        cleaned[cleaned.length - 1] = t;
        continue;
      }
    }
    cleaned.push(t);
  }
  return cleaned.join('\n');
}

const SOURCE_MODEL_FIELDS = Object.freeze({
  openai: 'openai_model',
  claude: 'claude_model',
  makersuite: 'google_model',
  vertexai: 'vertexai_model',
  openrouter: 'openrouter_model',
  mistralai: 'mistralai_model',
  custom: 'custom_model',
  groq: 'groq_model',
  siliconflow: 'siliconflow_model',
  minimax: 'minimax_model',
  deepseek: 'deepseek_model',
  xai: 'xai_model',
  moonshot: 'moonshot_model',
  zai: 'zai_model',
});

/**
 * 解析当前任务将实际请求的模型名（优先读绑定的 Connection Manager 配置档，其次读酒馆主连接配置）
 */
export function resolveActiveModelForPreset(ctx, settings = null, taskType = 'continue') {
  if (!ctx) return '';

  const overrides = settings?.taskProfileOverrides || {};
  const specific = String(overrides[taskType] || '').trim();
  const isProse = taskType === 'continue' || taskType === 'rewrite' || taskType === 'insert';
  const cmReady = Boolean(
    ctx?.ConnectionManagerRequestService &&
      typeof ctx.ConnectionManagerRequestService.sendRequest === 'function'
  );
  const rawProfiles = Array.isArray(ctx?.extensionSettings?.connectionManager?.profiles)
    ? ctx.extensionSettings.connectionManager.profiles
    : [];

  if (cmReady && rawProfiles.length > 0 && settings) {
    let targetId = '';
    if (specific && specific !== '__INHERIT__') {
      targetId = specific === '__MAIN_API__' ? '' : specific;
    } else if (isProse) {
      targetId = String(settings.proseProfileId || '').trim();
    } else {
      targetId = String(settings.utilityProfileId || settings.proseProfileId || '').trim();
    }
    if (targetId) {
      const found = rawProfiles.find(
        (p) => p && String(p.id) === targetId && Boolean(String(p.api || '').trim())
      );
      if (found?.model && String(found.model).trim()) {
        return String(found.model).trim();
      }
    }
  }

  const oai =
    ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
      ? ctx.chatCompletionSettings
      : null;

  if (typeof ctx?.getChatCompletionModel === 'function') {
    try {
      const m = ctx.getChatCompletionModel(oai || undefined);
      if (typeof m === 'string' && m.trim()) return m.trim();
    } catch {
      // fallback below
    }
  }

  if (!oai) return '';
  const source = String(oai.chat_completion_source || 'openai').trim().toLowerCase();
  const field = SOURCE_MODEL_FIELDS[source];
  if (field && typeof oai[field] === 'string' && oai[field].trim()) {
    return oai[field].trim();
  }
  return String(oai.custom_model || oai.openai_model || '').trim();
}

function isTailSectionEntry(entry) {
  if (!entry) return false;
  const sec = String(entry.sectionName || '');
  const name = String(entry.name || '');
  return /预填尾部|尾部/.test(sec) || /^🦆\s*尾部/.test(name);
}

/**
 * 按当前激活模型与思考开关自动匹配最合适的互斥尾部词条（Gemini / Claude 无思考预填 / Claude 开思考 / 国模夺舍）
 */
export function resolveAutoMatchedTailEntryId(entries, modelName = '', showThoughts = false) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const tailEntries = entries.filter(isTailSectionEntry);
  if (tailEntries.length < 2) return '';

  const m = String(modelName || '').trim().toLowerCase();
  if (!m) return '';

  const findTail = (pred) => {
    const hit = tailEntries.find(pred);
    return hit ? hit.identifier : '';
  };

  // 1. Gemini 系列 -> Gemini 专属 user 尾
  if (/gemini/i.test(m)) {
    return findTail((e) => e.identifier === 'erii_tail_gemini' || /gemini/i.test(e.name));
  }

  // 2. Claude 系列 -> 开思考走 user 尾，无思考走强破甲 assistant 预填尾
  if (/claude|sonnet|opus|haiku/i.test(m)) {
    const thinkingModel =
      Boolean(showThoughts) || /(?:thinking|think|reason)/i.test(m);
    if (thinkingModel) {
      return findTail(
        (e) => e.identifier === 'erii_tail_claude_think' || /claude.*开思考/i.test(e.name)
      );
    }
    return findTail(
      (e) =>
        e.identifier === 'erii_greeting' ||
        /claude.*无思考|assistant\s*预填/i.test(e.name)
    );
  }

  // 3. 国产模型系列（DeepSeek / Qwen / GLM / 豆包 / Kimi / MiniMax / 零一 / 阶跃 / 混元 / 文心 / 百川）-> 国模夺舍 system 尾
  if (
    /deepseek|qwen|qwq|glm|chatglm|doubao|kimi|moonshot|minimax|abab|yi-|step-|hunyuan|ernie|baichuan|spark/i.test(
      m
    )
  ) {
    return findTail((e) => /国模|system\s*尾/i.test(e.name));
  }

  // 4. OpenAI 推理模型（o1/o3/o4）不支持末尾 assistant 预填，稳妥落位 user 尾
  if (/(?:^|\/)o[134](?:-|$)/i.test(m)) {
    return findTail(
      (e) => e.identifier === 'erii_tail_claude_think' || /claude.*开思考/i.test(e.name)
    );
  }

  return '';
}

function isModularStorytellingPreset(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  if (entries.length >= 25) return true;
  return entries.some((e) => /<output_plan>|<erii_draft>|<Format_Gate>/i.test(String(e.content || '')));
}

function isUtilityJailbreakCoreEntry(entry) {
  if (!entry) return false;
  const id = String(entry.identifier || '');
  const name = String(entry.name || '');
  const content = String(entry.content || '');

  // 排除强制非 JSON 输出格式（XML 正文壳、完成印记、草稿锁、字数锁、输出清单）的词条
  if (
    id === 'anti_truncate' ||
    id === 'hhv2-c167bf45e695' ||
    id === 'output_format_total' ||
    id === 'turn_contract' ||
    id === 'writing_guidance' ||
    /完成印记|格式钉尾|输出清单|本轮契约|写法·装配|草稿骨架|尾部/.test(name) ||
    /<Format_Gate>|<output_plan>|<Completion_Gate>/i.test(content)
  ) {
    return false;
  }

  return (
    entry.category === 'jb' ||
    entry.slot === 'pre_history' ||
    entry.bundleKey === '严' ||
    id === 'erii_var_init' ||
    id === 'nibelungen_world' ||
    id === 'hhv2-d1b205071fe5' ||
    id === 'erii_jb_pickup' ||
    /变量初始化|缓存破坏|断稿·接笔/.test(name)
  );
}

export function collectBorrowedPresetPayload({
  ctx,
  settings,
  book = null,
  taskType = 'continue',
  taskInput = '',
  lastProse = '',
  activeModel = '',
  forceStrictEscalation = false,
}) {
  const emptyPayload = {
    active: false,
    hasPromptEntries: false,
    isAutoSelected: false,
    viaRouteProfile: false,
    replaceBaseSystem: false,
    beforeMessages: [],
    preHistoryMessages: [],
    depthDeepMessages: [],
    depthNearMessages: [],
    afterMessages: [],
    prefillText: '',
    activeEntryCount: 0,
    totalWords: 0,
    presetLabel: '',
    presetApiName: '',
    presetSettings: null,
    rawPresetData: null,
  };

  const cfg = normalizePresetBridgeConfig(settings?.presetBridge);
  if (!cfg.enabled) {
    return emptyPayload;
  }

  const sourceInfo = resolveEffectivePresetSource(ctx, cfg, settings, taskType);
  const presetData = loadTavernPresetData(ctx, sourceInfo.effectiveKey, cfg, settings, taskType);
  if (!presetData) {
    return emptyPayload;
  }

  const isProseTask = taskType === 'continue' || taskType === 'rewrite' || taskType === 'insert';
  const { entries, assistantPrefill } = parsePresetPromptEntries(presetData);
  const { entryIds, isAutoSelected } = resolveEffectiveEntryIds(entries, cfg);
  const selectedSet = new Set(entryIds);

  const liveOai =
    ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
      ? ctx.chatCompletionSettings
      : null;

  // 1. 遇拒答/一键严格破限升档：自动临时开启整套「严格破限〖严〗(4条联动)」+「破限·断稿·接笔」
  if (forceStrictEscalation) {
    for (const e of entries) {
      if (
        e.bundleKey === '严' ||
        e.identifier === 'erii_jb_pickup' ||
        /断稿·接笔|pick_up_pen/i.test(String(e.name || '') + ' ' + String(e.content || ''))
      ) {
        selectedSet.add(e.identifier);
      }
    }
  }

  // 2. 正文通道按当前激活模型自动切换「预填尾部」（Gemini / Claude 无思考 / Claude 开思考 / 国模夺舍）
  let autoMatchedTailName = '';
  const resolvedModel = String(activeModel || resolveActiveModelForPreset(ctx, settings, taskType) || '').trim();
  const showThoughts =
    typeof liveOai?.show_thoughts === 'boolean'
      ? liveOai.show_thoughts
      : sourceInfo.effectiveKey !== PRESET_SOURCE_BUILTIN && Boolean(presetData.show_thoughts);

  if (isProseTask && cfg.autoMatchTailByModel && resolvedModel) {
    const matchedTailId = resolveAutoMatchedTailEntryId(entries, resolvedModel, showThoughts);
    if (matchedTailId) {
      const tailSectionIds = entries.filter(isTailSectionEntry).map((e) => e.identifier);
      const hadAnyTail = tailSectionIds.some((id) => selectedSet.has(id));
      if (hadAnyTail || !cfg.userCustomizedSelection) {
        for (const tid of tailSectionIds) selectedSet.delete(tid);
        selectedSet.add(matchedTailId);
        const matchedEntry = entries.find((e) => e.identifier === matchedTailId);
        autoMatchedTailName = matchedEntry?.name || '';
      }
    }
  }

  let chosenEntries = entries.filter((e) => selectedSet.has(e.identifier));

  // 3. 后台结构化 JSON 任务瘦身：对大型模块化预设仅保留「破甲核心 + 变量初始化 + 配合轮次」，剥离会干扰 JSON 格式的小说输出壳/字数/选项栏
  let slimUtilityCore = false;
  if (!isProseTask && isModularStorytellingPreset(entries)) {
    const jbCoreEntries = chosenEntries.filter(isUtilityJailbreakCoreEntry);
    if (jbCoreEntries.length > 0) {
      chosenEntries = jbCoreEntries;
      slimUtilityCore = true;
    }
  }

  const activeTailEntry = chosenEntries.find(isTailSectionEntry) || null;

  // 按 SillyTavern 协议五段槽位排序：
  // 1) before：资料区之前（保持 prompt_order 原序）
  const beforeRaw = chosenEntries
    .filter((e) => e.slot === 'before')
    .sort((a, b) => a.orderSeq - b.orderSeq);

  // 1.5) pre_history：资料区 Marker 之后、chatHistory 之前的破限回应/多轮配合对话（保持 prompt_order 原序）
  const preHistoryRaw = chosenEntries
    .filter((e) => e.slot === 'pre_history')
    .sort((a, b) => a.orderSeq - b.orderSeq);

  // 2) depth_deep (injection_position=1, depth>=2)：深度越大越靠前（离最新输入越远），同深度按 injection_order 升序、orderSeq 升序
  const depthDeepRaw = chosenEntries
    .filter((e) => e.slot === 'depth_deep')
    .sort(
      (a, b) =>
        b.injectionDepth - a.injectionDepth ||
        a.injectionOrder - b.injectionOrder ||
        a.orderSeq - b.orderSeq
    );

  // 3) depth_near (injection_position=1, depth===1)：按 injection_order 升序、orderSeq 升序，紧贴本轮续写任务之前
  const depthNearRaw = chosenEntries
    .filter((e) => e.slot === 'depth_near')
    .sort((a, b) => a.injectionOrder - b.injectionOrder || a.orderSeq - b.orderSeq);

  // 4) after (injection_position=1 & depth===0 尾插条目 + chatHistory 之后的相对后置条目)：
  //    与 SillyTavern 原生组装顺序一致，D0 深度尾插紧贴历史末尾在前（按 injection_order 升序），相对后置条目按 prompt_order 顺序紧随其后
  const afterRaw = chosenEntries
    .filter((e) => e.slot === 'after')
    .sort((a, b) => {
      if (a.isAbsoluteDepth !== b.isAbsoluteDepth) {
        return a.isAbsoluteDepth ? -1 : 1;
      }
      if (a.isAbsoluteDepth) {
        return a.injectionOrder - b.injectionOrder || a.orderSeq - b.orderSeq;
      }
      return a.orderSeq - b.orderSeq;
    });

  // v4.2.2：创建单次请求共享的内存变量沙盒，先严格按原预设 prompt_order 顺序跑完所有已启用条目的 setvar/getvar 链；
  // 若某条目读取的跨条目变量被后续条目覆盖（如严格破限在后方覆写 seal_line），以只读模式安全回填最终变量值，绝不重复触发增减宏。
  const macroSandbox = createPresetMacroSandbox(ctx);
  const baseRuntimeCtx = {
    taskInput: String(taskInput || ''),
    lastProse: String(lastProse || ''),
  };
  const preEvaluatedById = new Map();
  const entryReadLogs = new Map();
  const orderedForMacroEval = [...chosenEntries].sort((a, b) => a.orderSeq - b.orderSeq);
  for (const entry of orderedForMacroEval) {
    const readLog = [];
    const evaluatedText = cleanPresetMacros(entry.content, ctx, book, macroSandbox, {
      ...baseRuntimeCtx,
      evalOpts: { readLog },
    });
    preEvaluatedById.set(entry.identifier, evaluatedText);
    if (readLog.length > 0) {
      entryReadLogs.set(entry.identifier, { entry, readLog });
    }
  }

  for (const { entry, readLog } of entryReadLogs.values()) {
    const hasLaterOverride = readLog.some(({ key, isGlobal, valAtRead }) => {
      const map = isGlobal ? macroSandbox.global : macroSandbox.local;
      const finalVal = map.has(key) ? String(map.get(key)) : '';
      return finalVal !== valAtRead;
    });
    if (hasLaterOverride) {
      const refreshedText = cleanPresetMacros(entry.content, ctx, book, macroSandbox, {
        ...baseRuntimeCtx,
        evalOpts: { readOnlyVars: true },
      });
      preEvaluatedById.set(entry.identifier, refreshedText);
    }
  }

  let totalWords = 0;
  const toCleanedMsgs = (list) => {
    const out = [];
    for (const entry of list) {
      const cleaned = preEvaluatedById.get(entry.identifier) || '';
      if (!cleaned) continue;
      totalWords += countPlainChars(cleaned);
      out.push({
        role: entry.role,
        content: cleaned,
        name: entry.name,
        slotLabel: entry.slotLabel,
      });
    }
    return out;
  };

  const beforeMessages = toCleanedMsgs(beforeRaw);
  const preHistoryMessages = toCleanedMsgs(preHistoryRaw);
  const depthDeepMessages = toCleanedMsgs(depthDeepRaw);
  const depthNearMessages = toCleanedMsgs(depthNearRaw);
  const afterMessages = toCleanedMsgs(afterRaw);

  // 提取位于整个消息栈最末尾的连续 assistant 引导条目，保留中间穿插的 user/assistant 确认轮次不变
  const trailingAssistantParts = [];
  while (afterMessages.length > 0 && afterMessages[afterMessages.length - 1].role === 'assistant') {
    trailingAssistantParts.unshift(afterMessages.pop().content);
  }

  let explicitPrefill = '';
  if (cfg.useAssistantPrefill && !slimUtilityCore) {
    const rawPrefill =
      cfg.customPrefillOverride !== null ? cfg.customPrefillOverride : assistantPrefill;
    explicitPrefill = cleanPresetMacros(rawPrefill, ctx, book, macroSandbox, {
      ...baseRuntimeCtx,
      evalOpts: { readOnlyVars: true },
    });
    totalWords += countPlainChars(explicitPrefill);
  }

  const prefillText = slimUtilityCore
    ? ''
    : mergePrefillSegments([...trailingAssistantParts, explicitPrefill]);

  const nonPrefillPromptCount =
    beforeMessages.length +
    preHistoryMessages.length +
    depthDeepMessages.length +
    depthNearMessages.length +
    afterMessages.length;
  const activeEntryCount = nonPrefillPromptCount + (prefillText ? 1 : 0);
  if (activeEntryCount === 0) {
    return emptyPayload;
  }

  const hasPromptEntries = nonPrefillPromptCount > 0;
  const replaceBaseSystem = cfg.systemPromptMode !== 'append' && hasPromptEntries;
  const liveResolvedName =
    sourceInfo.effectiveKey === PRESET_SOURCE_LIVE &&
    sourceInfo.resolvedName &&
    sourceInfo.resolvedName !== '当前预设'
      ? sourceInfo.resolvedName
      : '';
  const presetApiName =
    sourceInfo.effectiveKey !== PRESET_SOURCE_BUILTIN &&
    sourceInfo.effectiveKey !== PRESET_SOURCE_UPLOADED &&
    sourceInfo.effectiveKey !== PRESET_SOURCE_LIVE
      ? sourceInfo.effectiveKey
      : liveResolvedName;

  // OpenAI 兼容提示词后处理覆写逻辑：''=跟随酒馆/预设，'none'=强制清空不后处理，其余值直接覆盖
  const hasPostProcessingOverride = Boolean(cfg.postProcessingOverride);
  const resolvedPostProcessing = hasPostProcessingOverride
    ? cfg.postProcessingOverride === 'none'
      ? ''
      : cfg.postProcessingOverride
    : String(presetData.custom_prompt_post_processing ?? liveOai?.custom_prompt_post_processing ?? '').trim();

  // 检测当前生效预设的协议能力（正文 <content> 包裹、（）场外导演指令、预设字数契约）
  const assembledForProto = [
    ...beforeMessages.map((m) => m.content),
    ...depthDeepMessages.map((m) => m.content),
    ...afterMessages.map((m) => m.content),
    prefillText,
  ].join('\n');
  const usesContentTags = /<content\b[^>]*>/i.test(assembledForProto);
  const hasOocBracketProtocol = /场外指令优先|括号说明/.test(assembledForProto);
  const hasLengthContract = Boolean(String(macroSandbox.local.get('length_contract') || '').trim());

  const presetSettings = {
    squashSystemMessages:
      presetData.squash_system_messages !== undefined
        ? Boolean(presetData.squash_system_messages)
        : Boolean(liveOai?.squash_system_messages),
    useSysprompt:
      typeof presetData.use_sysprompt === 'boolean'
        ? presetData.use_sysprompt
        : typeof liveOai?.use_sysprompt === 'boolean'
        ? liveOai.use_sysprompt
        : undefined,
    customPromptPostProcessing: resolvedPostProcessing,
    hasPostProcessingOverride,
    isLivePreset: sourceInfo.effectiveKey === PRESET_SOURCE_LIVE,
    usesContentTags,
    hasOocBracketProtocol,
    hasLengthContract,
    activeTailName: activeTailEntry?.name || '',
    autoMatchedTailName,
    activeModel: resolvedModel,
    strictEscalated: Boolean(forceStrictEscalation),
    slimUtilityCore,
  };

  return {
    active: true,
    hasPromptEntries,
    isAutoSelected,
    viaRouteProfile: sourceInfo.viaRouteProfile,
    isBuiltinPreset: Boolean(sourceInfo.isBuiltinPreset),
    replaceBaseSystem,
    beforeMessages,
    preHistoryMessages,
    depthDeepMessages,
    depthNearMessages,
    afterMessages,
    prefillText,
    activeEntryCount,
    totalWords,
    presetLabel: sourceInfo.resolvedName,
    presetApiName,
    presetSettings,
    rawPresetData: presetData,
  };
}

export function describePresetBridgeStatus(ctx, settings) {
  const cfg = normalizePresetBridgeConfig(settings?.presetBridge);
  const promptPayload = cfg.enabled
    ? collectBorrowedPresetPayload({ ctx, settings, book: null, taskType: 'continue' })
    : {
        active: false,
        activeEntryCount: 0,
        replaceBaseSystem: false,
        viaRouteProfile: false,
        isBuiltinPreset: false,
        presetLabel: '',
      };

  let activeRegexCount = 0;
  if (cfg.regexEnabled && cfg.selectedRegexIds.length > 0) {
    const presetData = loadTavernPresetData(ctx, cfg.sourcePresetName, cfg, settings, 'continue');
    const allScripts = parsePresetRegexScripts(presetData, ctx, cfg);
    const selSet = new Set(cfg.selectedRegexIds);
    activeRegexCount = allScripts.filter((s) => s.valid && selSet.has(s.id)).length;
  }

  const promptCount = promptPayload.active ? promptPayload.activeEntryCount : 0;
  const anyActive = promptCount > 0 || activeRegexCount > 0;

  if (!anyActive) {
    return {
      active: false,
      promptCount: 0,
      regexCount: 0,
      replaceBaseSystem: false,
      viaRouteProfile: false,
      isBuiltinPreset: false,
      presetLabel: '',
      label: '内置默认提示词(兜底)',
    };
  }

  const parts = [];
  if (promptCount > 0) parts.push(`${promptCount}词`);
  if (activeRegexCount > 0) parts.push(`${activeRegexCount}正则`);
  const prefix = promptPayload.isBuiltinPreset
    ? '内置破甲预设'
    : promptPayload.viaRouteProfile
    ? '配置档预设'
    : '酒馆预设';

  return {
    active: true,
    promptCount,
    regexCount: activeRegexCount,
    replaceBaseSystem: Boolean(promptPayload.replaceBaseSystem),
    viaRouteProfile: Boolean(promptPayload.viaRouteProfile),
    isBuiltinPreset: Boolean(promptPayload.isBuiltinPreset),
    presetLabel: promptPayload.presetLabel || '',
    label: `${prefix}(${parts.join('/')})`,
  };
}
