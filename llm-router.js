/**
 * SillyTavern - Novel Studio 分任务模型路由与流式传输引擎 (llm-router.js v2.1.4)
 * 1. 联动酒馆内置 Connection Manager 扩展（ConnectionManagerRequestService.sendRequest），支持正副双通道及 8 项子任务覆盖；
 * 2. 支持正文创作主通道（continue / rewrite）实时流式吐字（同时兼容 ConnectionManager AsyncIterable 流与主连接 STREAM_TOKEN_RECEIVED 事件流，遇到不支持流式的接口自动无感回退非流式）；
 * 3. 在流式/非流式生成完成后，正文主通道自动串联执行酒馆预设正则清洗与标准词表误写自愈，后台分析提炼副通道（summary / volume_summary / threads / worldinfo / voice / consistency）100% 物理隔离。
 */

import { stripReasoningAndFences } from './extractors.js';
import { applyBorrowedRegexScripts } from './preset-bridge.js';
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

export function getLastProseRegexReport() {
  return lastProseRegexReport;
}

export function getLastProseGlossaryReport() {
  return lastProseGlossaryReport;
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
  const depthDeep = Array.isArray(presetPayload.depthDeepMessages) ? presetPayload.depthDeepMessages : [];
  const depthNear = Array.isArray(presetPayload.depthNearMessages) ? presetPayload.depthNearMessages : [];
  const after = Array.isArray(presetPayload.afterMessages) ? presetPayload.afterMessages : [];
  const prefill = String(presetPayload.prefillText || '').trim();

  const messages = [];
  const pushRoleMsg = (role, content) => {
    const c = String(content || '').trim();
    if (!c) return;
    messages.push({ role: role || 'system', content: c });
  };

  if (isProseTask) {
    if (cleanSys) pushRoleMsg('system', cleanSys);
    for (const m of before) pushRoleMsg(m?.role || 'system', m?.content);
  } else {
    // 拆书/提炼等后台任务：预设与破限条目置顶生效，紧接着放入本次 JSON/分析任务系统指令，确保破限与格式约束双生效
    for (const m of before) pushRoleMsg(m?.role || 'system', m?.content);
    if (cleanSys) pushRoleMsg('system', cleanSys);
  }

  const hasSegmentedLayout = Boolean(
    promptSegments &&
      typeof promptSegments === 'object' &&
      (storyAssistant || depthDeep.length > 0 || depthNear.length > 0)
  );

  if (!hasSegmentedLayout) {
    for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
    for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('user', cleanUser);
  } else if (storyAssistant) {
    // v3.0 沉浸续接布局：背景档案(user) -> depth_deep -> 紧邻上文原文(assistant) -> depth_near -> 极简导演指令(user)
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();
    pushRoleMsg('user', bg || '请参考上文继续推进故事。');
    for (const m of depthDeep) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('assistant', storyAssistant);
    for (const m of depthNear) pushRoleMsg(m?.role || 'system', m?.content);
    pushRoleMsg('user', task || '请紧接上文自然续写下一段正文。');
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

  const effectivePrefill =
    messages.length > 0 && messages[messages.length - 1].role === 'assistant'
      ? messages[messages.length - 1].content
      : prefill;

  // 同时构建供不支持多消息数组的旧版后端（如纯文本补全 generateRaw 回退）使用的保序扁平载荷
  const beforeBlocks = before.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const depthDeepBlocks = depthDeep.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const depthNearBlocks = depthNear.map((m) => String(m?.content || '').trim()).filter(Boolean);
  const afterBlocks = after.map((m) => String(m?.content || '').trim()).filter(Boolean);

  const rawSystemPrompt = isProseTask
    ? [cleanSys, ...beforeBlocks].filter(Boolean).join('\n\n')
    : [...beforeBlocks, cleanSys].filter(Boolean).join('\n\n');
  let rawPrompt = '';
  if (hasSegmentedLayout) {
    const bg = String(promptSegments.backgroundBlock || '').trim();
    const recent = storyAssistant || String(promptSegments.recentProseBlock || '').trim();
    const task = String(promptSegments.taskBlock || '').trim();
    rawPrompt = [bg, ...depthDeepBlocks, recent, ...depthNearBlocks, task, ...afterBlocks]
      .filter(Boolean)
      .join('\n\n');
  } else {
    rawPrompt = [...depthDeepBlocks, ...depthNearBlocks, cleanUser, ...afterBlocks].filter(Boolean).join('\n\n');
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

  const { messages, rawSystemPrompt, rawPrompt, rawPrefill } = buildFinalMessagesAndRawPayload({
    taskType,
    systemPrompt,
    prompt,
    promptSegments,
    presetPayload,
  });

  const finalizeOutput = (rawStr) => {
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

      const localAbortController = new AbortController();
      const runCMAttempt = async (attemptMessages, attemptPrefill) => {
        if (wantStream) {
          try {
            const streamRes = await ctx.ConnectionManagerRequestService.sendRequest(
              targetProfile.id,
              attemptMessages,
              maxTokens,
              {
                stream: true,
                signal: localAbortController.signal,
                extractData: true,
                includePreset: settings?.cmIncludePreset !== false,
                includeInstruct: false,
              }
            );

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

        const rawRes = await ctx.ConnectionManagerRequestService.sendRequest(
          targetProfile.id,
          attemptMessages,
          maxTokens,
          {
            stream: false,
            signal: localAbortController.signal,
            extractData: true,
            includePreset: settings?.cmIncludePreset !== false,
            includeInstruct: false,
          }
        );
        return finalizeOutput(unwrapCMResponse(rawRes));
      };

      activeAbortControllers.add(localAbortController);
      onAbortableChange?.(true);
      try {
        return await runWithTransientRetry(
          async () => {
            try {
              const out = await runCMAttempt(messages, rawPrefill);
              if (!String(out || '').trim()) throw new Error('No message generated');
              return out;
            } catch (firstErr) {
              if (hasTrailingAssistant && isTrailingAssistantIncompatibleError(firstErr)) {
                console.info('[NovelStudio] 当前配置档接口不支持末尾 Assistant 预填充，已自动剥离末尾预填充重试');
                const strippedMsgs = stripTrailingAssistantMessages(messages);
                const retryOut = await runCMAttempt(strippedMsgs, '');
                if (!String(retryOut || '').trim()) throw new Error('No message generated');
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
  // v4.0.2：全任务主连接均优先走 ChatCompletionService，确保多轮破限预设消息栈与 4096+ max_tokens 完整生效
  const canUseMainChatService =
    Boolean(ctx?.ChatCompletionService) &&
    (typeof ctx.ChatCompletionService.processRequest === 'function' ||
      typeof ctx.ChatCompletionService.sendRequest === 'function') &&
    (!mainApiType || mainApiType === 'openai');

  if (canUseMainChatService) {
    const ccs = ctx.ChatCompletionService;
    const presetOpt = presetPayload?.presetApiName ? { presetName: presetPayload.presetApiName } : {};
    const buildCcsData = (attemptMessages, streamFlag) => {
      const customPayload = {
        messages: attemptMessages,
        stream: streamFlag,
        max_tokens: mainMaxTokens,
      };
      return typeof ccs.createRequestData === 'function'
        ? ccs.createRequestData(customPayload)
        : customPayload;
    };
    const invokeCcs = async (reqData, signal) => {
      if (typeof ccs.processRequest === 'function') {
        return await ccs.processRequest(reqData, presetOpt, true, signal);
      }
      return await ccs.sendRequest(reqData, true, signal);
    };

    const localAbortController = new AbortController();
    const runCcsAttempt = async (attemptMessages, attemptPrefill) => {
      if (wantStream) {
        try {
          const streamRes = await invokeCcs(
            buildCcsData(attemptMessages, true),
            localAbortController.signal
          );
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

      const ccsNonStreamRes = await invokeCcs(
        buildCcsData(attemptMessages, false),
        localAbortController.signal
      );
      return finalizeOutput(unwrapCMResponse(ccsNonStreamRes));
    };

    activeAbortControllers.add(localAbortController);
    onAbortableChange?.(true);
    try {
      return await runWithTransientRetry(
        async () => {
          try {
            const out = await runCcsAttempt(messages, rawPrefill);
            if (!String(out || '').trim()) throw new Error('No message generated');
            return out;
          } catch (firstCcsErr) {
            if (hasTrailingAssistant && isTrailingAssistantIncompatibleError(firstCcsErr)) {
              console.info('[NovelStudio] 主连接接口不支持末尾 Assistant 预填充，已自动剥离末尾预填充重试');
              const strippedMsgs = stripTrailingAssistantMessages(messages);
              const retryOut = await runCcsAttempt(strippedMsgs, '');
              if (!String(retryOut || '').trim()) throw new Error('No message generated');
              return retryOut;
            }
            throw firstCcsErr;
          }
        },
        { maxRetries: 2, baseDelayMs: retryBaseDelayMs, signal: localAbortController.signal }
      );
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
      console.warn('[NovelStudio] ChatCompletionService 调用异常，已无感回退 generateRaw:', ccsErr);
    } finally {
      activeAbortControllers.delete(localAbortController);
      onAbortableChange?.(canAbortActiveRequest());
    }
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

  return finalizeOutput(rawOut);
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
