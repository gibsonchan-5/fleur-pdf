// 移动端便签编辑面板（NoteEditorSheet）的回归测试（无头）。
// 跑法：node scripts/test-note-editor.mjs
//
// 背景：Android WebView 里嵌在 pdf.js 页面内的便签 textarea 退格删除发粘，
// 移动端把正文编辑挪到 body 级底部面板（与已顺畅的批注弹窗同级）。
// 这里用最小 DOM 夹具驱动面板，固定：打开/聚焦、输入回写、切便签先收尾上一张、
// 完成 / Esc / 点外部 / 退后台收尾落盘、点面板内与页内便签不误关、销毁摘 DOM。
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/* ------------------------------ 最小 DOM 夹具 ------------------------------ */

class FakeEl {
	constructor(tag, doc) {
		this.tagName = String(tag).toUpperCase();
		this.ownerDocument = doc;
		this._classes = new Set();
		this.children = [];
		this.parentNode = null;
		this.attrs = new Map();
		this.listeners = new Map();
		this.value = '';
		this.placeholder = '';
		this.textContent = '';
		this.classList = {
			add: (...cs) => cs.forEach((c) => this._classes.add(c)),
			remove: (...cs) => cs.forEach((c) => this._classes.delete(c)),
			contains: (c) => this._classes.has(c),
			toggle: (c, on) => {
				const want = on === undefined ? !this._classes.has(c) : !!on;
				if (want) this._classes.add(c);
				else this._classes.delete(c);
				return want;
			},
		};
	}
	get className() {
		return Array.from(this._classes).join(' ');
	}
	set className(v) {
		this._classes = new Set(String(v).split(/\s+/).filter(Boolean));
	}
	setAttribute(k, v) {
		this.attrs.set(k, String(v));
	}
	getAttribute(k) {
		return this.attrs.has(k) ? this.attrs.get(k) : null;
	}
	appendChild(child) {
		if (child.parentNode) child.parentNode.removeChild(child);
		child.parentNode = this;
		this.children.push(child);
		return child;
	}
	removeChild(child) {
		const i = this.children.indexOf(child);
		if (i >= 0) this.children.splice(i, 1);
		child.parentNode = null;
		return child;
	}
	remove() {
		if (this.parentNode) this.parentNode.removeChild(this);
	}
	contains(node) {
		let cur = node;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parentNode;
		}
		return false;
	}
	matches(sel) {
		return sel
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.some((part) => {
				if (part.startsWith('.')) return this._classes.has(part.slice(1));
				return this.tagName === part.toUpperCase();
			});
	}
	closest(sel) {
		let cur = this;
		while (cur && cur.matches) {
			if (cur.matches(sel)) return cur;
			cur = cur.parentNode;
		}
		return null;
	}
	addEventListener(type, fn, capture) {
		if (!this.listeners.has(type)) this.listeners.set(type, []);
		this.listeners.get(type).push({ fn, capture: !!capture });
	}
	removeEventListener(type, fn) {
		const list = this.listeners.get(type) || [];
		this.listeners.set(
			type,
			list.filter((x) => x.fn !== fn),
		);
	}
	dispatchEvent(type, evt) {
		const e = evt || makeEvent(type, this);
		e.target = e.target || this;
		for (const { fn } of (this.listeners.get(type) || []).slice()) fn(e);
		return e;
	}
	focus() {
		this.ownerDocument.activeElement = this;
	}
	blur() {
		if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null;
	}
}

function makeEvent(type, target, extra) {
	return {
		type,
		target: target || null,
		defaultPrevented: false,
		propagationStopped: false,
		preventDefault() {
			this.defaultPrevented = true;
		},
		stopPropagation() {
			this.propagationStopped = true;
		},
		...(extra || {}),
	};
}

function installDom() {
	const doc = {
		activeElement: null,
		hidden: false,
		docListeners: new Map(),
		createElement(tag) {
			return new FakeEl(tag, doc);
		},
		addEventListener(type, fn, capture) {
			if (!this.docListeners.has(type)) this.docListeners.set(type, []);
			this.docListeners.get(type).push({ fn, capture: !!capture });
		},
		removeEventListener(type, fn) {
			const list = this.docListeners.get(type) || [];
			this.docListeners.set(
				type,
				list.filter((x) => x.fn !== fn),
			);
		},
		dispatchCapture(type, target, extra) {
			const e = makeEvent(type, target, extra);
			for (const { fn } of (this.docListeners.get(type) || []).slice()) fn(e);
			return e;
		},
	};
	doc.body = new FakeEl('body', doc);
	globalThis.document = doc;
	return doc;
}

const doc = installDom();

const tmpDir = mkdtempSync(join(tmpdir(), 'fleur-note-editor-'));
const outfile = join(tmpDir, 'note-editor.mjs');
await build({
	entryPoints: ['src/notes/note-editor.ts'],
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	outfile,
	logLevel: 'silent',
});
const touchOut = join(tmpDir, 'note-touch.mjs');
await build({
	entryPoints: ['src/notes/note-touch.ts'],
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	outfile: touchOut,
	logLevel: 'silent',
});
const { NoteEditorSheet } = await import(pathToFileURL(outfile).href);
const { isNoteEditorTarget } = await import(pathToFileURL(touchOut).href);

/* ------------------------------ 测试 ------------------------------ */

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

function makeSheet() {
	globalThis.document = installDom();
	const calls = { change: [], flush: [], guard: [] };
	const sheet = new NoteEditorSheet({
		onChange: (id, v) => calls.change.push([id, v]),
		onFlush: (id) => calls.flush.push(id),
		onKeyGuard: (a) => calls.guard.push(a),
	});
	const els = () => {
		const root = globalThis.document.body.children.find((c) => c.classList.contains('fleur-pdf-note-editor'));
		const ta = root && root.children.find((c) => c.classList.contains('fleur-pdf-note-editor-text'));
		const done = root && root.children[0].children.find((c) => c.classList.contains('fleur-pdf-note-editor-done'));
		return { root, ta, done };
	};
	return { sheet, calls, els, doc: globalThis.document };
}

test('打开面板：显示、聚焦正文、接管左右键、带入当前正文', () => {
	const { sheet, calls, els } = makeSheet();
	sheet.open('n1', '旧内容');
	const { root, ta } = els();
	assert.ok(root, '面板已挂到 body');
	assert.equal(root.classList.contains('is-hidden'), false);
	assert.equal(ta.value, '旧内容');
	assert.equal(globalThis.document.activeElement, ta, '正文获得焦点');
	assert.equal(sheet.active, true);
	assert.equal(sheet.editingNoteId, 'n1');
	assert.deepEqual(calls.guard, [true]);
	assert.deepEqual(calls.flush, []);
});

test('重复打开同一张：只重新聚焦，不重复收尾 / 不重复接管', () => {
	const { sheet, calls } = makeSheet();
	sheet.open('n1', 'a');
	sheet.open('n1', 'ignored-old-text');
	assert.equal(calls.guard.length, 2);
	assert.equal(calls.guard[1], true);
	assert.deepEqual(calls.flush, []);
});

test('输入事件回写便签 id 与新正文', () => {
	const { sheet, calls, els } = makeSheet();
	sheet.open('n1', '');
	const { ta } = els();
	ta.value = '你好';
	ta.dispatchEvent('input', makeEvent('input', ta));
	assert.deepEqual(calls.change, [['n1', '你好']]);
});

test('切换到另一张便签：先收尾上一张再载入新正文', () => {
	const { sheet, calls, els } = makeSheet();
	sheet.open('n1', '一');
	sheet.open('n2', '二');
	assert.deepEqual(calls.flush, ['n1']);
	assert.deepEqual(calls.guard, [true, false, true]);
	const { ta } = els();
	assert.equal(ta.value, '二');
	assert.equal(sheet.editingNoteId, 'n2');
});

test('点「完成」：隐藏面板、归还左右键、收尾落盘一次', () => {
	const { sheet, calls, els } = makeSheet();
	sheet.open('n1', 'x');
	const { root, done } = els();
	done.dispatchEvent('click', makeEvent('click', done));
	assert.equal(root.classList.contains('is-hidden'), true);
	assert.equal(sheet.active, false);
	assert.equal(sheet.editingNoteId, null);
	assert.deepEqual(calls.flush, ['n1']);
	assert.equal(calls.guard[calls.guard.length - 1], false);
	assert.equal(globalThis.document.activeElement, null, '焦点已释放');
});

test('Esc 关闭并落盘', () => {
	const { sheet, calls, els } = makeSheet();
	sheet.open('n1', 'x');
	const { ta } = els();
	ta.dispatchEvent('keydown', makeEvent('keydown', ta, { key: 'Escape' }));
	assert.equal(sheet.active, false);
	assert.deepEqual(calls.flush, ['n1']);
});

test('点面板外部：关闭并落盘；点面板内 / 页内便签正文不关', () => {
	const { sheet, calls, els, doc: d } = makeSheet();
	sheet.open('n1', 'x');
	const { root, ta } = els();
	d.dispatchCapture('pointerdown', ta);
	assert.equal(sheet.active, true, '点面板内不关');
	const inlineTa = d.createElement('textarea');
	inlineTa.className = 'fleur-pdf-note-text';
	d.body.appendChild(inlineTa);
	d.dispatchCapture('pointerdown', inlineTa);
	assert.equal(sheet.active, true, '点页内便签正文不关（交给它的 focus/click 切便签）');
	d.dispatchCapture('pointerdown', d.body);
	assert.equal(sheet.active, false, '点面板外关闭');
	assert.deepEqual(calls.flush, ['n1']);
	assert.ok(root.classList.contains('is-hidden'));
});

test('关闭后不再响应旧的外部点击 / 退后台', () => {
	const { sheet, calls, doc: d } = makeSheet();
	sheet.open('n1', 'x');
	sheet.close(true);
	const n = calls.flush.length;
	d.dispatchCapture('pointerdown', d.body);
	d.hidden = true;
	d.dispatchCapture('visibilitychange', d.body);
	assert.equal(calls.flush.length, n, '不重复收尾');
});

test('应用退后台：落盘但不关面板、不归还左右键', () => {
	const { sheet, calls, doc: d } = makeSheet();
	sheet.open('n1', 'x');
	d.hidden = true;
	d.dispatchCapture('visibilitychange', d.body);
	assert.deepEqual(calls.flush, ['n1']);
	assert.equal(sheet.active, true);
	assert.deepEqual(calls.guard, [true]);
});

test('close(false)：丢弃改动（便签被删除），不落盘', () => {
	const { sheet, calls } = makeSheet();
	sheet.open('n1', 'x');
	sheet.close(false);
	assert.equal(sheet.active, false);
	assert.deepEqual(calls.flush, []);
});

test('destroy：收尾并摘掉面板 DOM，重复销毁安全', () => {
	const { sheet, calls, els, doc: d } = makeSheet();
	sheet.open('n1', 'x');
	const { root } = els();
	sheet.destroy();
	assert.deepEqual(calls.flush, ['n1']);
	assert.equal(root.parentNode, null);
	assert.equal(d.body.children.includes(root), false);
	sheet.destroy();
	sheet.close(true);
	assert.equal(calls.flush.length, 1);
});

test('isNoteEditorTarget：面板内命中，页内便签 / null / 非元素不命中', () => {
	const { sheet, els, doc: d } = makeSheet();
	sheet.open('n1', 'x');
	const { root, ta } = els();
	assert.equal(isNoteEditorTarget(ta), true, '面板内 textarea 命中');
	assert.equal(isNoteEditorTarget(root.children[0]), true, '面板内按钮命中');
	const outside = d.createElement('div');
	outside.className = 'fleur-pdf-note';
	d.body.appendChild(outside);
	assert.equal(isNoteEditorTarget(outside), false);
	assert.equal(isNoteEditorTarget(d.body), false);
	assert.equal(isNoteEditorTarget(null), false);
	assert.equal(isNoteEditorTarget({}), false);
});

console.log(`\n${passed} 个断言组通过`);
