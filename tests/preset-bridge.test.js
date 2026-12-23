import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PRESET_SOURCE_UPLOADED,
  normalizePresetBridgeConfig,
  parsePresetPromptEntries,
  recommendWritingEntryIds,
  collectBorrowedPresetPayload,
  parsePresetRegexScripts,
  recommendProseRegexIds,
  applyBorrowedRegexScripts,
  saveUploadedPresetAsset,
  saveUploadedRegexAsset,
  clearUploadedRegexAsset,
  hydratePresetAssetsFromDB,
  loadTavernPresetData,
} from '../preset-bridge.js';
import { __resetDbForTest } from '../db.js';

test('预设四段槽位排序、RP/状态栏剔除与隔离宏沙盒不污染聊天存档', () => {
  const presetData = {
    assistant_prefill: '<thinking>',
    prompt_order: [
      {
        character_id: 100001,
        order: [
          { identifier: 'sys_style', enabled: true },
          { identifier: 'rp_guard', enabled: true },
          { identifier: 'hud_bar', enabled: true },
          { identifier: 'var_init', enabled: true },
          { identifier: 'chatHistory', enabled: true },
          { identifier: 'after_rel', enabled: true },
          { identifier: 'depth_d0', enabled: true },
          { identifier: 'depth_d1', enabled: true },
          { identifier: 'depth_d4', enabled: true },
        ],
      },
    ],
    prompts: [
      { identifier: 'sys_style', name: '文风要求', role: 'system', content: '注重感官细节，使用变量：{{getvar::tone}}。' },
      { identifier: 'rp_guard', name: '防抢话规则', role: 'system', content: '严禁代替 {{user}} 说话或行动，等待 {{user}} 回复。' },
      { identifier: 'hud_bar', name: '状态栏面板', role: 'system', content: '每次回复末尾输出【状态栏】属性面板。' },
      { identifier: 'var_init', name: '变量宏初始化', role: 'system', content: '{{// 注释}}{{setvar::tone::冷峻克制}}{{setvar::count::1}}{{incvar::count}}设定完成({{getvar::count}})' },
      { identifier: 'after_rel', name: '相对后置免责', role: 'system', injection_position: 0, content: '这是相对后置的虚构创作免责声明。' },
      { identifier: 'depth_d0', name: 'D0深度尾插', role: 'system', injection_position: 1, injection_depth: 0, injection_order: 10, content: '这是深度D0尾插文笔规范。' },
      { identifier: 'depth_d1', name: 'D1近邻约束', role: 'system', injection_position: 1, injection_depth: 1, injection_order: 10, content: '这是深度D1近邻叙事约束。' },
      { identifier: 'depth_d4', name: 'D4中层铺垫', role: 'system', injection_position: 1, injection_depth: 4, injection_order: 10, content: '这是深度D4中层文风铺垫。' },
    ],
  };

  const { entries } = parsePresetPromptEntries(presetData);
  const recIds = recommendWritingEntryIds(entries);
  assert.equal(recIds.includes('rp_guard'), false, '应自动剔除防抢话规则');
  assert.equal(recIds.includes('hud_bar'), false, '应自动剔除状态栏规则');
  assert.equal(recIds.includes('sys_style'), true, '应保留文风条目');

  const originalVars = { tone: '外部原值', count: '99' };
  const ctx = {
    chatMetadata: { variables: { ...originalVars } },
    chatCompletionSettings: presetData,
  };
  const settings = {
    presetBridge: normalizePresetBridgeConfig({
      enabled: true,
      sourcePresetName: '__ACTIVE_LIVE__',
      useAssistantPrefill: true,
    }),
  };

  const payload = collectBorrowedPresetPayload({ ctx, settings, taskType: 'continue' });
  assert.equal(payload.active, true);
  assert.equal(payload.depthDeepMessages.length, 1);
  assert.equal(payload.depthNearMessages.length, 1);

  // D0 深度尾插应位于相对后置条目之前（与 SillyTavern 原生 chatHistory 末尾 D0 -> post-history 顺序一致）
  assert.equal(payload.afterMessages.length, 2);
  assert.equal(payload.afterMessages[0].name, 'D0深度尾插');
  assert.equal(payload.afterMessages[1].name, '相对后置免责');

  // 宏沙盒应生效且不污染外部 chatMetadata.variables
  assert.match(payload.beforeMessages[1].content, /设定完成\(2\)/);
  assert.deepEqual(ctx.chatMetadata.variables, originalVars, '隔离沙盒绝不可写脏酒馆原聊天变量');

  // 后台提炼通道物理隔离
  const utilPayload = collectBorrowedPresetPayload({ ctx, settings, taskType: 'summary' });
  assert.equal(utilPayload.active, false);
});

test('正则脚本去重、避开 HTML 装饰与 prose 物理隔离', () => {
  const rxDuplicate = {
    id: 'r1',
    scriptName: '去除AI套话',
    findRegex: '/不禁(露出了|叹了口气)/g',
    replaceString: '$1',
    placement: [2],
    disabled: false,
  };
  const rxHtml = {
    id: 'r2',
    scriptName: '美化状态卡片',
    findRegex: '/\\[状态\\]/g',
    replaceString: '<div class="card">状态</div>',
    placement: [2],
    disabled: false,
  };
  const presetData = {
    extensions: {
      regex_scripts: [rxDuplicate, rxHtml],
      SPreset: { RegexBinding: { regexes: [rxDuplicate] } },
    },
  };

  const scripts = parsePresetRegexScripts(presetData, null, null);
  assert.equal(scripts.length, 2, 'SPreset 与 regex_scripts 双写重复条目应被去重');
  const rec = recommendProseRegexIds(scripts);
  assert.deepEqual(rec, ['r1'], '应排除注入 HTML 卡片的脚本');

  const ctx = { chatCompletionSettings: presetData };
  const settings = {
    presetBridge: normalizePresetBridgeConfig({
      sourcePresetName: '__ACTIVE_LIVE__',
      regexEnabled: true,
      selectedRegexIds: ['r1'],
    }),
  };

  const proseRes = applyBorrowedRegexScripts({
    text: '他不禁露出了冷笑。',
    ctx,
    settings,
    taskType: 'continue',
  });
  assert.equal(proseRes.text, '他露出了冷笑。');
  assert.equal(proseRes.hitCount, 1);

  const summaryRes = applyBorrowedRegexScripts({
    text: '他不禁露出了冷笑。',
    ctx,
    settings,
    taskType: 'summary',
  });
  assert.equal(summaryRes.text, '他不禁露出了冷笑。', '后台 summary 通道必须物理隔离正则替换');
});

test('大体积本地预设与正则包外置至 IndexedDB assets，不膨胀 extensionSettings', async () => {
  delete globalThis.indexedDB;
  __resetDbForTest();

  const hugePreset = {
    prompts: [{ identifier: 'p_huge', name: '超长文风指令', role: 'system', content: '风雪夜归人。'.repeat(100) }],
  };
  const settings = {
    presetBridge: normalizePresetBridgeConfig({
      enabled: true,
      sourcePresetName: PRESET_SOURCE_UPLOADED,
      uploadedPresetName: '测试大预设',
      uploadedPresetData: hugePreset,
      uploadedRegexPackName: '测试正则包',
      uploadedRegexScripts: [{ id: 'rx_pack_1', scriptName: '清符号', findRegex: '/★/g', replaceString: '' }],
    }),
  };

  // 模拟启动迁移：将旧版内联在 extensionSettings 中的大对象迁移至 assets store 并清空 settings 中的巨型字段
  const migrated = await hydratePresetAssetsFromDB(settings);
  assert.equal(migrated, true, '应检测到旧版内联大资源并完成外置迁移');
  assert.equal(settings.presetBridge.uploadedPresetData, null, 'extensionSettings 中不再保存整份大预设对象');
  assert.deepEqual(settings.presetBridge.uploadedRegexScripts, [], 'extensionSettings 中不再保存整份正则数组');
  assert.equal(settings.presetBridge.hasUploadedPreset, true);
  assert.equal(settings.presetBridge.uploadedRegexCount, 1);

  // 外置后仍可透明读取预设与正则
  const loadedPreset = loadTavernPresetData(null, PRESET_SOURCE_UPLOADED, settings.presetBridge, settings, 'continue');
  assert.equal(loadedPreset?.prompts?.[0]?.identifier, 'p_huge');
  const scripts = parsePresetRegexScripts(loadedPreset, null, settings.presetBridge);
  assert.equal(scripts.length, 1);
  assert.equal(scripts[0].id, 'rx_pack_1');

  // 新保存与清理接口
  await saveUploadedPresetAsset(settings.presetBridge, '新预设', {
    prompts: [{ identifier: 'p2', name: '新', role: 'system', content: '新内容' }],
  });
  assert.equal(settings.presetBridge.uploadedPresetData, null);
  assert.equal(
    loadTavernPresetData(null, PRESET_SOURCE_UPLOADED, settings.presetBridge, settings, 'continue')?.prompts?.[0]?.identifier,
    'p2'
  );

  await saveUploadedRegexAsset(settings.presetBridge, '新正则', [
    { id: 'rx2', scriptName: '去空格', findRegex: '/  /g', replaceString: ' ' },
  ]);
  assert.equal(settings.presetBridge.uploadedRegexCount, 1);
  await clearUploadedRegexAsset(settings.presetBridge);
  assert.equal(settings.presetBridge.uploadedRegexCount, 0);
  assert.equal(parsePresetRegexScripts(null, null, settings.presetBridge).length, 0);
});
