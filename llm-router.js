/**
 * SillyTavern - Novel Studio 分任务模型路由与流式传输引擎 (llm-router.js v2.1.4)
 * 1. 联动酒馆内置 Connection Manager 扩展（ConnectionManagerRequestService.sendRequest），支持正副双通道及 8 项子任务覆盖；
 * 2. 支持正文创作主通道（continue / rewrite）实时流式吐字（同时兼容 ConnectionManager AsyncIterable 流与主连接 STREAM_TOKEN_RECEIVED 事件流，遇到不支持流式的接口自动无感回退非流式）；
 * 3. 在流式/非流式生成完成后，正文主通道自动串联执行酒馆预设正则清洗与标准词表误写自愈，后台分析提炼副通道（summary / volume_summary / threads / worldinfo / voice / consistency）100% 物理隔离。
 */

import { stripReasoningAndFences, detectLLMRefusal } from './extractors.js';
import { applyBorrowedRegexScripts, collectBorrowedPresetPayload } from './preset-bridge.js';
import { enforceGlossaryOnProseText } from './consistency.js';
import { formatStreamingPreview } from './context-engine.js';

export const TASK_META = Object.freeze({
  continue: { label: '按节拍定向续写', channel: 'prose' },
  rewrite: { label: '划词与局部改写', channel: 'prose' },
  insert: { label: '光标处原地插写', channel: 'prose' },
  branches: { label: '卡文三走向提案', channel: 'utility' },
  beats: { label: '章节场景节拍拆解', channel: 'utility' },
  summary: { label: '故事圣经与章节摘要', channel: 'utility' },
  volume_summary: { label: '分卷宏观归档合成', channel: 'utility' },
  threads: { label: '线索与伏笔盘点', channel: 'utility' },
  worldinfo: { label: '世界书新设定提取', channel: 'utility' },
  ingest: { label: '全书批量拆书提炼', channel: 'utility' },
  planner: { label: '全书总纲与后续大纲规划', channel: 'utility' },
  voice: { label: '样章笔触标本提炼', channel: 'utility' },
  consistency: { label: '全书专名与称谓巡检', channel: 'utility' },
});

const activeAbortControllers = new Set();
const activeMainStreamAborters = new Set();
let lastProseRegexReport = { appliedCount: 0, hitCount: 0, hitNames: [] };
let lastProseGlossaryReport = { fixedHits: 0, fixedTerms: [] };
let lastTransportDiagnostics = null;

export function getLastProseRegexReport() {
  return lastProseRegexReport;
}

export function getLastProseGlossaryReport() {
  return lastProseGlossaryReport;
}

export function getLastTransportDiagnostics() {
  return lastTransportDiagnostics;
}

export function isConnectionManagerAvailable(ctx) {
  return Boolean(
    ctx?.ConnectionManagerRequestService &&
      typeof ctx.ConnectionManagerRequestService.sendRequest === 'function'
  );
}

export function listConnectionProfiles(ctx) {
  const rawProfiles = ctx?.extensionSettings?.connectionManager?.profiles;
  if (!Array.isArray(rawProfiles)) return [];

  return rawProfiles
    .filter((p) => p && typeof p === 'object' && p.id)
    .map((p) => {
      const api = String(p.api || '').trim();
      const model = String(p.model || p['model-id'] || '').trim();
      const name = String(p.name || p.id).trim();
      const hasApi = Boolean(api);
      const detailParts = [model, api].filter(Boolean);
      const displayLabel = hasApi
        ? `${name}${detailParts.length ? ` (${detailParts.join(' · ')})` : ''}`
        : `${name} [未设置 API 源]`;
      return {
        id: String(p.id),
        name,
        api,
        model,
        preset: String(p.preset || ''),
        promptPostProcessing: String(p['prompt-post-processing'] || '').trim(),
        hasApi,
        displayLabel,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export function resolveProfileIdForTask(settings, taskType = 'continue') {
  const overrides = settings?.taskProfileOverrides || {};
  const specific = String(overrides[taskType] || '').trim();
  if (specific && specific !== '__INHERIT__') {
    if (specific === '__MAIN_API__') return '';
    return specific;
  }

  const meta = TASK_META[taskType] || TASK_META.continue;
  if (meta.channel === 'prose') {
    return String(settings?.proseProfileId || '').trim();
  }
  return String(settings?.utilityProfileId || '').trim();
}

export function unwrapCMResponse(res) {
  if (res === null || res === undefined) return '';
  if (typeof res === 'string') return res;
  if (typeof res === 'object') {
    if (typeof res.content === 'string') return res.content;
    if (typeof res.text === 'string') return res.text;
    if (typeof res.response === 'string') return res.response;
    const choiceMsg = res.choices?.[0]?.message?.content ?? res.choices?.[0]?.text;
    if (typeof choiceMsg === 'string') return choiceMsg;
  }
  return String(res);
}

export function canAbortActiveRequest() {
  return activeAbortControllers.size > 0 || activeMainStreamAborters.size > 0;
}

export function abortActiveRoutedRequest() {
  let aborted = false;
  for (const ctrl of [...activeAbortControllers]) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
    activeAbortControllers.delete(ctrl);
    aborted = true;
  }
  for (const fn of [...activeMainStreamAborters]) {
    try {
      fn();
    } catch {
      // ignore
    }
    activeMainStreamAborters.delete(fn);
    aborted = true;
  }
  return aborted;
}

export function describeTaskRoute(ctx, settings, taskType = 'continue') {
  const profileId = resolveProfileIdForTask(settings, taskType);
  if (!profileId || !isConnectionManagerAvailable(ctx)) {
    return { mode: 'main', profile: null, badgeText: '主连接' };
  }
  const profiles = listConnectionProfiles(ctx);
  const found = profiles.find((p) => p.id === profileId);
  if (!found || !found.hasApi) {
    return { mode: 'fallback_main', profile: null, badgeText: '主连接 (回退)' };
  }
  return {
    mode: 'profile',
    profile: found,
    badgeText: found.name,
  };
}

const CHAT_COMPLETION_SOURCE_MODEL_FIELD = Object.freeze({
  openai: 'openai_model',
  claude: 'claude_model',
  makersuite: 'google_model',
  vertexai: 'vertexai_model',
  openrouter: 'openrouter_model',
  ai21: 'ai21_model',
  mistralai: 'mistralai_model',
  custom: 'custom_model',
  cohere: 'cohere_model',
  perplexity: 'perplexity_model',
  groq: 'groq_model',
  siliconflow: 'siliconflow_model',
  minimax: 'minimax_model',
  electronhub: 'electronhub_model',
  chutes: 'chutes_model',
  nanogpt: 'nanogpt_model',
  deepseek: 'deepseek_model',
  aimlapi: 'aimlapi_model',
  xai: 'xai_model',
  pollinations: 'pollinations_model',
  cometapi: 'cometapi_model',
  moonshot: 'moonshot_model',
  fireworks: 'fireworks_model',
  azure_openai: 'azure_openai_model',
  zai: 'zai_model',
  workers_ai: 'workers_ai_model',
});

/**
 * 与 SillyTavern 原生 ChatCompletion.squashSystemMessages() 对齐：
 * 仅合并相邻且不带 name 字段的 system 消息（使用换行符拼接），保留 user/assistant 轮次边界不变。
 */
export function squashConsecutiveSystemMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const squashed = [];
  let lastMsg = null;

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue;
    const role = raw.role || 'system';
    const content = String(raw.content ?? '');
    if (role === 'system' && !content.trim()) continue;

    const msg = { ...raw, role, content };
    const canSquash = msg.role === 'system' && !msg.name;
    if (canSquash && lastMsg && lastMsg.role === 'system' && !lastMsg.name) {
      lastMsg.content = `${lastMsg.content}\n${msg.content}`;
    } else {
      squashed.push(msg);
      lastMsg = msg;
    }
  }
  return squashed;
}

/**
 * 解析当前酒馆主连接（含 OpenAI 兼容 custom 及全部内置 Chat Completion 源）实际激活的模型名
 */
export function resolveMainChatCompletionModel(ctx, oaiSettings = null) {
  const oai =
    oaiSettings && typeof oaiSettings === 'object'
      ? oaiSettings
      : ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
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
  const field = CHAT_COMPLETION_SOURCE_MODEL_FIELD[source];
  if (field && typeof oai[field] === 'string' && oai[field].trim()) {
    return oai[field].trim();
  }
  return String(oai.custom_model || oai.openai_model || '').trim();
}

function safeSubstituteSTParams(ctx, rawValue) {
  const str = String(rawValue ?? '');
  if (!str) return '';
  if (typeof ctx?.substituteParams === 'function') {
    try {
      return ctx.substituteParams(str);
    } catch {
      return str;
    }
  }
  return str;
}

function readFiniteNum(...candidates) {
  for (const v of candidates) {
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/**
 * 构建与原生 SillyTavern 完全对齐的主连接 ChatCompletion 请求载荷：
 * - 补齐 chat_completion_source / model / custom_url / reverse_proxy / custom_include_* / custom_prompt_post_processing
 * - 显式透传预设或主界面的 use_sysprompt（防止 ChatCompletionService.createRequestData 强行覆写为 true）
 * - 透传采样参数（temperature / top_p / top_k / frequency_penalty / presence_penalty / min_p / repetition_penalty / seed）
 */
export function buildMainChatCompletionRequestData({
  ctx = null,
  messages = [],
  stream = false,
  maxTokens = 4096,
  presetPayload = null,
}) {
  const oai =
    ctx?.chatCompletionSettings && typeof ctx.chatCompletionSettings === 'object'
      ? ctx.chatCompletionSettings
      : {};
  const preset =
    presetPayload?.rawPresetData && typeof presetPayload.rawPresetData === 'object'
      ? presetPayload.rawPresetData
      : {};
  const isLive = Boolean(presetPayload?.presetSettings?.isLivePreset);

  const source = String(oai.chat_completion_source || '').trim();
  const model = resolveMainChatCompletionModel(ctx, oai);
  const hasPostProcOverride = Boolean(presetPayload?.presetSettings?.hasPostProcessingOverride);
  const postProcessing = hasPostProcOverride
    ? String(presetPayload?.presetSettings?.customPromptPostProcessing || '').trim()
    : String(
        presetPayload?.presetSettings?.customPromptPostProcessing ||
          oai.custom_prompt_post_processing ||
          ''
      ).trim();

  const effectiveUseSysprompt =
    typeof presetPayload?.presetSettings?.useSysprompt === 'boolean'
      ? presetPayload.presetSettings.useSysprompt
      : typeof oai.use_sysprompt === 'boolean'
      ? oai.use_sysprompt
      : undefined;

  const payload = {
    messages,
    stream: Boolean(stream),
    max_tokens: maxTokens,
  };

  if (source) payload.chat_completion_source = source;
  if (model) payload.model = model;
  if (hasPostProcOverride || postProcessing) {
    payload.custom_prompt_post_processing = postProcessing;
  }
  if (effectiveUseSysprompt !== undefined) payload.use_sysprompt = effectiveUseSysprompt;

  // OpenAI 兼容（custom）连接关键字段透传
  if (source === 'custom' || (!source && oai.custom_url)) {
    if (oai.custom_url) payload.custom_url = String(oai.custom_url);
    const incBody = safeSubstituteSTParams(ctx, oai.custom_include_body);
    const excBody = safeSubstituteSTParams(ctx, oai.custom_exclude_body);
    const incHeaders = safeSubstituteSTParams(ctx, oai.custom_include_headers);
    if (incBody) payload.custom_include_body = incBody;
    if (excBody) payload.custom_exclude_body = excBody;
    if (incHeaders) payload.custom_include_headers = incHeaders;
  }

  if (oai.reverse_proxy) {
    payload.reverse_proxy = String(oai.reverse_proxy);
    if (oai.proxy_password) payload.proxy_password = String(oai.proxy_password);
  }

  // 采样参数（实时预设优先读取 live oai_settings，本地/指定预设优先读取 preset 对象）
  const temperature = isLive
    ? readFiniteNum(oai.temp_openai, preset.temperature)
    : readFiniteNum(preset.temperature, oai.temp_openai);
  const topP = isLive
    ? readFiniteNum(oai.top_p_openai, preset.top_p)
    : readFiniteNum(preset.top_p, oai.top_p_openai);
  const freqPen = isLive
    ? readFiniteNum(oai.freq_pen_openai, preset.frequency_penalty)
    : readFiniteNum(preset.frequency_penalty, oai.freq_pen_openai);
  const presPen = isLive
    ? readFiniteNum(oai.pres_pen_openai, preset.presence_penalty)
    : readFiniteNum(preset.presence_penalty, oai.pres_pen_openai);
  const topK = isLive
    ? readFiniteNum(oai.top_k_openai, preset.top_k)
    : readFiniteNum(preset.top_k, oai.top_k_openai);
  const minP = isLive
    ? readFiniteNum(oai.min_p_openai, preset.min_p)
    : readFiniteNum(preset.min_p, oai.min_p_openai);
  const repPen = isLive
    ? readFiniteNum(oai.repetition_penalty_openai, preset.repetition_penalty)
    : readFiniteNum(preset.repetition_penalty, oai.repetition_penalty_openai);
  const seed = isLive
    ? readFiniteNum(oai.seed, preset.seed)
    : readFiniteNum(preset.seed, oai.seed);

  if (temperature !== undefined) payload.temperature = temperature;
  if (topP !== undefined) payload.top_p = topP;
  if (freqPen !== undefined) payload.frequency_penalty = freqPen;
  if (presPen !== undefined) payload.presence_penalty = presPen;
  if (topK !== undefined && topK > 0) payload.top_k = topK;
  if (minP !== undefined && minP > 0) payload.min_p = minP;
  if (repPen !== undefined && repPen > 0 && repPen !== 1) payload.repetition_penalty = repPen;
  if (seed !== undefined && seed >= 0) payload.seed = Math.floor(seed);

  const showThoughts = isLive
    ? oai.show_thoughts ?? preset.show_thoughts
    : preset.show_thoughts ?? oai.show_thoughts;
  if (typeof showThoughts === 'boolean') payload.include_reasoning = showThoughts;

  const reasoningEffort = String(
    (isLive ? oai.reasoning_effort ?? preset.reasoning_effort : preset.reasoning_effort ?? oai.reasoning_effort) || ''
  ).trim();
  if (reasoningEffort && reasoningEffort !== 'auto') {
    payload.reasoning_effort = reasoningEffort;
  }

  const verbosity = String(
    (isLive ? oai.verbosity ?? preset.verbosity : preset.verbosity ?? oai.verbosity) || ''
  ).trim();
  if (verbosity && verbosity !== 'auto') {
    payload.verbosity = verbosity;
  }

  const namesBehavior = isLive
    ? readFiniteNum(oai.names_behavior, preset.names_behavior)
    : readFiniteNum(preset.names_behavior, oai.names_behavior);
  if (namesBehavior !== undefined) {
    payload.names_behavior = Math.floor(namesBehavior);
  }

  return payload;
}

export function buildFinalMessagesAndRawPayload({
  taskType = 'continue',
  systemPrompt = '',
  prompt = '',
  promptSegments = null,
  presetPayload = null,
}) {
  const meta = TASK_META[taskType] || TASK_META.continue;
  // v4.0.2：全任务均允许携带用户完整预设与破限（不再屏蔽后台拆书/摘要/文风任务）
  const allowPreset = Boolean(presetPayload?.active);
  const isProseTask = meta.channel === 'prose';

  const cleanSys = String(systemPrompt || '').trim();
  const cleanUser = String(prompt || '').trim();
  const storyAssistant = String(promptSegments?.storyAssistantBlock || '').trim();

  if (!allowPreset) {
    const messages = [];
    if (cleanSys) messages.push({ role: 'system', content: cleanSys });
    if (storyAssistant && promptSegments) {
      const bg = String(promptSegments.backgroundBlock || '').trim();
      const task = String(promptSegments.taskBlock || '').trim();
      if (bg) messages.push({ role: 'user', content: bg });
      messages.push({ role: 'assistant', content: storyAssistant });
      if (task) messages.push({ role: 'user', content: task });
    } else {
      messages.push({ role: 'user', content: cleanUser });
    }
    return {
      messages,
      rawSystemPrompt: cleanSys,
      rawPrompt: cleanUser,
      rawPrefill: '',
    };
  }

  const before = Array.isArray(presetPayload.beforeMessages) ? presetPayload.beforeMessages : [];
  const preHistory = Array.isArray(presetPayload.preHistoryMessages)
    ? presetPayload.preHistoryMessages
    : [];
  const depthDeep = Array.isArray(presetPayload.depthDeepMessages) ? presetPayload.depthDeepMessages : [];
  const depthNear = Array.isArray(presetPayload.depthNearMessages) ? presetPayload.depthNearMessages : [];
  const after = Array.isArray(presetPayload.afterMessages) ? presetPayload.afterMessages : [];
  const prefill = String(presetPayload.prefillText || '').trim();

  let messages = [];
  const pushRoleMsg = (role, content) => {
    const c = String(content || '').trim();
    if (!c) return;
    messages.push({ role: role || 'system', content: c });
  };

  if (isProseTask && !presetPayload.replaceBaseSystem) {
    // 叠加模式（append）：先放工作台默认系统指令，再接预设前置词条
    if (cleanSys) pushRoleMsg('system', cleanSys);
    for (const m of before) pushRoleMsg(m?.role || 'system', m?.content);
  } else {
    // 预设主导模式（replace_base）及后台任务：预设前置破限/主系统词条始终居于第 1 位，其后再附本书补充文风或 JSON 任务说明
    for (const m of before) pushRoleMsg(m?.role || 'system', m?.content);
    if (cleanSys) pushRoleMsg('system', cleanSys);
  }

  const hasSegmentedLayout = Boolean(
    promptSegments &&
      typeof promptSegments === 'object' &&
      (storyAssistant || depthDeep.length > 0 || depthNear.length > 0 || preHistory.length > 0)
  );

  const storyHistoryTurns =
    Array.isArray(promptSegments?.storyHistoryTurns) && promptSegments.storyHistoryTurns.length >= 2
      ? promptSegments.storyHistoryTurns.filter((t) => t && String(t.content || '').trim())
      : null;

  const pushStoryWithDepths = (taskText) => {
    if (storyHistoryTurns && storyHistoryTurns.length >= 2) {
      // 多轮已合规历史示范：前序轮次置于 depthDeep 之前，确保 depthDeep (D2) 严格落在「最后一条 assistant + 本轮 user 指令」前的精确深度 2
      for (let i = 0; i < storyHistoryTurns.length - 1; i++) {
        pushRoleMsg(storyHistoryTurns[i].role || 'assistant', storyHistoryTurns[i].content);
      }
      for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
      const lastTurn = storyHistoryTurns[storyHistoryTurns.length - 1];
      pushRoleMsg(lastTurn.role || 'assistant', lastTurn.content);
      for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', taskText || '请紧接上文自然续写下一段正文。');
      return;
    }
    for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('assistant', storyAssistant);
    for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('user', taskText || '请紧接上文自然续写下一段正文。');
  };

  if (!hasSegmentedLayout) {
    for (const m of preHistory) pushRoleMsg(m?.role || 'system', m?.content);
    for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
    for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('user', cleanUser);
  } else if (preHistory.length > 0) {
    // v4.2.2 / v4.3.0 原生酒馆破甲槽位对齐：
    // 资料区背景（世界书/角色卡/记忆）落位在原预设 Marker 处（system），其后紧接「破限回应 / 配合」多轮对话，
    // 破限确认结束后零打断直入 chatHistory（前序合规轮次 -> depth_deep(D2) -> 末段上文 assistant -> depth_near -> 本轮指令 user）
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const recent = String(promptSegments.recentProseBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();
    if (bg) pushRoleMsg('system', bg);
    for (const m of preHistory) pushRoleMsg(m?.role || 'system', m?.content);
    if (storyAssistant || storyHistoryTurns) {
      pushStoryWithDepths(task);
    } else if (recent && depthNear.length > 0) {
      for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', recent);
      for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', task || cleanUser);
    } else {
      for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
      for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', [recent, task].filter(Boolean).join('\n\n') || cleanUser);
    }
  } else if (storyAssistant || storyHistoryTurns) {
    // v3.0 / v4.3.0 沉浸续接布局：背景档案(user) -> 前序轮次 -> depth_deep(D2) -> 末段上文(assistant) -> depth_near -> 极简导演指令(user)
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();
    pushRoleMsg('user', bg || '请参考上文继续推进故事。');
    pushStoryWithDepths(task);
  } else {
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const recent = String(promptSegments.recentProseBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();

    if (depthDeep.length > 0 && depthNear.length > 0) {
      pushRoleMsg('user', bg);
      for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', recent);
      for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', task);
    } else if (depthDeep.length > 0) {
      pushRoleMsg('user', bg);
      for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', [recent, task].filter(Boolean).join('\n\n'));
    } else {
      pushRoleMsg('user', [bg, recent].filter(Boolean).join('\n\n'));
      for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
      pushRoleMsg('user', task);
    }
  }

  for (const m of after) {
    pushRoleMsg(m?.role || 'system', m?.content);
  }

  if (prefill) {
    if (messages.length > 0 && messages[messages.length - 1].role === 'assistant') {
      const prev = messages[messages.length - 1].content;
      if (prev !== prefill && !prev.endsWith(prefill)) {
        messages[messages.length - 1].content = prefill.startsWith(prev)
          ? prefill
          : `${prev}\n${prefill}`;
      }
    } else {
      pushRoleMsg('assistant', prefill);
    }
  }

  // 与 SillyTavern 原生对齐：若当前预设勾选了「压缩系统消息 (squash_system_messages)」，合并连续 system 消息
  if (presetPayload?.presetSettings?.squashSystemMessages) {
    messages = squashConsecutiveSystemMessages(messages);
  }

  const effectivePrefill =
    messages.length > 0 && messages[messages.length - 1].role === 'assistant'
      ? messages[messages.length - 1].content
      : prefill;

  // 同时构建供不支持多消息数组的旧版后端（如纯文本补全 generateRaw 回退）使用的保序扁平载荷
  const beforeBlocks = before.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const preHistoryBlocks = preHistory.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const depthDeepBlocks = depthDeep.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const depthNearBlocks = depthNear.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const afterBlocks = after.map((m) => String(m?.content || '').trim()).filter(Boolean);

  const rawSystemPrompt =
    isProseTask && !presetPayload.replaceBaseSystem
      ? [cleanSys, ...beforeBlocks].filter(Boolean).join('\n\n')
      : [...beforeBlocks, cleanSys].filter(Boolean).join('\n\n');
  let rawPrompt = '';
  if (hasSegmentedLayout) {
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const recent = storyAssistant || String(promptSegments.recentProseBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();
    rawPrompt = [bg, ...preHistoryBlocks, ...depthDeepBlocks, recent, ...depthNearBlocks, task, ...afterBlocks]
      .filter(Boolean)
      .join('\n\n');
  } else {
    rawPrompt = [...preHistoryBlocks, ...depthDeepBlocks, ...depthNearBlocks, cleanUser, ...afterBlocks]
      .filter(Boolean)
      .join('\n\n');
  }

  return {
    messages,
    rawSystemPrompt,
    rawPrompt,
    rawPrefill: effectivePrefill,
  };
}

async function nextChunkWithIdleTimeout(iterator, idleTimeoutMs, signal) {
  const limit = Math.max(20, Number(idleTimeoutMs) || 90000);
  let timerId = null;
  let onAbort = null;
  try {
    return await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const abortErr = new Error('AbortError');
        abortErr.name = 'AbortError';
        return reject(abortErr);
      }
      timerId = setTimeout(() => {
        const err = new Error(`流式响应空闲超时（超过 ${Math.round(limit / 1000)} 秒未收到新数据，可能已断流）`);
        err.name = 'StreamIdleTimeoutError';
        reject(err);
      }, limit);
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          const abortErr = new Error('AbortError');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      Promise.resolve(iterator.next()).then(resolve, reject);
    });
  } finally {
    if (timerId !== null) clearTimeout(timerId);
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * 消费 ConnectionManagerRequestService 流式响应（兼容酒馆原生累积式 { text, reasoning, swipes } 与增量式 delta / 字符串块，并附带空闲断流超时保护）
 */
async function consumeCMStreamResult(
  streamCandidate,
  { stripThink, rawPrefill, onStreamChunk, signal, idleTimeoutMs = 90000 }
) {
  const iterable = typeof streamCandidate === 'function' ? await streamCandidate() : streamCandidate;
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') {
    return null;
  }

  let accumulatedText = '';
  let accumulatedReasoning = '';
  const iterator = iterable[Symbol.asyncIterator]();

  try {
    while (true) {
      const step = await nextChunkWithIdleTimeout(iterator, idleTimeoutMs, signal);
      if (step?.done) break;
      const chunk = step?.value;

      if (signal?.aborted) {
        const abortErr = new Error('AbortError');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      if (chunk === null || chunk === undefined) continue;

      if (typeof chunk === 'string') {
        if (accumulatedText && chunk.length >= accumulatedText.length && chunk.startsWith(accumulatedText)) {
          accumulatedText = chunk;
        } else {
          accumulatedText += chunk;
        }
      } else if (typeof chunk === 'object') {
        // 1. OpenAI SSE delta 格式
        const deltaContent = chunk.choices?.[0]?.delta?.content;
        const deltaReasoning =
          chunk.choices?.[0]?.delta?.reasoning_content ?? chunk.choices?.[0]?.delta?.reasoning;
        if (typeof deltaContent === 'string' || typeof deltaReasoning === 'string') {
          if (typeof deltaReasoning === 'string') accumulatedReasoning += deltaReasoning;
          if (typeof deltaContent === 'string') accumulatedText += deltaContent;
        } else if ('swipes' in chunk || 'reasoning' in chunk || 'state' in chunk) {
          // 2. SillyTavern 原生 StreamResponse 累积快照格式 ({ text, reasoning, swipes, state })
          if (typeof chunk.text === 'string') accumulatedText = chunk.text;
          if (typeof chunk.reasoning === 'string') accumulatedReasoning = chunk.reasoning;
        } else {
          // 3. 通用对象块（自动识别累积或增量）
          const piece = chunk.text ?? chunk.content ?? chunk.response ?? '';
          if (typeof piece === 'string' && piece) {
            if (accumulatedText && piece.length >= accumulatedText.length && piece.startsWith(accumulatedText)) {
              accumulatedText = piece;
            } else {
              accumulatedText += piece;
            }
          }
        }
      }

      if (typeof onStreamChunk === 'function') {
        const combinedForPreview = accumulatedReasoning
          ? `<thinking>${accumulatedReasoning}</thinking>\n${accumulatedText}`
          : accumulatedText;
        const previewState = formatStreamingPreview(combinedForPreview, stripThink, rawPrefill);
        onStreamChunk({
          rawText: accumulatedText,
          ...previewState,
        });
      }
    }
  } catch (err) {
    try {
      iterator.return?.().catch?.(() => {});
    } catch {
      // ignore
    }
    throw err;
  }

  return accumulatedText;
}

/**
 * 识别上游接口因不支持以 assistant 消息结尾（Prefill 不兼容，如部分原生 OpenAI / Gemini / DeepSeek 兼容端点）而抛出的 400 类请求错误
 */
export function isTrailingAssistantIncompatibleError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return false;
  if (err?.name === 'AbortError' || msg.includes('abort')) return false;
  if (/stream(?:ing)?\s+(?:is\s+)?not\s+supported/i.test(msg)) return false;

  return (
    /prefill/i.test(msg) ||
    /(?:last|final|trailing)\s+message/i.test(msg) ||
    /end\s+with\s+(?:a\s+)?user/i.test(msg) ||
    /cannot\s+end\s+with\s+(?:an?\s+)?assistant/i.test(msg) ||
    /assistant\s+message\s+(?:at\s+the\s+end|cannot\s+be\s+last|not\s+allowed|unsupported)/i.test(
      msg
    ) ||
    /role\s*['":=]?\s*assistant.*(?:not\s+supported|invalid|unexpected|last)/i.test(msg) ||
    /(?:400|bad\s+request|invalid_request_error).*(?:assistant|role|turn|alternat)/i.test(msg)
  );
}

function stripTrailingAssistantMessages(msgs) {
  if (!Array.isArray(msgs)) return [];
  const copy = [...msgs];
  while (copy.length > 1 && copy[copy.length - 1]?.role === 'assistant') {
    copy.pop();
  }
  return copy;
}

function isTransientLLMError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  if (!msg) return false;
  if (err?.name === 'AbortError' || msg.includes('abort') || msg.includes('手动中止')) return false;
  return (
    /\b(?:429|500|502|503|504|520|522|524)\b/.test(msg) ||
    /no message generated|empty response|overloaded|rate\s*limit|bad gateway|gateway timeout|service unavailable|timed?\s*out|econnreset|failed to fetch|networkerror/i.test(
      msg
    )
  );
}

function waitMsAbortable(ms, signal) {
  const delay = Math.max(0, Number(ms) || 0);
  if (delay === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('已手动中止当前生成请求'));
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error('已手动中止当前生成请求'));
    };
    const cleanup = () => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function runWithTransientRetry(fn, { maxRetries = 2, baseDelayMs = 1500, signal = null } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new Error('已手动中止当前生成请求');
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < maxRetries && isTransientLLMError(err)) {
        const waitMs = baseDelayMs * (attempt + 1);
        console.warn(`[NovelStudio] 检测到上游瞬时异常 (${err?.message || err})，${waitMs}ms 后自动第 ${attempt + 1} 次重试...`);
        await waitMsAbortable(waitMs, signal);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function executeRoutedLLMRequest({
  ctx,
  settings,
  book = null,
  taskType = 'continue',
  systemPrompt = '',
  prompt = '',
  promptSegments = null,
  presetPayload = null,
  skipRegexPostProcess = false,
  maxTokensOverride = null,
  retryBaseDelayMs = 1500,
  streamIdleTimeoutMs = 90000,
  onStreamChunk = null,
  onFallbackWarn = null,
  onAbortableChange = null,
  isStrictEscalationRetry = false,
}) {
  if (!ctx) {
    throw new Error('未能获取到 SillyTavern 上下文对象');
  }

  const meta = TASK_META[taskType] || TASK_META.continue;
  const targetProfileId = resolveProfileIdForTask(settings, taskType);
  const stripThink = settings?.stripThinkTags !== false;
  const wantStream =
    meta.channel === 'prose' &&
    settings?.enableStreaming !== false &&
    typeof onStreamChunk === 'function' &&
    !skipRegexPostProcess;

  if (meta.channel === 'prose') {
    lastProseRegexReport = { appliedCount: 0, hitCount: 0, hitNames: [] };
    lastProseGlossaryReport = { fixedHits: 0, fixedTerms: [] };
  }

  const builtPayload = buildFinalMessagesAndRawPayload({
    taskType,
    systemPrompt,
    prompt,
    promptSegments,
    presetPayload,
  });
  let messages = builtPayload.messages;
  const { rawSystemPrompt, rawPrompt, rawPrefill } = builtPayload;

  // 可选兼容钩子：触发酒馆原生 CHAT_COMPLETION_PROMPT_READY 事件，兼容依赖该事件的第三方破甲/后处理脚本
  const promptReadyEventName =
    ctx?.event_types?.CHAT_COMPLETION_PROMPT_READY || ctx?.eventTypes?.CHAT_COMPLETION_PROMPT_READY;
  if (
    meta.channel === 'prose' &&
    Boolean(settings?.presetBridge?.emitPromptReadyEvent) &&
    promptReadyEventName &&
    typeof ctx?.eventSource?.emit === 'function'
  ) {
    try {
      const eventData = {
        chat: messages.map((m) => ({ ...m })),
        dryRun: false,
      };
      await ctx.eventSource.emit(promptReadyEventName, eventData);
      if (Array.isArray(eventData.chat) && eventData.chat.length > 0) {
        messages = eventData.chat;
      }
    } catch (hookErr) {
      console.warn('[NovelStudio] CHAT_COMPLETION_PROMPT_READY 钩子执行异常（已忽略）:', hookErr);
    }
  }

  const pSet = presetPayload?.presetSettings || null;
  const hasPostProcOverride = Boolean(pSet?.hasPostProcessingOverride);
  const effectiveDefaultPostProc = hasPostProcOverride
    ? String(pSet?.customPromptPostProcessing || '').trim()
    : String(
        pSet?.customPromptPostProcessing ||
          ctx?.chatCompletionSettings?.custom_prompt_post_processing ||
          ''
      ).trim();

  lastTransportDiagnostics = {
    taskType,
    transport: 'pending',
    chatCompletionSource: String(ctx?.chatCompletionSettings?.chat_completion_source || ''),
    model: resolveMainChatCompletionModel(ctx),
    postProcessing: effectiveDefaultPostProc,
    useSysprompt:
      typeof pSet?.useSysprompt === 'boolean'
        ? pSet.useSysprompt
        : typeof ctx?.chatCompletionSettings?.use_sysprompt === 'boolean'
        ? ctx.chatCompletionSettings.use_sysprompt
        : undefined,
    squashSystemMessages: Boolean(pSet?.squashSystemMessages),
    activeTailName: String(pSet?.activeTailName || ''),
    autoMatchedTailName: String(pSet?.autoMatchedTailName || ''),
    strictEscalated: Boolean(pSet?.strictEscalated || isStrictEscalationRetry),
    autoEscalatedStrict: Boolean(isStrictEscalationRetry),
    slimUtilityCore: Boolean(pSet?.slimUtilityCore),
    refusalDetected: false,
    refusalReason: '',
    messageCount: messages.length,
    strippedPrefill: false,
    fallbackReason: '',
    timestamp: Date.now(),
  };

  let lastRawOutputForRefusal = '';
  const finalizeOutput = (rawStr) => {
    lastRawOutputForRefusal = String(rawStr ?? '');
    const baseCleaned = cleanText(rawStr, stripThink);
    if (meta.channel !== 'prose' || skipRegexPostProcess) {
      return baseCleaned;
    }
    const rxRes = applyBorrowedRegexScripts({
      text: baseCleaned,
      ctx,
      settings,
      book,
      taskType,
    });
    lastProseRegexReport = {
      appliedCount: rxRes.appliedCount,
      hitCount: rxRes.hitCount,
      hitNames: rxRes.hitNames,
    };

    const glsRes = enforceGlossaryOnProseText(
      rxRes.text,
      book,
      settings?.autoEnforceGlossaryOnProse !== false
    );
    lastProseGlossaryReport = {
      fixedHits: glsRes.fixedHits,
      fixedTerms: glsRes.fixedTerms,
    };
    return glsRes.text;
  };

  const maybeAutoEscalateOnRefusal = async (finalOutput) => {
    if (meta.channel !== 'prose' || skipRegexPostProcess) {
      return finalOutput;
    }
    const refusal = detectLLMRefusal(finalOutput, lastRawOutputForRefusal);
    lastTransportDiagnostics = {
      ...lastTransportDiagnostics,
      refusalDetected: refusal.refused,
      refusalReason: refusal.reason,
    };

    const canAutoEscalate =
      refusal.refused &&
      !isStrictEscalationRetry &&
      settings?.presetBridge?.autoEscalateStrictOnRefusal !== false &&
      Boolean(presetPayload?.active) &&
      !Boolean(presetPayload?.presetSettings?.strictEscalated);

    if (!canAutoEscalate) {
      return finalOutput;
    }

    onFallbackWarn?.(
      `检测到模型疑似拒答（${refusal.reason}），已自动启用「严格破限〖严〗+ 断稿接笔」升档重试…`
    );

    const escalatedPreset = collectBorrowedPresetPayload({
      ctx,
      settings,
      book,
      taskType,
      taskInput: String(promptSegments?.taskBlock || prompt || '').slice(0, 1200),
      lastProse: String(promptSegments?.storyAssistantBlock || '').slice(-1200),
      forceStrictEscalation: true,
    });

    if (!escalatedPreset?.active) {
      return finalOutput;
    }

    return await executeRoutedLLMRequest({
      ctx,
      settings,
      book,
      taskType,
      systemPrompt,
      prompt,
      promptSegments,
      presetPayload: escalatedPreset,
      skipRegexPostProcess,
      maxTokensOverride,
      retryBaseDelayMs,
      streamIdleTimeoutMs,
      onStreamChunk,
      onFallbackWarn,
      onAbortableChange,
      isStrictEscalationRetry: true,
    });
  };

  const hasTrailingAssistant =
    messages.length > 1 && messages[messages.length - 1]?.role === 'assistant';

  if (targetProfileId) {
    const cmReady = isConnectionManagerAvailable(ctx);
    const profiles = cmReady ? listConnectionProfiles(ctx) : [];
    const targetProfile = profiles.find((p) => p.id === targetProfileId);

    if (cmReady && targetProfile && targetProfile.hasApi) {
      const baseUtilMax = Math.max(512, Number(settings?.utilityMaxTokens) || 2048);
      const needsLargerJsonBudget = ['ingest', 'planner', 'worldinfo', 'consistency', 'summary'].includes(taskType);
      const defaultMax =
        meta.channel === 'prose'
          ? Math.max(512, Number(settings?.proseMaxTokens) || 4096)
          : needsLargerJsonBudget
          ? Math.max(baseUtilMax, 6144)
          : baseUtilMax;
      const maxTokens = Number(maxTokensOverride) > 0 ? Number(maxTokensOverride) : defaultMax;

      const cmOverridePayload = {};
      if (typeof presetPayload?.presetSettings?.useSysprompt === 'boolean') {
        cmOverridePayload.use_sysprompt = presetPayload.presetSettings.useSysprompt;
      }
      if (hasPostProcOverride) {
        cmOverridePayload.custom_prompt_post_processing =
          presetPayload.presetSettings.customPromptPostProcessing;
      } else if (
        !targetProfile.promptPostProcessing &&
        presetPayload?.presetSettings?.customPromptPostProcessing
      ) {
        cmOverridePayload.custom_prompt_post_processing =
          presetPayload.presetSettings.customPromptPostProcessing;
      }
      const hasCmOverride = Object.keys(cmOverridePayload).length > 0;

      lastTransportDiagnostics = {
        ...lastTransportDiagnostics,
        transport: 'connection_manager',
        chatCompletionSource: targetProfile.api || lastTransportDiagnostics.chatCompletionSource,
        model: targetProfile.model || lastTransportDiagnostics.model,
        postProcessing: hasPostProcOverride
          ? cmOverridePayload.custom_prompt_post_processing || ''
          : targetProfile.promptPostProcessing ||
            cmOverridePayload.custom_prompt_post_processing ||
            '',
      };

      const sendCM = (attemptMessages, streamFlag, signal) => {
        const opts = {
          stream: streamFlag,
          signal,
          extractData: true,
          includePreset: settings?.cmIncludePreset !== false,
          includeInstruct: false,
        };
        return hasCmOverride
          ? ctx.ConnectionManagerRequestService.sendRequest(
              targetProfile.id,
              attemptMessages,
              maxTokens,
              opts,
              cmOverridePayload
            )
          : ctx.ConnectionManagerRequestService.sendRequest(
              targetProfile.id,
              attemptMessages,
              maxTokens,
              opts
            );
      };

      const localAbortController = new AbortController();
      const runCMAttempt = async (attemptMessages, attemptPrefill) => {
        if (wantStream) {
          try {
            const streamRes = await sendCM(attemptMessages, true, localAbortController.signal);

            const consumed = await consumeCMStreamResult(streamRes, {
              stripThink,
              rawPrefill: attemptPrefill,
              onStreamChunk,
              signal: localAbortController.signal,
              idleTimeoutMs: streamIdleTimeoutMs,
            });
            if (consumed !== null) {
              return finalizeOutput(consumed);
            }
            const directUnwrapped = unwrapCMResponse(streamRes);
            if (directUnwrapped) {
              return finalizeOutput(directUnwrapped);
            }
          } catch (streamErr) {
            if (
              localAbortController.signal.aborted ||
              streamErr?.name === 'AbortError' ||
              streamErr?.name === 'StreamIdleTimeoutError' ||
              String(streamErr?.message || '').toLowerCase().includes('abort')
            ) {
              throw streamErr;
            }
            // 若报错原因为接口不支持末尾 assistant 预填充，直接向上抛出以立即切换无预填充消息栈重试（保留流式能力）
            if (
              attemptMessages.length > 1 &&
              attemptMessages[attemptMessages.length - 1]?.role === 'assistant' &&
              isTrailingAssistantIncompatibleError(streamErr)
            ) {
              throw streamErr;
            }
            console.warn('[NovelStudio] 当前配置档不支持流式返回，已自动切换非流式请求:', streamErr);
          }
        }

        const rawRes = await sendCM(attemptMessages, false, localAbortController.signal);
        return finalizeOutput(unwrapCMResponse(rawRes));
      };

      activeAbortControllers.add(localAbortController);
      onAbortableChange?.(true);
      let cmOut = '';
      try {
        cmOut = await runWithTransientRetry(
          async () => {
            try {
              const out = await runCMAttempt(messages, rawPrefill);
              if (
                !String(out || '').trim() &&
                !(meta.channel === 'prose' && detectLLMRefusal('', lastRawOutputForRefusal).refused)
              ) {
                throw new Error('No message generated');
              }
              return out;
            } catch (firstErr) {
              if (hasTrailingAssistant && isTrailingAssistantIncompatibleError(firstErr)) {
                console.info('[NovelStudio] 当前配置档接口不支持末尾 Assistant 预填充，已自动剥离末尾预填充重试');
                lastTransportDiagnostics = {
                  ...lastTransportDiagnostics,
                  strippedPrefill: true,
                };
                const strippedMsgs = stripTrailingAssistantMessages(messages);
                const retryOut = await runCMAttempt(strippedMsgs, '');
                if (
                  !String(retryOut || '').trim() &&
                  !(meta.channel === 'prose' && detectLLMRefusal('', lastRawOutputForRefusal).refused)
                ) {
                  throw new Error('No message generated');
                }
                return retryOut;
              }
              throw firstErr;
            }
          },
          { maxRetries: 2, baseDelayMs: retryBaseDelayMs, signal: localAbortController.signal }
        );
      } catch (err) {
        if (err?.name === 'AbortError' || String(err?.message || '').toLowerCase().includes('abort')) {
          throw new Error('已手动中止当前生成请求');
        }
        throw new Error(`配置档「${targetProfile.name}」请求失败：${err.message || err}`);
      } finally {
        activeAbortControllers.delete(localAbortController);
        onAbortableChange?.(canAbortActiveRequest());
      }
      return await maybeAutoEscalateOnRefusal(cmOut);
    }

    const reason = !cmReady
      ? '酒馆未启用 Connection Manager 扩展'
      : !targetProfile
      ? '绑定的连接配置档已被删除'
      : `配置档「${targetProfile.name}」未设置有效 API 源`;

    if (settings?.strictProfileRouting) {
      throw new Error(`${reason}（已开启严格路由，未回退主连接）`);
    }
    onFallbackWarn?.(`${reason}，本次「${meta.label}」已自动回退使用酒馆当前主连接`);
  }

  if (typeof ctx.isGenerating === 'function' && ctx.isGenerating()) {
    throw new Error('酒馆主界面正在生成回复，请等待完成后再执行（或为工作台绑定独立的 Connection Manager 配置档）');
  }

  const baseMainUtilMax = Math.max(512, Number(settings?.utilityMaxTokens) || 2048);
  const needsLargerMainJsonBudget = ['ingest', 'planner', 'worldinfo', 'consistency', 'summary'].includes(taskType);
  const defaultMainMax =
    meta.channel === 'prose'
      ? Math.max(512, Number(settings?.proseMaxTokens) || 4096)
      : needsLargerMainJsonBudget
      ? Math.max(baseMainUtilMax, 6144)
      : baseMainUtilMax;
  const mainMaxTokens = Number(maxTokensOverride) > 0 ? Number(maxTokensOverride) : defaultMainMax;

  const mainApiType = String(ctx?.mainApi || ctx?.main_api || '').trim().toLowerCase();
  // v4.2.1：主连接直连 ChatCompletionService 并完整对齐酒馆原生参数（model / chat_completion_source / custom_url / custom_prompt_post_processing / use_sysprompt）
  const canUseMainChatService =
    Boolean(ctx?.ChatCompletionService) &&
    (typeof ctx.ChatCompletionService.processRequest === 'function' ||
      typeof ctx.ChatCompletionService.sendRequest === 'function') &&
    (!mainApiType || mainApiType === 'openai');

  if (canUseMainChatService) {
    const ccs = ctx.ChatCompletionService;
    const presetOpt = presetPayload?.presetApiName ? { presetName: presetPayload.presetApiName } : {};
    const canUseNativePresetBuilder =
      typeof ccs.presetToGeneratePayload === 'function' &&
      typeof ccs.sendRequest === 'function' &&
      Boolean(ctx?.chatCompletionSettings);

    const invokeCcs = async (attemptMessages, streamFlag, signal) => {
      const fullData = buildMainChatCompletionRequestData({
        ctx,
        messages: attemptMessages,
        stream: streamFlag,
        maxTokens: mainMaxTokens,
        presetPayload,
      });

      if (canUseNativePresetBuilder) {
        let nativePayload = null;
        try {
          // 实时预设传 {} 让 presetToGeneratePayload 完整继承当前内存态 oai_settings（含未保存滑块与 custom_provider_state）
          const presetArg =
            presetPayload?.rawPresetData && !presetPayload?.presetSettings?.isLivePreset
              ? presetPayload.rawPresetData
              : {};
          const minimalOverride = {
            messages: fullData.messages,
            stream: fullData.stream,
            max_tokens: fullData.max_tokens,
          };
          if (fullData.model) minimalOverride.model = fullData.model;
          if (fullData.chat_completion_source) {
            minimalOverride.chat_completion_source = fullData.chat_completion_source;
          }
          if (fullData.custom_url) {
            minimalOverride.custom_url = fullData.custom_url;
          }
          if (fullData.custom_prompt_post_processing !== undefined) {
            minimalOverride.custom_prompt_post_processing = fullData.custom_prompt_post_processing;
          }
          if (fullData.use_sysprompt !== undefined) {
            minimalOverride.use_sysprompt = fullData.use_sysprompt;
          }
          nativePayload = await ccs.presetToGeneratePayload(presetArg, {}, minimalOverride);
          if (fullData.use_sysprompt !== undefined) {
            nativePayload.use_sysprompt = fullData.use_sysprompt;
          }
          if (hasPostProcOverride) {
            nativePayload.custom_prompt_post_processing = fullData.custom_prompt_post_processing;
          }
        } catch (builderErr) {
          console.warn(
            '[NovelStudio] presetToGeneratePayload 构建失败，已切换完整参数直连 ChatCompletionService:',
            builderErr
          );
        }
        if (nativePayload) {
          lastTransportDiagnostics = {
            ...lastTransportDiagnostics,
            transport: 'ccs_native_payload',
            chatCompletionSource:
              nativePayload.chat_completion_source || fullData.chat_completion_source || '',
            model: nativePayload.model || fullData.model || '',
            postProcessing: hasPostProcOverride
              ? fullData.custom_prompt_post_processing || ''
              : nativePayload.custom_prompt_post_processing ||
                fullData.custom_prompt_post_processing ||
                '',
            useSysprompt: nativePayload.use_sysprompt,
          };
          return await ccs.sendRequest(nativePayload, true, signal);
        }
      }

      const reqData =
        typeof ccs.createRequestData === 'function' ? ccs.createRequestData(fullData) : fullData;
      if (fullData.use_sysprompt !== undefined) {
        reqData.use_sysprompt = fullData.use_sysprompt;
      }
      if (hasPostProcOverride) {
        reqData.custom_prompt_post_processing = fullData.custom_prompt_post_processing;
      }
      lastTransportDiagnostics = {
        ...lastTransportDiagnostics,
        transport: typeof ccs.processRequest === 'function' ? 'ccs_process_request' : 'ccs_send_request',
        chatCompletionSource: reqData?.chat_completion_source || fullData.chat_completion_source || '',
        model: reqData?.model || fullData.model || '',
        postProcessing: hasPostProcOverride
          ? fullData.custom_prompt_post_processing || ''
          : reqData?.custom_prompt_post_processing || fullData.custom_prompt_post_processing || '',
        useSysprompt: reqData?.use_sysprompt,
      };
      if (typeof ccs.processRequest === 'function') {
        return await ccs.processRequest(reqData, presetOpt, true, signal);
      }
      return await ccs.sendRequest(reqData, true, signal);
    };

    const localAbortController = new AbortController();
    const runCcsAttempt = async (attemptMessages, attemptPrefill) => {
      if (wantStream) {
        try {
          const streamRes = await invokeCcs(attemptMessages, true, localAbortController.signal);
          const consumed = await consumeCMStreamResult(streamRes, {
            stripThink,
            rawPrefill: attemptPrefill,
            onStreamChunk,
            signal: localAbortController.signal,
            idleTimeoutMs: streamIdleTimeoutMs,
          });
          if (consumed !== null) {
            return finalizeOutput(consumed);
          }
          const directUnwrapped = unwrapCMResponse(streamRes);
          if (directUnwrapped) {
            return finalizeOutput(directUnwrapped);
          }
        } catch (ccsStreamErr) {
          if (
            localAbortController.signal.aborted ||
            ccsStreamErr?.name === 'AbortError' ||
            String(ccsStreamErr?.message || '').toLowerCase().includes('abort')
          ) {
            throw new Error('已手动中止当前生成请求');
          }
          if (ccsStreamErr?.name === 'StreamIdleTimeoutError') {
            throw ccsStreamErr;
          }
          if (
            attemptMessages.length > 1 &&
            attemptMessages[attemptMessages.length - 1]?.role === 'assistant' &&
            isTrailingAssistantIncompatibleError(ccsStreamErr)
          ) {
            throw ccsStreamErr;
          }
          console.warn('[NovelStudio] 主连接 ChatCompletionService 流式降级尝试非流式:', ccsStreamErr);
        }
      }

      const ccsNonStreamRes = await invokeCcs(attemptMessages, false, localAbortController.signal);
      return finalizeOutput(unwrapCMResponse(ccsNonStreamRes));
    };

    activeAbortControllers.add(localAbortController);
    onAbortableChange?.(true);
    let ccsSucceeded = false;
    let ccsOut = '';
    try {
      ccsOut = await runWithTransientRetry(
        async () => {
          try {
            const out = await runCcsAttempt(messages, rawPrefill);
            if (
              !String(out || '').trim() &&
              !(meta.channel === 'prose' && detectLLMRefusal('', lastRawOutputForRefusal).refused)
            ) {
              throw new Error('No message generated');
            }
            return out;
          } catch (firstCcsErr) {
            if (hasTrailingAssistant && isTrailingAssistantIncompatibleError(firstCcsErr)) {
              console.info('[NovelStudio] 主连接接口不支持末尾 Assistant 预填充，已自动剥离末尾预填充重试');
              lastTransportDiagnostics = {
                ...lastTransportDiagnostics,
                strippedPrefill: true,
              };
              const strippedMsgs = stripTrailingAssistantMessages(messages);
              const retryOut = await runCcsAttempt(strippedMsgs, '');
              if (
                !String(retryOut || '').trim() &&
                !(meta.channel === 'prose' && detectLLMRefusal('', lastRawOutputForRefusal).refused)
              ) {
                throw new Error('No message generated');
              }
              return retryOut;
            }
            throw firstCcsErr;
          }
        },
        { maxRetries: 2, baseDelayMs: retryBaseDelayMs, signal: localAbortController.signal }
      );
      ccsSucceeded = true;
    } catch (ccsErr) {
      if (
        ccsErr?.message === '已手动中止当前生成请求' ||
        ccsErr?.name === 'AbortError' ||
        ccsErr?.name === 'StreamIdleTimeoutError' ||
        String(ccsErr?.message || '').toLowerCase().includes('abort')
      ) {
        throw ccsErr?.name === 'StreamIdleTimeoutError' ? ccsErr : new Error('已手动中止当前生成请求');
      }
      if (typeof ctx.generateRaw !== 'function') {
        throw ccsErr;
      }
      const errBrief = String(ccsErr?.message || ccsErr || '未知异常').slice(0, 120);
      lastTransportDiagnostics = {
        ...lastTransportDiagnostics,
        transport: 'generate_raw_fallback',
        fallbackReason: errBrief,
      };
      console.warn('[NovelStudio] ChatCompletionService 调用异常，已回退 generateRaw:', ccsErr);
      onFallbackWarn?.(
        `主连接多轮直连异常（${errBrief}），已降级为 generateRaw（预设多轮破甲结构可能减弱）`
      );
    } finally {
      activeAbortControllers.delete(localAbortController);
      onAbortableChange?.(canAbortActiveRequest());
    }
    if (ccsSucceeded) {
      return await maybeAutoEscalateOnRefusal(ccsOut);
    }
  }

  if (lastTransportDiagnostics?.transport === 'pending') {
    lastTransportDiagnostics = {
      ...lastTransportDiagnostics,
      transport: typeof ctx.generateRaw === 'function' ? 'generate_raw' : 'generate_quiet',
    };
  }

  let rawOut = '';
  if (typeof ctx.generateRaw === 'function') {
    const rawRetryController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const invokeGenerateRaw = async (prefillToUse) => {
      const rawArgs = {
        systemPrompt: rawSystemPrompt,
        prompt: rawPrompt,
        trimNames: false,
      };
      if (prefillToUse) {
        rawArgs.prefill = prefillToUse;
      }

      const streamEvt = ctx?.event_types?.STREAM_TOKEN_RECEIVED;
      const tokenListener = (cumulativeTokenText) => {
        if (!wantStream || typeof cumulativeTokenText !== 'string') return;
        const previewState = formatStreamingPreview(cumulativeTokenText, stripThink, prefillToUse);
        onStreamChunk({
          rawText: cumulativeTokenText,
          ...previewState,
        });
      };

      if (wantStream && ctx?.eventSource && streamEvt) {
        ctx.eventSource.on(streamEvt, tokenListener);
      }

      try {
        const resText = await ctx.generateRaw(rawArgs);
        if (rawRetryController?.signal?.aborted && !String(resText || '').trim()) {
          throw new Error('已手动中止当前生成请求');
        }
        return resText;
      } finally {
        if (wantStream && ctx?.eventSource && streamEvt) {
          if (typeof ctx.eventSource.removeListener === 'function') {
            ctx.eventSource.removeListener(streamEvt, tokenListener);
          } else if (typeof ctx.eventSource.off === 'function') {
            ctx.eventSource.off(streamEvt, tokenListener);
          }
        }
      }
    };

    const rawAborter = () => {
      rawRetryController?.abort();
      if (typeof ctx.stopGeneration === 'function') ctx.stopGeneration();
    };
    activeMainStreamAborters.add(rawAborter);
    onAbortableChange?.(true);
    try {
      rawOut = await runWithTransientRetry(
        async () => {
          try {
            return await invokeGenerateRaw(rawPrefill);
          } catch (rawErr) {
            if (rawPrefill && isTrailingAssistantIncompatibleError(rawErr)) {
              console.info('[NovelStudio] generateRaw 接口不支持 prefill，已自动剥离预填充重试');
              return await invokeGenerateRaw('');
            }
            throw rawErr;
          }
        },
        { maxRetries: 2, baseDelayMs: retryBaseDelayMs, signal: rawRetryController?.signal || null }
      );
    } finally {
      activeMainStreamAborters.delete(rawAborter);
      onAbortableChange?.(canAbortActiveRequest());
    }
  } else if (typeof ctx.generateQuietPrompt === 'function') {
    rawOut = await ctx.generateQuietPrompt({
      quietPrompt: `${rawSystemPrompt}\n\n${rawPrompt}`,
    });
  } else {
    throw new Error('当前 SillyTavern 版本不支持 generateRaw 或 ConnectionManagerRequestService 接口');
  }

  return await maybeAutoEscalateOnRefusal(finalizeOutput(rawOut));
}

export async function testProfileConnectivity(ctx, settings, profileId = '') {
  const startTs = Date.now();
  const tempSettings = {
    ...settings,
    proseProfileId: profileId,
    taskProfileOverrides: {},
    strictProfileRouting: Boolean(profileId),
  };

  const reply = await executeRoutedLLMRequest({
    ctx,
    settings: tempSettings,
    taskType: 'continue',
    systemPrompt: '你是一个连通性检测助手。',
    prompt: '请仅回复“连接正常”四个字，不要输出其他标点或内容。',
    presetPayload: null,
    skipRegexPostProcess: true,
    maxTokensOverride: 64,
  });

  const elapsedMs = Date.now() - startTs;
  return {
    ok: Boolean(reply),
    reply: reply.slice(0, 60),
    elapsedMs,
  };
}

function cleanText(rawText, stripThink = true) {
  if (!stripThink) {
    return String(rawText ?? '')
      .replace(/^```(?:markdown|txt|text|json)?\s*\n?/i, '')
      .replace(/\n?```\s*$/i, '')
      .trim();
  }
  return stripReasoningAndFences(rawText);
}
