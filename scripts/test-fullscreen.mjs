// 阅读全屏状态机的无头测试：桌面进入全屏快照侧栏并收起，退出按快照只恢复原本展开的侧栏。
// 运行：node scripts/test-fullscreen.mjs

import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workDir = mkdtempSync(join(tmpdir(), 'fleur-fullscreen-'));
const mockDir = join(workDir, 'mock');
mkdirSync(mockDir, { recursive: true });
const mockObsidian = join(mockDir, 'obsidian.mjs');
writeFileSync(
	mockObsidian,
	`export const Platform = { isMobile: false };
export class Notice { constructor(...args) { this.args = args; } }
export function setIcon() {}
`,
);

const outDir = join(workDir, 'bundle');
await build({
	entryPoints: ['src/fullscreen.ts'],
	outdir: outDir,
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	alias: { obsidian: mockObsidian },
	logLevel: 'silent',
});

const { toggleFocusState } = await import(pathToFileURL(join(outDir, 'fullscreen.js')).href);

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

test('进入全屏：两侧都展开时记录快照并收起两侧', () => {
	const t = toggleFocusState(null, false, false);
	assert.equal(t.active, true);
	assert.deepEqual(t.snapshot, { left: false, right: false });
	assert.equal(t.collapseLeft, true);
	assert.equal(t.collapseRight, true);
	assert.equal(t.expandLeft, false);
	assert.equal(t.expandRight, false);
});

test('进入全屏：已收起的一侧不再重复收起，快照保留真实状态', () => {
	const t = toggleFocusState(null, true, false);
	assert.deepEqual(t.snapshot, { left: true, right: false });
	assert.equal(t.collapseLeft, false);
	assert.equal(t.collapseRight, true);
});

test('退出全屏：只展开进入前原本展开的侧栏', () => {
	const snapshot = { left: false, right: true };
	const t = toggleFocusState(snapshot, true, true);
	assert.equal(t.active, false);
	assert.equal(t.snapshot, null);
	assert.equal(t.expandLeft, true);
	assert.equal(t.expandRight, false);
	assert.equal(t.collapseLeft, false);
	assert.equal(t.collapseRight, false);
});

test('退出后再次进入：按当前侧栏状态重新取快照，不沿用旧值', () => {
	const exited = toggleFocusState({ left: false, right: false }, true, true);
	assert.equal(exited.snapshot, null);
	const reentered = toggleFocusState(exited.snapshot, true, false);
	assert.deepEqual(reentered.snapshot, { left: true, right: false });
	assert.equal(reentered.collapseRight, true);
	assert.equal(reentered.collapseLeft, false);
});

console.log(`\n${passed} 个断言组通过${process.exitCode ? '（存在失败）' : ''}`);
if (process.exitCode) process.exit(1);
