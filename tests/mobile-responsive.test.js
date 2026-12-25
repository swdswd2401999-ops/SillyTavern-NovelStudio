import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('style.css 包含完整移动端视口(100dvh/安全区/防穿透/防iOS自动缩放)与原生底部Sheet适配规则', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR, 'style.css'), 'utf8');

  assert.match(css, /100dvh/, '必须使用 100dvh（并配合 visualViewport 变量）适配手机动态地址栏与软键盘');
  assert.match(css, /--ns-vv-height/, '必须绑定 visualViewport 动态高度变量防软键盘遮挡底部导演坞');
  assert.match(css, /safe-area-inset-bottom/, '必须适配全面屏底部安全区');
  assert.match(css, /overscroll-behavior\s*:\s*contain/, '必须防止抽屉与编辑器滚动穿透到酒馆底页');
  assert.match(css, /body\.ns-body-lock/, '打开工作台时应锁定底页滚动防移动端穿屏');
  assert.match(css, /@media\s*\(max-width:\s*768px\)/, '必须有专门的手机竖屏 <=768px 断点样式');
  assert.match(css, /#ns-mobile-scrim|\.ns-mobile-scrim/, '必须提供移动端侧栏半透明遮罩层样式');

  // 确认 <=768px 内包含防止 iOS Safari 自动缩放的 16px 输入框保护
  const mobileIdx = css.indexOf('@media (max-width: 768px)');
  assert.ok(mobileIdx !== -1);
  const mobileBlock = css.slice(mobileIdx);
  assert.match(mobileBlock, /font-size\s*:\s*16px/, '手机端输入框必须 >=16px 防止 iOS Safari 聚焦自动放大页面');
  assert.match(mobileBlock, /\.ns-sheet-switcher/, '手机端抽屉顶部切换栏必须支持单行横向滑动');
  assert.match(mobileBlock, /\.ns-director-bar/, '手机端底部导演坞必须适配为不挤压输入框的双行/网格布局');
  assert.match(mobileBlock, /\.ns-float-rewrite-bar/, '手机端划词改写条必须避开系统原生复制弹窗（固定吸附于底部操作区上方）');
  assert.match(mobileBlock, /#ns-quick-launch-btn/, '手机端悬浮入口按钮必须避开酒馆移动端顶部导航栏');
  assert.match(mobileBlock, /\.ns-book-select-bare[\s\S]*?width\s*:\s*0/, '手机端书名 select 必须设 width:0 防止长书名把顶栏右侧关闭按钮撑出屏幕');
  assert.match(mobileBlock, /#ns-next-beat[\s\S]*?width\s*:\s*100%/, '手机端底部导演输入框必须设 width:100% 与 min-width:0 防止网格横向溢出');
  assert.match(mobileBlock, /\.ns-editor-stage[\s\S]*?overflow-x\s*:\s*hidden/, '手机端主编辑舞台必须锁死 overflow-x:hidden 防止水平撑破');
});

test('index.js 实现移动端侧栏互斥收起、遮罩点外关闭、visualViewport 键盘适配与触屏选词监听', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'index.js'), 'utf8');

  assert.match(src, /id="ns-mobile-scrim"/, 'DOM 必须包含移动端抽屉遮罩层 #ns-mobile-scrim');
  assert.match(src, /id="ns-mobile-tools-btn"/, 'DOM 必须包含移动端快捷工具抽屉入口按钮 #ns-mobile-tools-btn');
  assert.match(src, /visualViewport/, '必须监听 window.visualViewport 以在手机弹出软键盘时贴合视口高度');
  assert.match(src, /selectionchange/, '必须监听 selectionchange/touchend 以支持手机触屏长按选词弹出改写栏');
  assert.match(src, /ns-body-lock/, '打开/关闭工作台时应切换 document.body 的 ns-body-lock 防滚动穿透');
  assert.match(src, /isMobileViewport/, '必须有统一移动端视口判断辅助函数驱动抽屉互斥与自动收起');
});

test('studio-modals.js 避免不可响应的固定内联 2fr 1fr 栅格（改用可响应式折行的类名）', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'studio-modals.js'), 'utf8');
  assert.doesNotMatch(
    src,
    /grid-template-columns\s*:\s*2fr\s+1fr/,
    '模型路由配置行不应硬编码内联 2fr 1fr，应改用响应式类名以便手机端单列堆叠'
  );
});
