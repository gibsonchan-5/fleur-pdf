// 手写模式输入接管范围 + 会话生命周期回归测试（无头）。
// 跑法：node scripts/test-ink-scope.mjs
//
// 背景（移动端两手写滚动问题）：
//   ① 手写中切到其他页面，overlay 的 document 监听仍把新页面的触摸当成 PDF 滚动
//      吞掉 → 新页面无法滚动。修复：输入接管限定在绑定的 PDF 视图容器内。
//   ② 打开 epub（同窗格重建视图）再切回 PDF，旧会话挂在已销毁的 viewer 上、
//      body 的 touch-action:none 残留、surfaces 陈旧 → 新 PDF 手指滚不动。
//      修复：视图/文件变化时自动结束会话（静默落盘 + detach + 移除类）；
//      surface 必须与当前页 DOM 同一元素且可见才接管。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const outDir = mkdtempSync(join(tmpdir(), 'fleur-ink-scope-'));
async function bundle(entry, name) {
	const outfile = join(outDir, name);
	await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		outfile,
		logLevel: 'silent',
	});
	return import(pathToFileURL(outfile).href);
}
const guard = await bundle('src/mobile/ink/session-guard.ts', 'session-guard.mjs');
const overlayMod = await bundle('src/mobile/ink/overlay-engine.ts', 'overlay-engine.mjs');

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

/* ============================ 1. 会话离场判定（纯函数） ============================ */

const pdfViewA = { kind: 'pdf-view-A', file: { path: 'book.pdf' } };
const pdfViewB = { kind: 'pdf-view-B', file: { path: 'book.pdf' } };
const epubView = { kind: 'epub-view' };
const noteView = { kind: 'note-view' };
const viewerA = { viewer: { isConnected: true } };
const base = {
	nextFilePath: null,
	inkFilePath: 'book.pdf',
	activeLeafKnown: true,
	activeIsSidebar: false,
	activeView: pdfViewA,
	attachedView: pdfViewA,
	attachedViewer: viewerA,
};

test('仍在同一个 PDF 视图上：保留会话', () => {
	assert.equal(guard.shouldEndInkSession(base), false);
	assert.equal(guard.shouldEndInkSession({ ...base, nextFilePath: 'book.pdf' }), false);
});

test('同叶子打开 epub（file-open 新路径不同）：结束会话', () => {
	assert.equal(
		guard.shouldEndInkSession({ ...base, nextFilePath: 'book.epub', activeView: epubView }),
		true,
	);
	// 事件到达时 activeLeaf.view 还是旧 PDF 视图：仅凭新路径不同也结束
	assert.equal(guard.shouldEndInkSession({ ...base, nextFilePath: 'book.epub' }), true);
});

test('切到笔记 / 其他 PDF 视图（无 file-open 路径）：活动视图变了就结束', () => {
	assert.equal(guard.shouldEndInkSession({ ...base, activeView: noteView }), true);
	assert.equal(guard.shouldEndInkSession({ ...base, activeView: pdfViewB }), true);
});

test('从 epub 切回 PDF（新视图实例 ≠ 旧会话视图）：结束旧会话', () => {
	assert.equal(
		guard.shouldEndInkSession({ ...base, nextFilePath: 'book.pdf', activeView: pdfViewB }),
		true,
	);
});

test('PDF 视图根节点已脱离文档（被卸载/重建）：结束会话', () => {
	assert.equal(
		guard.shouldEndInkSession({
			...base,
			attachedViewer: { viewer: { isConnected: false } },
			activeLeafKnown: false,
		}),
		true,
	);
});

test('焦点落在侧边栏：保留会话（不误伤侧栏阅读/批注）', () => {
	assert.equal(guard.shouldEndInkSession({ ...base, activeIsSidebar: true }), false);
	assert.equal(
		guard.shouldEndInkSession({ ...base, activeIsSidebar: true, nextFilePath: 'other-note.md' }),
		false,
	);
});

test('瞬态拿不到活动叶子且 viewer 仍在文档里：不据此结束', () => {
	assert.equal(guard.shouldEndInkSession({ ...base, activeLeafKnown: false }), false);
	assert.equal(
		guard.shouldEndInkSession({ ...base, activeLeafKnown: false, nextFilePath: 'book.epub' }),
		true,
	);
});

/* ============================ 2. 覆盖层输入接管范围 ============================ */

// 最小 DOM 垫片：overlay 方法直接调用，只需 findScrollable / document.body / getComputedStyle
const bodyFake = { nodeType: 1, tag: 'body' };
globalThis.document = { body: bodyFake };
globalThis.getComputedStyle = (el) => ({ overflowY: el?.overflowY ?? 'visible' });
globalThis.window = {
	requestAnimationFrame: () => 1,
	cancelAnimationFrame: () => undefined,
	setTimeout: (...a) => setTimeout(...a),
	clearTimeout: (...a) => clearTimeout(...a),
};
globalThis.HTMLCanvasElement = class HTMLCanvasElement {};

function makeScroller() {
	return {
		isConnected: true,
		scrollTop: 100,
		scrollLeft: 0,
		scrollHeight: 2000,
		clientHeight: 800,
		overflowY: 'auto',
		styleProps: {},
		setCssStyles(obj) {
			Object.assign(this.styleProps, obj);
		},
		parentElement: bodyFake,
		getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 800, width: 400, height: 800 }),
	};
}

function makePage(pageNo, rect, opts = {}) {
	const page = {
		nodeType: 1,
		tag: `page-${pageNo}`,
		dataset: { pageNumber: String(pageNo) },
		isConnected: opts.isConnected ?? true,
		scrollHeight: rect.height,
		clientHeight: rect.height,
		parentElement: opts.scroller ?? bodyFake,
		getBoundingClientRect: () => rect,
		closest(sel) {
			if (sel.includes('.page[data-page-number]')) return page;
			return null;
		},
	};
	return page;
}

function makeSurface(pageEl, extra = {}) {
	return {
		page: Number(pageEl.dataset.pageNumber),
		el: pageEl,
		committed: { isConnected: true },
		draft: { isConnected: true },
		cctx: {},
		dctx: {},
		dpr: 1,
		cssW: 0,
		cssH: 0,
		resizeObs: { disconnect() {} },
		...extra,
	};
}

function makeTarget(name) {
	return { nodeType: 1, name, closest: () => null };
}

function makeEngine() {
	const eng = new overlayMod.InkOverlayEngine(null);
	eng.containerEl = null;
	return eng;
}

function ev(over = {}) {
	return {
		pointerId: 7,
		pointerType: 'touch',
		clientX: 100,
		clientY: 200,
		width: 10,
		height: 10,
		defaultPrevented: false,
		preventDefault() {
			this.defaultPrevented = true;
		},
		stopPropagation() {},
		...over,
	};
}

test('容器外（其他页面）的手指按下：不启动滚动手势、不吞事件（问题一回归）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const scroller = makeScroller();
	const page = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { scroller });
	container.nodes.add(page);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(page));

	// 其他页面的元素：不在 PDF 容器内，哪怕它碰巧也有 .page 形状
	const otherPage = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 });
	const down = ev({ target: otherPage });
	eng.onPointerDown(down);
	assert.equal(eng.active, null, '容器外按下不应启动滚动/落墨手势');
	const move = ev({ target: otherPage, clientY: 150 });
	eng.onPointerMove(move);
	assert.equal(move.defaultPrevented, false, '容器外 pointermove 不应被 preventDefault');

	// 容器内的页：照常启动滚动（原有功能不变）
	eng.onPointerDown(ev({ target: page }));
	assert.equal(eng.active?.tool?.mode, 'scroll');
	assert.equal(eng.active?.scrollEl, scroller);
});

test('容器内指滑：滚动由引擎驱动、touchmove 仍被拦截（原有滚动行为不变）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const scroller = makeScroller();
	const page = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { scroller });
	container.nodes.add(page);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(page));

	eng.onPointerDown(ev({ target: page }));
	const move = ev({ target: page, clientY: 180 });
	eng.onPointerMove(move);
	assert.equal(move.defaultPrevented, true, 'PDF 内滑动的 pointermove 仍被接管');
	const tm = ev({ target: page });
	eng.onTouchMoveGuard(tm);
	assert.equal(tm.defaultPrevented, true, 'PDF 内滑动的 touchmove 仍被拦截（防掌压滚动）');
	eng.onPointerUp(ev({ target: page }));
	assert.equal(eng.active, null);
	assert.equal(scroller.scrollTop, 120, '向上滑 20px → scrollTop +20（滚动照常生效）');
	assert.equal(scroller.styleProps.willChange, 'auto');
});

test('容器外 touchmove 不拦截；容器内才拦截（新页面/侧栏可滚动）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const scroller = makeScroller();
	const page = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { scroller });
	container.nodes.add(page);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(page));

	eng.onPointerDown(ev({ target: page }));
	const outside = ev({ target: makeTarget('other-page') });
	eng.onTouchMoveGuard(outside);
	assert.equal(outside.defaultPrevented, false, '容器外 touchmove 必须放行');

	const inside = ev({ target: page });
	eng.onTouchMoveGuard(inside);
	assert.equal(inside.defaultPrevented, true);
	eng.onPointerUp(ev({ target: page }));
});

test('隐藏 / 零尺寸页不接管手指（不启动无效滚动手势）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const hidden = makePage(1, { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
	const containerTarget = makeTarget('container');
	container.nodes.add(hidden);
	container.nodes.add(containerTarget);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(hidden));

	eng.onPointerDown(ev({ target: containerTarget, clientX: 10, clientY: 10 }));
	assert.equal(eng.active, null, '隐藏页不应被 nearestSurface 选中');
});

test('陈旧 surface（旧页 DOM）不接管新页面触摸（epub 切回 PDF 的防御兜底）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const oldPage = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { isConnected: false });
	const newPage = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 });
	container.nodes.add(newPage);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	// surfaces 里残留旧 viewer 的 surface（el 是旧页 DOM）
	eng.surfaces.set(1, makeSurface(oldPage));

	eng.onPointerDown(ev({ target: newPage }));
	assert.equal(eng.active, null, '同页码但页面元素不同 → 不认作有效 surface');
});

test('滚动容器脱离文档后 pointermove 自动收尾（不残留手势状态）', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const scroller = makeScroller();
	const page = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { scroller });
	container.nodes.add(page);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(page));

	eng.onPointerDown(ev({ target: page }));
	scroller.isConnected = false;
	eng.onPointerMove(ev({ target: page, clientY: 180 }));
	assert.equal(eng.active, null, '滚动容器被卸载后手势应结束');
});

test('掌压与便签控件放行规则不受影响', () => {
	const eng = makeEngine();
	const container = { nodes: new Set(), contains(n) { return this.nodes.has(n); } };
	const scroller = makeScroller();
	const page = makePage(1, { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }, { scroller });
	const foldTarget = { nodeType: 1, closest: (sel) => (sel.includes('fleur-pdf-note-fold') ? {} : null) };
	container.nodes.add(page);
	container.nodes.add(foldTarget);
	eng.containerEl = container;
	eng.viewer = { viewer: { isConnected: true } };
	eng.surfaces.set(1, makeSurface(page));

	// 掌腹（接触面过大）不启动滚动
	eng.onPointerDown(ev({ target: page, width: 80, height: 80 }));
	assert.equal(eng.active, null, '掌压应被拒止');
	// 便签折叠/删除控件放行
	eng.onPointerDown(ev({ target: foldTarget }));
	assert.equal(eng.active, null, '便签控件上的手指不启动滚动手势');
	// 普通手指仍可滚动
	eng.onPointerDown(ev({ target: page }));
	assert.equal(eng.active?.tool?.mode, 'scroll');
	eng.onPointerUp(ev({ target: page }));
});

/* ============================ 3. 生命周期流程模拟 ============================ */

test('流程模拟：PDF 手写 → 打开 epub（同窗格卸载重建）→ 切回 PDF', () => {
	let session = { active: true, view: pdfViewA, viewer: viewerA, path: 'book.pdf' };
	const decide = (opts) =>
		session.active &&
		guard.shouldEndInkSession({
			nextFilePath: opts.nextFilePath ?? null,
			inkFilePath: session.path,
			activeLeafKnown: true,
			activeIsSidebar: opts.sidebar ?? false,
			activeView: opts.activeView,
			attachedView: session.view,
			attachedViewer: session.viewer,
		});

	// 1) 打开 epub：旧 PDF 视图卸载、epub 视图接手
	viewerA.viewer.isConnected = false;
	assert.equal(decide({ nextFilePath: 'book.epub', activeView: epubView }), true, '应结束手写会话');
	session = { active: false, view: null, viewer: null, path: '' };

	// 2) 回到 PDF（新视图实例）：会话已结束，不残留旧监听/旧类
	const viewerB = { viewer: { isConnected: true } };
	assert.equal(session.active, false, '切回 PDF 时不应残留旧会话');
	// 新会话重新进入（绑定新视图）
	session = { active: true, view: pdfViewB, viewer: viewerB, path: 'book.pdf' };
	// 在新视图上：文件一致、活动视图一致 → 正常保持
	assert.equal(
		guard.shouldEndInkSession({
			nextFilePath: 'book.pdf',
			inkFilePath: 'book.pdf',
			activeLeafKnown: true,
			activeIsSidebar: false,
			activeView: pdfViewB,
			attachedView: session.view,
			attachedViewer: viewerB,
		}),
		false,
		'新会话应正常工作',
	);
});

console.log(`\n${passed} 个断言组通过${process.exitCode ? '（存在失败）' : ''}`);
if (process.exitCode) process.exit(1);
