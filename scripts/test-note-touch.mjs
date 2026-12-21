// 手写模式下便签折叠/删除控件触屏可点的回归测试（无头）。
// 跑法：node scripts/test-note-touch.mjs
//
// 背景：移动端进入手写模式后，overlay-engine 的 document 捕获监听会把手指
// 落在便签上的 pointerdown 当成滚动手势启动，note-layer 的 click 又因
// yieldsToInk（非鼠标让位）直接 return → 折叠便签永远展不开。
// 修复：折叠/删除按钮是显式控件，手指点按放行（overlay 不拦截 + click 不 yield）；
// 控件以外的便签区域仍让位给手写/滚动。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const outDir = mkdtempSync(join(tmpdir(), 'fleur-note-touch-'));
const outfile = join(outDir, 'note-touch.mjs');
await build({
	entryPoints: ['src/notes/note-touch.ts'],
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	outfile,
	logLevel: 'silent',
});
const { NOTE_TOUCH_CONTROLS, isNoteTouchControl, noteInteractionYieldsToInk } = await import(
	pathToFileURL(outfile).href
);

let passed = 0;
function test(name, fn) {
	try {
		fn();
		passed++;
		console.log(`  ✓ ${name}`);
	} catch (e) {
		console.error(`  ✗ ${name}\n    ${e.message}`);
		process.exitCode = 1;
	}
}

/** 最小元素：自身/祖先匹配选择器的集合。 */
function mkEl(classes = []) {
	const el = {
		classes,
		closest(sel) {
			const wanted = sel.split(',').map((s) => s.trim().replace(/^\./, ''));
			return classes.some((c) => wanted.includes(c)) ? el : null;
		},
	};
	return el;
}

const fold = mkEl(['fleur-pdf-note-fold']);
const del = mkEl(['fleur-pdf-note-del']);
const bar = mkEl(['fleur-pdf-note-bar']);
const text = mkEl(['fleur-pdf-note-text']);
const note = mkEl(['fleur-pdf-note']);
// 点击图标内 svg 时事件目标可能是子节点，closest 命中父控件
const svgInFold = { closest: (sel) => (sel.includes('fleur-pdf-note-fold') ? fold : null) };

test('选择器覆盖折叠与删除两个控件', () => {
	assert.ok(NOTE_TOUCH_CONTROLS.includes('.fleur-pdf-note-fold'));
	assert.ok(NOTE_TOUCH_CONTROLS.includes('.fleur-pdf-note-del'));
});

test('isNoteTouchControl：折叠/删除及其子元素命中，正文/顶栏/null 不命中', () => {
	assert.equal(isNoteTouchControl(fold), true);
	assert.equal(isNoteTouchControl(del), true);
	assert.equal(isNoteTouchControl(svgInFold), true);
	assert.equal(isNoteTouchControl(bar), false);
	assert.equal(isNoteTouchControl(text), false);
	assert.equal(isNoteTouchControl(note), false);
	assert.equal(isNoteTouchControl(null), false);
});

test('非手写模式：任何点击都不让位', () => {
	assert.equal(noteInteractionYieldsToInk(false, 'touch', fold), false);
	assert.equal(noteInteractionYieldsToInk(false, 'touch', text), false);
	assert.equal(noteInteractionYieldsToInk(false, undefined, note), false);
});

test('手写模式 + 鼠标：始终不让位（桌面端交互不变）', () => {
	assert.equal(noteInteractionYieldsToInk(true, 'mouse', fold), false);
	assert.equal(noteInteractionYieldsToInk(true, 'mouse', text), false);
	assert.equal(noteInteractionYieldsToInk(true, 'mouse', bar), false);
});

test('手写模式 + 手指点折叠按钮：不让位（可展开/折叠）', () => {
	assert.equal(noteInteractionYieldsToInk(true, 'touch', fold), false);
	assert.equal(noteInteractionYieldsToInk(true, 'touch', svgInFold), false);
	assert.equal(noteInteractionYieldsToInk(true, 'touch', del), false);
});

test('手写模式 + iOS click 无 pointerType：控件仍放行', () => {
	assert.equal(noteInteractionYieldsToInk(true, undefined, fold), false);
	assert.equal(noteInteractionYieldsToInk(true, undefined, svgInFold), false);
	assert.equal(noteInteractionYieldsToInk(true, undefined, del), false);
});

test('手写模式 + 手指落在控件以外（顶栏/正文/空白）：仍让位给书写滚动', () => {
	assert.equal(noteInteractionYieldsToInk(true, 'touch', bar), true);
	assert.equal(noteInteractionYieldsToInk(true, 'touch', text), true);
	assert.equal(noteInteractionYieldsToInk(true, 'touch', note), true);
	assert.equal(noteInteractionYieldsToInk(true, 'touch', null), true);
	assert.equal(noteInteractionYieldsToInk(true, undefined, bar), true);
});

test('手写模式 + 触控笔：控件与正文都仍让位（笔迹可穿过便签落墨）', () => {
	assert.equal(noteInteractionYieldsToInk(true, 'pen', fold), true);
	assert.equal(noteInteractionYieldsToInk(true, 'pen', text), true);
	assert.equal(noteInteractionYieldsToInk(true, 'pen', note), true);
});

test('事件流模拟：手写模式下手指点折叠键 → overlay 不启动滚动，click 展开便签', () => {
	let scrollStarted = false;
	let inkActive = true;
	let collapsed = true;
	// overlay-engine onPointerDown 的 touch 分支（控件放行）
	const overlayTouchDown = (target) => {
		if (isNoteTouchControl(target)) return;
		scrollStarted = true;
	};
	// note-layer fold click 监听
	const onFoldClick = (target, pointerType) => {
		if (noteInteractionYieldsToInk(inkActive, pointerType, target)) return;
		collapsed = !collapsed;
	};
	overlayTouchDown(fold);
	assert.equal(scrollStarted, false, '控件上不应启动滚动手势');
	onFoldClick(fold, 'touch');
	assert.equal(collapsed, false, '折叠便签应被展开');
	// 再点一次收回
	overlayTouchDown(svgInFold);
	onFoldClick(svgInFold, undefined);
	assert.equal(collapsed, true, '再次点按应收起');
	// 手指落在便签正文：仍启动滚动（不因修复破坏滚动）
	scrollStarted = false;
	overlayTouchDown(text);
	assert.equal(scrollStarted, true);
	// 非手写模式点控件：照常展开
	inkActive = false;
	onFoldClick(fold, 'touch');
	assert.equal(collapsed, false);
});

console.log(`\n${passed} 个断言组通过${process.exitCode ? '（存在失败）' : ''}`);
if (process.exitCode) process.exit(1);
