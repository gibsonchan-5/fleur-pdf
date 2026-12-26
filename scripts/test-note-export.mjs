// note-export 的无头测试：导出路径受管范围（防被篡改的同步副本把覆盖指到别的笔记）。
// 运行：node scripts/test-note-export.mjs

import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workDir = mkdtempSync(join(tmpdir(), 'fleur-note-export-'));
const mockDir = join(workDir, 'mock');
mkdirSync(mockDir, { recursive: true });
const mockObsidian = join(mockDir, 'obsidian.mjs');
writeFileSync(
	mockObsidian,
	`export class Notice { constructor(...args) { this.args = args; } }
export class TFile { constructor(path = '', content = '') { this.path = path; this.content = content; } }
export function normalizePath(p) {
  return String(p).replace(/\\\\/g, '/').replace(/\\/{2,}/g, '/').replace(/^\\/+|\\/+$/g, '');
}
`,
);

const outDir = join(workDir, 'bundle');
// mock 模块保持 external：让插件代码与测试拿到同一个 TFile 类，instanceof 判断才成立
const mockUrl = pathToFileURL(mockObsidian).href;
await build({
	entryPoints: ['src/notes/note-export.ts'],
	outdir: outDir,
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	logLevel: 'silent',
	plugins: [{
		name: 'mock-obsidian',
		setup(b) {
			b.onResolve({ filter: /^obsidian$/ }, () => ({ path: mockUrl, external: true }));
		},
	}],
});

const { TFile } = await import(pathToFileURL(mockObsidian).href);
const { isManagedExportPath, defaultExportPath, exportNotesToMd } = await import(
	pathToFileURL(join(outDir, 'note-export.js')).href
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
async function testAsync(name, fn) {
	try {
		await fn();
		passed++;
		console.log(`  ✓ ${name}`);
	} catch (e) {
		console.error(`  ✗ ${name}\n    ${e.message}`);
		process.exitCode = 1;
	}
}

function makeVault(initial = {}) {
	const entries = new Map();
	for (const [path, content] of Object.entries(initial)) entries.set(path, new TFile(path, content));
	const modified = [];
	const created = [];
	const folders = [];
	const vault = {
		entries,
		modified,
		created,
		folders,
		getAbstractFileByPath(path) {
			return entries.get(path) ?? null;
		},
		async createFolder(folder) {
			folders.push(folder);
			entries.set(folder, { folder: true });
		},
		async create(path, md) {
			if (entries.has(path)) throw new Error('already exists');
			const f = new TFile(path, md);
			entries.set(path, f);
			created.push(path);
			return f;
		},
		async modify(file, md) {
			file.content = md;
			modified.push(file.path);
		},
	};
	return vault;
}

const mkLayer = (over = {}) => {
	const layer = {
		currentPdfPath: 'papers/book.pdf',
		currentNotes: [{ id: 'n1', page: 1, x: 10, y: 20, w: 220, h: 160, text: '便签内容', createdAt: 1, updatedAt: 1 }],
		currentExportPath: '',
		exportPathCalls: [],
		setExportPath(path) {
			this.currentExportPath = path;
			this.exportPathCalls.push(path);
		},
		...over,
	};
	return layer;
};

/* ------------------------------ 路径范围纯函数 ------------------------------ */

test('isManagedExportPath：必须位于当前 noteFolder 下且为 .md', () => {
	const plugin = { settings: { noteFolder: 'FleurPDF' } };
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/便签 book.md'), true);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/export.md'), true);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF2/export.md'), false);
	assert.equal(isManagedExportPath(plugin, 'Other/export.md'), false);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/../Other/export.md'), false);
	assert.equal(isManagedExportPath(plugin, '../FleurPDF/export.md'), false);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/a.txt'), false);
	assert.equal(isManagedExportPath(plugin, '/FleurPDF/export.md'), false);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF\\export.md'), false);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/'), false);
	assert.equal(isManagedExportPath(plugin, ''), false);
});

test('isManagedExportPath：noteFolder 为空 = vault 根目录（仅顶层 .md）', () => {
	const plugin = { settings: { noteFolder: '' } };
	assert.equal(isManagedExportPath(plugin, 'export.md'), true);
	assert.equal(isManagedExportPath(plugin, 'FleurPDF/export.md'), false);
	const slashed = { settings: { noteFolder: ' /FleurPDF/ ' } };
	assert.equal(isManagedExportPath(slashed, 'FleurPDF/export.md'), true);
});

test('defaultExportPath：落在 noteFolder 下并替换非法文件名 / 后缀', () => {
	const plugin = { settings: { noteFolder: 'FleurPDF' } };
	assert.equal(defaultExportPath(plugin, 'papers/A#B?.PDF'), 'FleurPDF/便签 A_B_.md');
	assert.equal(defaultExportPath({ settings: { noteFolder: '' } }, 'book.pdf'), '便签 book.md');
});

/* ------------------------------ 导出覆盖行为 ------------------------------ */

await testAsync('记忆路径在 noteFolder 内且存在 → 原地覆盖，不新建默认文件', async () => {
	const vault = makeVault({ 'FleurPDF/便签 book.md': 'old' });
	const plugin = { settings: { noteFolder: 'FleurPDF' }, app: { vault } };
	const layer = mkLayer({ currentExportPath: 'FleurPDF/便签 book.md' });
	await exportNotesToMd(plugin, layer);
	assert.deepEqual(vault.modified, ['FleurPDF/便签 book.md']);
	assert.deepEqual(vault.created, []);
	assert.ok(vault.entries.get('FleurPDF/便签 book.md').content.includes('便签内容'));
	assert.equal(layer.currentExportPath, 'FleurPDF/便签 book.md');
});

await testAsync('记忆路径越界（指向其他文件夹的笔记）→ 拒绝覆盖，回退默认路径', async () => {
	const vault = makeVault({
		'Notes/important.md': 'KEEP',
		'FleurPDF/便签 book.md': 'old-default',
	});
	const plugin = { settings: { noteFolder: 'FleurPDF' }, app: { vault } };
	const layer = mkLayer({ currentExportPath: 'Notes/important.md' });
	await exportNotesToMd(plugin, layer);
	assert.equal(vault.entries.get('Notes/important.md').content, 'KEEP', '范围外笔记不得被覆盖');
	assert.deepEqual(vault.modified, ['FleurPDF/便签 book.md']);
	assert.equal(layer.currentExportPath, 'FleurPDF/便签 book.md');
});

await testAsync('记忆路径含目录穿越 / 非 md → 回退默认路径，首次导出自动建文件夹', async () => {
	const vault = makeVault({ 'Notes/secret.md': 'KEEP' });
	const plugin = { settings: { noteFolder: 'FleurPDF' }, app: { vault } };
	const layer = mkLayer({ currentExportPath: 'FleurPDF/../Notes/secret.md' });
	await exportNotesToMd(plugin, layer);
	assert.equal(vault.entries.get('Notes/secret.md').content, 'KEEP');
	assert.deepEqual(vault.created, ['FleurPDF/便签 book.md']);
	assert.ok(vault.folders.includes('FleurPDF'));
	assert.equal(layer.currentExportPath, 'FleurPDF/便签 book.md');
});

console.log(`\n${passed} 个断言组通过${process.exitCode ? '（存在失败）' : ''}`);
if (process.exitCode) process.exit(1);
