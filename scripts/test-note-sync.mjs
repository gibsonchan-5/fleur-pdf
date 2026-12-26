// note-sync 的无头测试：esbuild 打包成 ESM → node:assert 逐分支断言。
// 运行：node scripts/test-note-sync.mjs
// 依赖仓库内 esbuild（devDependency），不引入测试框架。

import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workDir = mkdtempSync(join(tmpdir(), 'fleur-note-sync-'));
const mockDir = join(workDir, 'mock');
mkdirSync(mockDir, { recursive: true });
const mockObsidian = join(mockDir, 'obsidian.mjs');
writeFileSync(
	mockObsidian,
	`export class App {}
export function normalizePath(p) {
  return String(p).replace(/\\\\/g, '/').replace(/\\/{2,}/g, '/').replace(/\\/$/, '');
}
`,
);

const outDir = join(workDir, 'bundle');
await build({
	entryPoints: ['src/notes/note-sync.ts', 'src/notes/note-store.ts'],
	outdir: outDir,
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	alias: { obsidian: mockObsidian },
	logLevel: 'silent',
});

const { NOTE_SYNC_DIR, NoteSync, noteSyncFileName, mergeNotesData, notesContentKey } = await import(
	pathToFileURL(join(outDir, 'note-sync.js')).href
);
const { NoteStore, notesKey, sanitizeNotes, sanitizeExportPath } = await import(pathToFileURL(join(outDir, 'note-store.js')).href);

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

const mkNote = (id, over = {}) => ({
	id,
	page: 1,
	x: 10,
	y: 20,
	w: 220,
	h: 160,
	text: `note-${id}`,
	createdAt: 1000,
	updatedAt: 1000,
	...over,
});

console.log(`NOTE_SYNC_DIR = ${NOTE_SYNC_DIR}`);
assert.equal(NOTE_SYNC_DIR, 'FleurPDF/data/notes');

/* ------------------------------ 文件名 ------------------------------ */
test('noteSyncFileName：同名不同路径不冲突（hash 后缀）', () => {
	const a = noteSyncFileName('notes/book.pdf');
	const b = noteSyncFileName('papers/book.pdf');
	assert.notEqual(a, b);
	assert.ok(a.endsWith('.json'));
	assert.ok(!a.includes('/'), '文件名内不应含路径分隔符');
});
test('noteSyncFileName：哈希与本地 sidecar 同源', () => {
	const p = 'books/deep-work.pdf';
	assert.equal(noteSyncFileName(p), `deep-work.pdf.${notesKey(p).replace(/^notes-/, '')}.json`);
});

/* ------------------------------ 合并语义 ------------------------------ */
test('远端独有便签 → 收编（changed=true）', () => {
	const local = { notes: [mkNote('l1')], exportPath: '', tombstones: {} };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [mkNote('r1')], tombstones: {} };
	const { data, changed } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes.map((n) => n.id).sort(), ['l1', 'r1']);
	assert.equal(changed, true);
});
test('同 id 冲突：updatedAt 后写者胜（远端更新 → 保留远端）', () => {
	const local = { notes: [mkNote('n1', { text: 'old', updatedAt: 1000 })], exportPath: '' };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [mkNote('n1', { text: 'new', updatedAt: 2000 })],
		tombstones: {},
	};
	const { data } = mergeNotesData(local, remote);
	assert.equal(data.notes[0].text, 'new');
});
test('同 id 冲突：本端更新 → 保留本端', () => {
	const local = { notes: [mkNote('n1', { text: 'new', updatedAt: 3000 })], exportPath: '' };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [mkNote('n1', { text: 'old', updatedAt: 2000 })],
		tombstones: {},
	};
	const { data } = mergeNotesData(local, remote);
	assert.equal(data.notes[0].text, 'new');
});
test('旧数据缺 updatedAt：对端带编辑时刻 → 对端胜', () => {
	const local = { notes: [mkNote('n1', { text: 'legacy', updatedAt: undefined })], exportPath: '' };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [mkNote('n1', { text: 'edited', updatedAt: 2000 })],
		tombstones: {},
	};
	const { data } = mergeNotesData(local, remote);
	assert.equal(data.notes[0].text, 'edited');
});
test('双方都缺 updatedAt → 本端胜（与批注同步一致）', () => {
	const local = { notes: [mkNote('n1', { text: 'mine', updatedAt: undefined })], exportPath: '' };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [mkNote('n1', { text: 'theirs', updatedAt: undefined })],
		tombstones: {},
	};
	const { data } = mergeNotesData(local, remote);
	assert.equal(data.notes[0].text, 'mine');
});
test('墓碑：本端删除（墓碑新于条目）→ 远端旧条目被过滤', () => {
	const local = { notes: [], exportPath: '', tombstones: { n1: 5000 } };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [mkNote('n1')], tombstones: {} };
	const { data } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes, []);
	assert.equal(data.tombstones.n1, 5000);
});
test('墓碑：对端删除（远端墓碑更新）→ 本端条目跟随删除', () => {
	const local = { notes: [mkNote('n1')], exportPath: '', tombstones: {} };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [], tombstones: { n1: 5000 } };
	const { data, changed } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes, []);
	assert.equal(data.tombstones.n1, 5000);
	assert.equal(changed, true);
});
test('删除后在别处重新编辑（updatedAt 晚于墓碑）→ 存活', () => {
	const local = { notes: [], exportPath: '', tombstones: { n1: 5000 } };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [mkNote('n1', { text: 'revived', updatedAt: 6000 })],
		tombstones: {},
	};
	const { data } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes.map((n) => n.text), ['revived']);
});
test('墓碑并集保留（同 id 取更晚时刻）', () => {
	const local = { notes: [], exportPath: '', tombstones: { a: 1000, b: 3000 } };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [], tombstones: { b: 2000, c: 4000 } };
	const { data } = mergeNotesData(local, remote);
	assert.deepEqual(data.tombstones, { a: 1000, b: 3000, c: 4000 });
});
test('删除时未带墓碑（旧缺陷路径）会被旧副本复活 → 证明墓碑必须与删除同次落盘', () => {
	const local = { notes: [], exportPath: '', tombstones: {} };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [mkNote('n1')], tombstones: {} };
	const { data } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes.map((n) => n.id), ['n1']);
});
test('exportPath：本端非空优先；本端为空采用对端', () => {
	const local1 = { notes: [], exportPath: 'FleurPDF/export-mine.md', tombstones: {} };
	const remote1 = { version: 1, file: 'a.pdf', updatedAt: '', notes: [], exportPath: 'FleurPDF/export-old.md', tombstones: {} };
	assert.equal(mergeNotesData(local1, remote1).data.exportPath, 'FleurPDF/export-mine.md');
	const local2 = { notes: [], exportPath: '', tombstones: {} };
	assert.equal(mergeNotesData(local2, remote1).data.exportPath, 'FleurPDF/export-old.md');
});
test('合并结果排序确定（页 → createdAt → id），再合并一跳幂等', () => {
	const local = { notes: [mkNote('b', { createdAt: 200 }), mkNote('a', { createdAt: 200 })], exportPath: '', tombstones: {} };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [mkNote('c', { page: 0 + 1, createdAt: 100 })], tombstones: {} };
	const { data } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes.map((n) => n.id), ['c', 'a', 'b']);
	const second = mergeNotesData({ notes: data.notes, exportPath: data.exportPath, tombstones: data.tombstones }, remote);
	assert.equal(second.changed, false);
});
test('脏数据防御：远端 notes 非数组 / tombstones 非对象 → 按空处理不抛', () => {
	const local = { notes: [mkNote('l1')], exportPath: '', tombstones: {} };
	const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: 'oops', tombstones: 'oops' };
	const { data, changed } = mergeNotesData(local, remote);
	assert.deepEqual(data.notes.map((n) => n.id), ['l1']);
	assert.equal(changed, false);
});
test('远端 null → 本端原样', () => {
	const local = { notes: [mkNote('l1')], exportPath: '', tombstones: {} };
	const { data, changed } = mergeNotesData(local, null);
	assert.equal(changed, false);
	assert.deepEqual(data.notes.map((n) => n.id), ['l1']);
});
test('内容相同但对象引用不同 → changed=false（不产生同步风暴）', () => {
	const local = { notes: [mkNote('l1')], exportPath: '', tombstones: {} };
	const remote = {
		version: 1,
		file: 'a.pdf',
		updatedAt: '',
		notes: [JSON.parse(JSON.stringify(mkNote('l1')))],
		tombstones: {},
	};
	const { changed } = mergeNotesData(local, remote);
	assert.equal(changed, false);
	const key = notesContentKey(local);
	assert.equal(key, notesContentKey({ notes: [JSON.parse(JSON.stringify(mkNote('l1')))], exportPath: '', tombstones: {} }));
});

/* ------------------------------ NoteSync 双端往返（内存 vault） ------------------------------ */

function makeFs() {
	const files = new Map();
	const dirs = new Set(['.obsidian', '.obsidian/plugins', '.obsidian/plugins/fleur-pdf', '.obsidian/plugins/fleur-pdf/data']);
	const parent = (p) => p.split('/').slice(0, -1).join('/');
	const adapter = {
		async exists(p) {
			return files.has(p) || dirs.has(p);
		},
		async read(p) {
			if (!files.has(p)) throw new Error(`ENOENT ${p}`);
			return files.get(p);
		},
		async write(p, data) {
			const d = parent(p);
			if (d && !dirs.has(d)) throw new Error(`missing dir ${d}`);
			files.set(p, data);
		},
		async remove(p) {
			files.delete(p);
		},
		async mkdir(p) {
			dirs.add(p);
		},
		async list(p) {
			const prefix = p.endsWith('/') ? p : `${p}/`;
			const out = [...files.keys()].filter(
				(f) => f.startsWith(prefix) && !f.slice(prefix.length).includes('/'),
			);
			return { files: out };
		},
	};
	return { files, adapter };
}
function makeDevice(fs, pluginId = 'fleur-pdf') {
	// 同一 vault：配置目录在各设备本地互不相通，这里用独立 fs 模拟各端本地目录
	return { app: { vault: { configDir: '.obsidian', adapter: fs.adapter } }, pluginId };
}

await testAsync('双端往返：A 写便签 → 同步副本可见 → B 拉取得到 → B 删除 → A 拉取消失且不复活', async () => {
	const fsA = makeFs();
	const fsB = makeFs();
	const syncEnabled = { on: true };
	const syncA = new NoteSync(makeDevice(fsA).app, () => syncEnabled.on);
	const syncB = new NoteSync(makeDevice(fsB).app, () => syncEnabled.on);
	const storeA = new NoteStore(makeDevice(fsA).app, 'fleur-pdf');
	const storeB = new NoteStore(makeDevice(fsB).app, 'fleur-pdf');
	const pdf = 'books/test-book.pdf';

	// A 端本地创建便签并落盘
	const dataA = { notes: [mkNote('n1', { text: '来自 A' })], exportPath: '', tombstones: {} };
	await storeA.save(pdf, dataA);
	const pushed = await syncA.pushSyncFile(pdf, dataA);
	assert.equal(pushed.notes.length, 1);
	// 同步副本在非隐藏目录，文件名规则一致
	const syncPath = `${NOTE_SYNC_DIR}/${noteSyncFileName(pdf)}`;
	assert.equal(syncA.filePathFor(pdf), syncPath);
	assert.ok(fsA.files.has(syncPath), 'A 应写出同步副本');
	assert.equal(syncA.isSyncFile(syncPath), true);
	assert.equal(await syncA.pdfPathOfSyncFile(syncPath), pdf);
	// 把同步副本搬到 B 的 vault（模拟 Remotely Save / iCloud）
	fsB.files.set(syncPath, fsA.files.get(syncPath));

	// B 首次打开：本地空、副本有 → pullMerge 收编并写回本地 sidecar
	const mergedB = await syncB.pullMerge(pdf, storeB);
	assert.deepEqual(mergedB.notes.map((n) => n.text), ['来自 A']);
	const loadedB = await storeB.load(pdf);
	assert.deepEqual(loadedB.notes.map((n) => n.text), ['来自 A']);

	// B 删除该便签：墓碑与删除同一次 push 写入副本
	const delDataB = { notes: [], exportPath: '', tombstones: { n1: 9999999999999 } };
	await storeB.save(pdf, delDataB);
	await syncB.pushSyncFile(pdf, delDataB);
	fsA.files.set(syncPath, fsB.files.get(syncPath));

	// A 原先本地仍有 n1；拉取后跟随删除，且墓碑写入本地
	const mergedA = await syncA.pullMerge(pdf, storeA);
	assert.deepEqual(mergedA.notes, []);
	assert.equal(mergedA.tombstones.n1, 9999999999999);
	const loadedA = await storeA.load(pdf);
	assert.deepEqual(loadedA.notes, []);
	assert.equal(loadedA.tombstones.n1, 9999999999999);

	// 旧副本再回来（模拟另一台慢设备带回旧数据）→ 墓碑仍压住，不复活
	const stale = { version: 1, file: pdf, updatedAt: '', notes: [mkNote('n1')], tombstones: {} };
	fsA.files.set(syncPath, JSON.stringify(stale));
	const againA = await syncA.pullMerge(pdf, storeA);
	assert.deepEqual(againA.notes, []);
});

await testAsync('归属校验：副本 file 与目标 PDF 不符 → 忽略，不认领', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => true);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	const syncPath = `${NOTE_SYNC_DIR}/${noteSyncFileName('a.pdf')}`;
	fs.files.set(
		syncPath,
		JSON.stringify({ version: 1, file: 'other.pdf', updatedAt: '', notes: [mkNote('x1')], tombstones: {} }),
	);
	const merged = await sync.pullMerge('a.pdf', store);
	assert.deepEqual(merged.notes, []);
});

await testAsync('开关关闭：pullMerge / pushSyncFile 原样返回，不写同步副本', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => false);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	const data = { notes: [mkNote('n1')], exportPath: '', tombstones: {} };
	await store.save('a.pdf', data);
	const merged = await sync.pullMerge('a.pdf', store);
	assert.deepEqual(merged.notes.map((n) => n.id), ['n1']);
	const pushed = await sync.pushSyncFile('a.pdf', data);
	assert.deepEqual(pushed.notes.map((n) => n.id), ['n1']);
	assert.equal(fs.files.has(`${NOTE_SYNC_DIR}/${noteSyncFileName('a.pdf')}`), false);
});

await testAsync('副本脏数据：notes 含坏条目 / tombstones 含非法值 → 读入净化不抛', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => true);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	const syncPath = `${NOTE_SYNC_DIR}/${noteSyncFileName('a.pdf')}`;
	fs.files.set(
		syncPath,
		JSON.stringify({
			version: 1,
			file: 'a.pdf',
			updatedAt: '',
			notes: [null, { id: '' }, { id: 'ok', page: 1, x: 1, y: 2, w: 999, h: 999, text: 'x', createdAt: 5, updatedAt: 6 }],
			tombstones: JSON.parse('{"__proto__":1,"bad":"oops","dead":7000}'),
		}),
	);
	const merged = await sync.pullMerge('a.pdf', store);
	assert.deepEqual(merged.notes.map((n) => n.id), ['ok']);
	assert.equal(merged.notes[0].updatedAt, 6);
	assert.equal(merged.tombstones.dead, 7000);
	assert.equal(Object.prototype.hasOwnProperty.call(merged.tombstones, 'bad'), false);
});

await testAsync('回填：本地已有便签 + 副本缺失（刚开启同步）→ pullMerge 立即写出同步副本', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => true);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	const pdf = 'books/existing.pdf';
	// 模拟升级/开启开关之前就已存在的本地便签
	await store.save(pdf, {
		notes: [mkNote('old1', { text: '旧便签一' }), mkNote('old2', { text: '旧便签二' })],
		exportPath: '',
		tombstones: {},
	});
	const merged = await sync.pullMerge(pdf, store);
	assert.equal(merged.notes.length, 2);
	const syncPath = `${NOTE_SYNC_DIR}/${noteSyncFileName(pdf)}`;
	assert.ok(fs.files.has(syncPath), '既有便签应立即写入 vault 副本');
	const written = JSON.parse(fs.files.get(syncPath));
	assert.equal(written.file, pdf);
	assert.deepEqual(written.notes.map((n) => n.id).sort(), ['old1', 'old2']);
});

await testAsync('修复陈旧副本：副本存在但缺本地新增便签 → 即使 changed=false 也写回副本', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => true);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	const pdf = 'books/stale.pdf';
	const syncPath = `${NOTE_SYNC_DIR}/${noteSyncFileName(pdf)}`;
	// 远端副本只有 n1（陈旧）；本端已多出 n2
	fs.files.set(
		syncPath,
		JSON.stringify({ version: 1, file: pdf, updatedAt: '', notes: [mkNote('n1')], tombstones: {} }),
	);
	await store.save(pdf, {
		notes: [mkNote('n1'), mkNote('n2', { updatedAt: 2000 })],
		exportPath: '',
		tombstones: {},
	});
	const merged = await sync.pullMerge(pdf, store);
	assert.deepEqual(merged.notes.map((n) => n.id).sort(), ['n1', 'n2']);
	const written = JSON.parse(fs.files.get(syncPath));
	assert.deepEqual(written.notes.map((n) => n.id).sort(), ['n1', 'n2'], '副本应被修复为包含 n1+n2');
});

await testAsync('本地无便签且副本缺失 → pullMerge 不创建空同步副本', async () => {
	const fs = makeFs();
	const sync = new NoteSync(makeDevice(fs).app, () => true);
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	await sync.pullMerge('books/empty.pdf', store);
	assert.equal(fs.files.has(`${NOTE_SYNC_DIR}/${noteSyncFileName('books/empty.pdf')}`), false);
});

await testAsync('listLocalPdfPaths：列出所有有内容的 sidecar，跳过空壳与坏文件', async () => {
	const fs = makeFs();
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	await store.save('books/a.pdf', { notes: [mkNote('a1')], exportPath: '', tombstones: {} });
	await store.save('books/b.pdf', { notes: [], exportPath: 'FleurPDF/export.md', tombstones: {} });
	await store.save('books/tomb-only.pdf', { notes: [], exportPath: '', tombstones: { dead: 5000 } });
	// 空壳与坏文件
	const dataDir = '.obsidian/plugins/fleur-pdf/data';
	fs.files.set(`${dataDir}/notes-empty.json`, JSON.stringify({ version: 1, file: 'books/empty.pdf', notes: [], exportPath: '', tombstones: {} }));
	fs.files.set(`${dataDir}/notes-bad.json`, '{not json');
	fs.files.set(`${dataDir}/notes-noversion.json`, JSON.stringify({ file: 'books/old.pdf', notes: [mkNote('x')] }));
	fs.files.set(`${dataDir}/ann-ignored.json`, JSON.stringify({ version: 1, file: 'books/ann.pdf', notes: [mkNote('x')] }));
	// 旧有损键文件若还在（迁移失败等），也应按其 file 归入回填
	fs.files.set(`${dataDir}/notes-legacy.json`, JSON.stringify({ version: 1, file: 'books/legacy.pdf', notes: [mkNote('l1')] }));
	const paths = (await store.listLocalPdfPaths()).sort();
	assert.deepEqual(paths, ['books/a.pdf', 'books/b.pdf', 'books/legacy.pdf', 'books/tomb-only.pdf']);
});

test('sanitizeNotes：超限字段夹紧 / 畸形 id 与越界页码丢弃', () => {
	const notes = sanitizeNotes([
		{ id: 'big', page: 2.9, x: -5, y: 999999, w: 999999, h: 1, text: 'x'.repeat(200_005), createdAt: -3, updatedAt: 5 },
		{ id: '__proto__', page: 1, x: 0, y: 0, w: 220, h: 160, text: 'bad' },
		{ id: 'constructor', page: 1, x: 0, y: 0, w: 220, h: 160, text: 'bad' },
		{ id: 'p', page: 100_001, x: 0, y: 0, w: 220, h: 160, text: 'bad page' },
		{ id: 'c\u0001', page: 1, x: 0, y: 0, w: 220, h: 160, text: 'ctrl id' },
		{ id: 'x'.repeat(201), page: 1, x: 0, y: 0, w: 220, h: 160, text: 'long id' },
	]);
	assert.deepEqual(notes.map((n) => n.id), ['big']);
	const n = notes[0];
	assert.equal(n.page, 2);
	assert.equal(n.x, 0);
	assert.equal(n.y, 20_000);
	assert.equal(n.w, 20_000);
	assert.equal(n.h, 80);
	assert.equal(n.text.length, 200_000);
	assert.equal(n.createdAt, 0);
	assert.equal(n.updatedAt, 5);
});

test('sanitizeExportPath：仅接受 vault 内相对 .md，穿越 / 反斜杠 / 超长 / 非 md 回退为空', () => {
	assert.equal(sanitizeExportPath('FleurPDF/便签 a.md'), 'FleurPDF/便签 a.md');
	assert.equal(sanitizeExportPath('export.MD'), 'export.MD');
	const bads = ['', '/abs/a.md', 'a/../b.md', '../a.md', 'a//b.md', 'a\\b.md', 'a.txt', 'a.md\u0000', 'x'.repeat(401) + '.md', 123, null];
	for (const bad of bads) {
		assert.equal(sanitizeExportPath(bad), '', JSON.stringify(bad));
	}
});

test('exportPath：远端危险路径（穿越 / 非 md）合并时丢弃', () => {
	const local = { notes: [], exportPath: '', tombstones: {} };
	for (const bad of ['../secret.md', '/etc/passwd.md', 'notes/a.txt', 'a//b.md']) {
		const remote = { version: 1, file: 'a.pdf', updatedAt: '', notes: [], exportPath: bad, tombstones: {} };
		assert.equal(mergeNotesData(local, remote).data.exportPath, '', bad);
	}
	const good = { version: 1, file: 'a.pdf', updatedAt: '', notes: [], exportPath: 'FleurPDF/a.md', tombstones: {} };
	assert.equal(mergeNotesData(local, good).data.exportPath, 'FleurPDF/a.md');
});

await testAsync('sidecar 读写：非法 exportPath 不落盘，读回为空', async () => {
	const fs = makeFs();
	const store = new NoteStore(makeDevice(fs).app, 'fleur-pdf');
	await store.save('books/x.pdf', { notes: [mkNote('n1')], exportPath: '../evil.md', tombstones: {} });
	const back = await store.load('books/x.pdf');
	assert.equal(back.exportPath, '');
	assert.deepEqual(back.notes.map((n) => n.id), ['n1']);
});

console.log(`\n${passed} 个断言组通过${process.exitCode ? '（存在失败）' : ''}`);
if (process.exitCode) process.exit(1);
