/**
 * SillyTavern - Novel Studio (v2.2.0)
 * 基础工具函数、线性 SVG 矢量图标与默认提示词常量层（零外部模块依赖）
 */

export const MODULE_NAME = 'novel_studio';

/* ---------------- 极简几何线性 SVG 矢量图标（仅用于结构性按钮，零表情符号） ---------------- */

export const SVG_PATHS = Object.freeze({
  sidebar: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="9" y1="4" x2="9" y2="20"/>',
  panelRight: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>',
  dock: '<rect x="3" y="4" width="18" height="16" rx="2"/><line x1="15" y1="4" x2="15" y2="20"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/>',
  redo: '<path d="M15 14l5-5-5-5"/><path d="M20 9H9.5A5.5 5.5 0 0 0 4 14.5v0A5.5 5.5 0 0 0 9.5 20H13"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  chevronRight: '<polyline points="9 18 15 12 9 6"/>',
  chevronDown: '<polyline points="6 9 12 15 18 9"/>',
  arrowUp: '<line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/>',
  arrowDown: '<line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z"/><path d="M5 19l.9 2.1L8 22l-2.1.9L5 25l-.9-2.1L2 22l2.1-.9L5 19z"/>',
  sliders: '<line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/>',
  search: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  globe: '<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/>',
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.8-7 9-4-1.2-7-4.5-7-9V6l7-3z"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/><circle cx="12" cy="15" r="1"/>',
  insert: '<line x1="12" y1="4" x2="12" y2="20"/><polyline points="8 8 12 4 16 8"/><polyline points="8 16 12 20 16 16"/>',
  refresh: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
  gitBranch: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>',
  map: '<polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/>',
  play: '<polygon points="6 4 20 12 6 20 6 4"/>',
  pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
  maximize: '<polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>',
  minimize: '<polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
});

export const SCENE_TONE_PRESETS = Object.freeze([
  '张力对峙',
  '细腻心理',
  '爽快打斗',
  '情感拉扯',
  '悬疑铺垫',
  '轻松日常',
  '慢镜特写',
  '快节奏推进',
]);

export function iconSvg(name, small = false) {
  const body = SVG_PATHS[name] || '';
  return `<svg class="ns-svg${small ? ' ns-svg-sm' : ''}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
}

/* ---------------- 默认提示词模板与分章常量 ---------------- */

export const DEFAULT_SYSTEM_PROMPT = [
  '你是一位经验丰富、文字功底深厚的小说作家与文学编辑。',
  '请严格遵循给定的世界观设定、人物性格、分卷与章节记忆摘要、伏笔追踪约束、叙事视角与本章细纲进行创作或改写。',
  '要求：',
  '1. 只输出小说正文内容，绝不输出任何寒暄、解释、前言后语、小结或代码块标记。',
  '2. 注重具体的动作、感官细节、环境氛围与人物潜台词，避免空洞的总结性抒情和套路化 AI 腔调。',
  '3. 保持与前文的人称、时态、文风和叙事节奏自然衔接，严格尊重前情记忆与伏笔状态。',
].join('\n');

export const SUMMARY_DETAIL_PRESETS = Object.freeze({
  compact: {
    key: 'compact',
    label: '精简（200~350字 · 百章省上下文）',
    rangeText: '200~350字',
    guidance: '精炼概括核心事件因果、关键人物动态与重要伏笔',
  },
  detailed: {
    key: 'detailed',
    label: '详尽（400~650字 · 推荐默认）',
    rangeText: '400~650字',
    guidance:
      '详尽客观记录本章全部主次事件因果、关键对话与核心情报要点、人物位置/伤势/情绪/关系变动、重要器物功法流转及章末悬念',
  },
  rich: {
    key: 'rich',
    label: '超详（700~1100字 · 大章与深度魔改）',
    rangeText: '700~1100字',
    guidance:
      '逐场景详实梳理完整经过，保留重要对白核心原意、战斗/博弈关键招式与转折细节、配角动向、人物心理变化、道具与设定细节及全部伏笔线索',
  },
});

export function getSummaryDetailPreset(level = 'detailed') {
  return SUMMARY_DETAIL_PRESETS[level] || SUMMARY_DETAIL_PRESETS.detailed;
}

export const DEFAULT_SUMMARY_PROMPT = [
  '请将给定章节的小说正文提炼为详实高信息密度的「长篇连载前情记忆摘要」（默认字数控制在 400～650 字之间，切勿过度压缩丢失细节）。',
  '请用平实、客观、细节完整的陈述句涵盖以下四个核心维度（无需抒情点评）：',
  '1. 剧情因果与场景脉络：按顺序写清本章发生的主次事件、冲突交锋过程、结果与地点/时间转移；',
  '2. 关键对话与情报：角色之间透露的重要信息、约定、试探、威胁或秘密；',
  '3. 人物状态与关系：登场角色的情绪转折、伤势/能力/身份变动及彼此关系变化；',
  '4. 物品与伏笔线索：新登场或易手的关键物品/功法，以及章末留下的悬念与危机。',
  '直接输出摘要正文，不要输出任何前言、寒暄或代码块包裹。',
].join('\n');

export const DEFAULT_VOLUME_SUMMARY_PROMPT = [
  '请将本卷各章节的剧情摘要与关键内容整合浓缩为一篇高密度的「分卷宏观归档记忆」（字数控制在 300～520 字之间）。',
  '本归档记忆将常驻后续所有分卷的顶层上下文，请务必保留：',
  '1. 本卷主线脉络与收束结局（大事件始末、势力格局变迁）；',
  '2. 主要人物在本卷结束时的身份地位、能力/伤势定格与核心关系变化；',
  '3. 跨卷尚未回收的重要伏笔、悬念、约定与关键道具归属（不可遗漏未解线索）。',
  '直接输出平实精炼的归档记忆正文，不要输出多余寒暄或代码块。',
].join('\n');

export const DEFAULT_WI_EXTRACT_PROMPT = [
  '每个设定条目应独立成篇、事实详实、信息丰满（每条 120～300 字为宜，重要主角/核心势力可更详尽）：',
  '- 【角色】：身份/来历、外貌与气质特征、性格与行事风格、能力/修为、与主角或其他角色的关系、当前关键状态或持有物；',
  '- 【地点】：地理位置/环境氛围、所属势力、发生过的关键事件或特殊规则；',
  '- 【物品/功法】：外观与特性、能力效果/代价、出处与当前归属；',
  '- 【势力/设定】：组织架构、核心立场、代表人物或世界观底层法则。',
  '不要收录毫无剧情作用的路人甲或普通日常物件。',
].join('\n');

export const REWRITE_PRESETS = [
  { label: '扩写细节', prompt: '在保留原剧情信息的基础上扩写细节，补充环境氛围、人物微表情、动作质感与心理潜台词，增强画面感。' },
  { label: '精简去水', prompt: '删减冗余修饰与重复叙述，加快叙事节奏，使行文干净利落、重点突出。' },
  { label: '润色去AI味', prompt: '润色文笔，去除生硬的排比、总结陈词与翻译腔，改用自然地道、富有文学张力的中文小说叙事语言。' },
  { label: '强化冲突', prompt: '增强段落中的情绪张力与矛盾冲突，通过对话交锋和动作细节凸显人物之间的暗流涌动。' },
  { label: '优化对话', prompt: '优化人物台词与动作神态穿插，让每个角色的说话口吻更贴合人设，减少干巴巴的纯对话堆砌。' },
];

export const DEFAULT_CHAPTER_REGEX =
  '^\\s*(?:第[零一二三四五六七八九十百千万0-9]+[章节回卷集部篇]|Chapter\\s+\\d+|序章|楔子|引子|尾声|番外).*$';

/* ---------------- 通用辅助函数 ---------------- */

export function getSTContext() {
  return globalThis.SillyTavern?.getContext?.() || null;
}

export function notify(type, message, title = 'Novel Studio') {
  if (globalThis.toastr && typeof globalThis.toastr[type] === 'function') {
    globalThis.toastr[type](message, title);
  } else {
    console.log(`[NovelStudio][${type}] ${title}: ${message}`);
  }
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function countWords(text) {
  if (!text) return 0;
  return String(text).replace(/\s+/g, '').length;
}

export function formatWordCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) {
    return `${(num / 10000).toFixed(1)} 万字`;
  }
  return `${num.toLocaleString('zh-CN')} 字`;
}

export function formatTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const BLOCKED_BINARY_EXT_RX =
  /\.(png|jpe?g|gif|webp|bmp|ico|svg|mp3|wav|ogg|flac|mp4|webm|mov|avi|mkv|pdf|epub|mobi|azw3|docx?|xlsx?|pptx?|zip|rar|7z|tar|gz|exe|dll|apk|ipa|dmg)$/i;

export function validateImportableFile(file, kind = 'novel') {
  if (!file) {
    return { ok: false, reason: '未检测到有效文件' };
  }
  const name = String(file.name || '').trim();
  const size = Number(file.size) || 0;
  const maxBytes = kind === 'json' ? 15 * 1024 * 1024 : 50 * 1024 * 1024;
  if (size > maxBytes) {
    return {
      ok: false,
      reason: `文件体积过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限），请拆分后再导入`,
    };
  }
  const binMatch = name.match(BLOCKED_BINARY_EXT_RX);
  if (binMatch) {
    const ext = binMatch[1].toLowerCase();
    return {
      ok: false,
      reason:
        kind === 'json'
          ? `暂不支持导入 .${ext} 文件，请选择 JSON 文本文件`
          : `暂不支持直接导入 .${ext} 格式，请先转换为纯文本 .txt 或 .md 文件后再导入`,
    };
  }
  return { ok: true, reason: '' };
}

export async function decodeFileSmart(file) {
  const buffer = await file.arrayBuffer();
  let text = '';
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder('gb18030').decode(buffer);
  }
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export async function copyTextToClipboard(text, envOverride = null) {
  const str = String(text ?? '');
  const clipboard =
    envOverride && Object.hasOwn(envOverride, 'clipboard')
      ? envOverride.clipboard
      : globalThis.navigator?.clipboard;

  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(str);
      return true;
    } catch {
      // 非安全上下文或权限受限时降级至 execCommand
    }
  }

  const doc = globalThis.document;
  if (!doc || !doc.body || typeof doc.createElement !== 'function') {
    return false;
  }

  const ta = doc.createElement('textarea');
  ta.value = str;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '-9999px';
  ta.style.opacity = '0';
  doc.body.appendChild(ta);
  try {
    ta.focus();
    ta.select();
    ta.setSelectionRange?.(0, str.length);
    return Boolean(doc.execCommand?.('copy'));
  } catch {
    return false;
  } finally {
    doc.body.removeChild(ta);
  }
}

export function triggerBrowserDownload(filename, content, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 200);
}
