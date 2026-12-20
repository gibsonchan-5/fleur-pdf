// 便签的跨设备同步（noteCrossDeviceSync 开关，默认关）。
//
// 与文本批注同步（annotation-sync.ts）、手写笔迹同步（mobile/ink-sync.ts）同构：
// vault 内**非隐藏**文件作交换介质，read-merge-write 全量合并，删除走持久化墓碑
// 防复活。为什么需要这个模块 —— 便签 sidecar 一直在 .obsidian/plugins/fleur-pdf/data/
// （配置目录），Remotely Save 默认不同步配置目录 ⇒ 桌面端贴的便签永远到不了平板。
//
// 同步副本：`FleurPDF/data/notes/<PDF 文件名>.<路径哈希>.json`（非隐藏，随
// Remotely Save / iCloud 等同步），每本 PDF 一份；文件名哈希与本地 sidecar 同源
// （note-store 的 notesKey），同名不同路径不会撞文件。
//
// 合并语义（按便签 id）：
//   · 同 id 编辑冲突 → updatedAt 后写者胜；一方缺 updatedAt（旧数据）→ 有 updatedAt 的编辑方胜；
//     双方都缺 → 本端胜；
//   · 仅对端有 → 收编，除非墓碑时刻 ≥ 该条时刻（删后不复活）；
//   · 本端仍有的条目被对端删除（墓碑更新）→ 跟随删除；
//   · 墓碑并集保留（不 GC，量极小：每条是 id → 毫秒时间戳）；
//   · exportPath（上次导出的 md 路径）本端非空优先，否则采用对端。
//
// 本机运行时真相仍是 NoteStore sidecar（.obsidian/.../data/notes-*.json），本类只维护
// vault 内同步副本；开关关闭时全部方法原样返回（零行为差异）。

import type { App } from 'obsidian';
import { sanitizeTombstoneMap } from '../sanitize';
import { notesKey, sanitizeNotes, type NotesData, type PDFNote } from './note-store';

/** vault 内同步副本目录（非隐藏，随 Remotely Save / iCloud 等跨设备）。 */
export const NOTE_SYNC_DIR = 'FleurPDF/data/notes';

/** 同步文件结构（每本 PDF 一份）。 */
export interface NoteSyncFile {
	version: 1;
	/** 对应的 PDF 在 vault 内的相对路径（归属校验 / 事件回查 / 排障用）。 */
	file: string;
	updatedAt: string;
	notes: PDFNote[];
	/** 上次导出的 md 路径（跨设备沿用，二次导出仍覆盖同一篇）。 */
	exportPath?: string;
	/** 删除墓碑：便签 id → 删除时刻 ms。 */
	tombstones: Record<string, number>;
}

/** 该 PDF 的同步副本文件名：可读基名 + 与本地 sidecar 同源的路径哈希。 */
export function noteSyncFileName(pdfPath: string): string {
	const base = pdfPath.split('/').pop() ?? 'unknown';
	const safe = base.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
	const hash = notesKey(pdfPath).replace(/^notes-/, '');
	return `${safe}.${hash}.json`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 条目的「内容时刻」：编辑时刻优先，回退创建时刻。 */
function stampOf(n: { updatedAt?: number; createdAt?: number }): number {
	return validTs(n.updatedAt) ? n.updatedAt : (validTs(n.createdAt) ? n.createdAt : 0);
}

/** 判断时间戳字段是否有效（历史数据可能是 undefined / NaN）。 */
function validTs(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v);
}

/** 键排序的稳定 JSON 序列化：内容级比较（引用/字段顺序不同不算变化，防同步风暴）。 */
function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
	if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
	const o = value as Record<string, unknown>;
	return (
		'{' +
		Object.keys(o)
			.filter((k) => o[k] !== undefined)
			.sort()
			.map((k) => JSON.stringify(k) + ':' + canonicalJson(o[k]))
			.join(',') +
		'}'
	);
}

/** 本机便签数据的规范指纹（便签按 id 排序后比较，避免数组顺序差异误判为变化）。 */
export function notesContentKey(data: NotesData): string {
	const notes = [...(data.notes ?? [])].sort((a, b) => a.id.localeCompare(b.id));
	const tomb = sanitizeTombstoneMap(data.tombstones);
	return canonicalJson([notes, data.exportPath ?? '', tomb]);
}

/**
 * 纯合并函数：本端数据 ↔ 同步副本内容 → 合并后的本端数据。
 * 不做任何 IO；changed 表示本端数据是否被改变（调用方据此决定是否写回本地）。
 */
export function mergeNotesData(
	local: NotesData,
	remote: NoteSyncFile | null,
): { data: NotesData; changed: boolean } {
	// ── 墓碑并集（同 id 保留更晚时刻）──
	const tomb: Record<string, number> = {};
	const remoteTomb = sanitizeTombstoneMap(remote?.tombstones);
	for (const [id, ts] of Object.entries(remoteTomb)) tomb[id] = ts;
	const localTomb = sanitizeTombstoneMap(local.tombstones);
	for (const [id, ts] of Object.entries(localTomb)) {
		if (!tomb[id] || ts > tomb[id]) tomb[id] = ts;
	}

	// ── 便签合并：远端打底、本端覆盖；同 id 编辑冲突按 updatedAt 后写者胜 ──
	const byId = new Map<string, PDFNote>();
	for (const n of Array.isArray(remote?.notes) ? remote.notes : []) {
		if (n && typeof n.id === 'string') byId.set(n.id, n);
	}
	for (const n of Array.isArray(local.notes) ? local.notes : []) {
		if (!n || typeof n.id !== 'string') continue;
		const cur = byId.get(n.id);
		if (!cur) {
			byId.set(n.id, n);
			continue;
		}
		const lt = validTs(n.updatedAt) ? n.updatedAt : -1;
		const rt = validTs(cur.updatedAt) ? cur.updatedAt : -1;
		// 对端带编辑时刻、本端是旧数据（无时刻）→ 对端是编辑方，保留对端
		if (lt < 0 && rt >= 0) continue;
		// 双方都有编辑时刻 → 后写者胜；其余（双方都缺）→ 本端胜
		if (lt >= 0 && rt >= 0 && rt > lt) continue;
		byId.set(n.id, n);
	}

	// 应用墓碑：墓碑时刻 ≥ 条目时刻 → 已删（时刻缺省视为 0，必被删）
	const notes: PDFNote[] = [];
	for (const n of byId.values()) {
		const t = tomb[n.id];
		if (t !== undefined && t >= stampOf(n)) continue;
		notes.push(n);
	}
	notes.sort((a, b) => a.page - b.page || a.createdAt - b.createdAt || a.id.localeCompare(b.id));

	const localExport = typeof local.exportPath === 'string' ? local.exportPath : '';
	const remoteExport = typeof remote?.exportPath === 'string' ? remote.exportPath : '';
	const exportPath = localExport || remoteExport;

	const data: NotesData = { notes, exportPath, tombstones: tomb };
	// 内容级比较：远端与本端本就来自不同 JSON.parse，引用必不相同；
	// 内容相同就不算变化，避免每轮 read-merge-write 自己制造同步风暴
	const changed =
		canonicalJson([notes, exportPath, tomb]) !==
		canonicalJson([local.notes ?? [], localExport, localTomb]);

	return { data, changed };
}

/**
 * 便签跨设备同步服务。本机运行时真相仍是 NoteStore（.obsidian/.../data/notes-*.json），
 * 本类只维护 vault 内同步副本；开关关闭时全部方法原样返回（零行为差异）。
 */
export class NoteSync {
	constructor(
		private app: App,
		private isEnabled: () => boolean,
	) {}

	filePathFor(pdfPath: string): string {
		return `${NOTE_SYNC_DIR}/${noteSyncFileName(pdfPath)}`;
	}

	/** 该路径是否是本模块的同步副本文件（vault 事件过滤用）。 */
	isSyncFile(path: string): boolean {
		return path.startsWith(`${NOTE_SYNC_DIR}/`) && path.endsWith('.json');
	}

	/** 从同步副本文件读出对应 PDF 的 vault 路径（事件回查用）；读不出 → null。 */
	async pdfPathOfSyncFile(syncFilePath: string): Promise<string | null> {
		const remote = await this.readSyncFile(syncFilePath);
		return remote?.file || null;
	}

	private async readSyncFile(path: string, expectedPdfPath?: string): Promise<NoteSyncFile | null> {
		try {
			const adapter = this.app.vault.adapter;
			if (!(await adapter.exists(path))) return null;
			const raw = await adapter.read(path);
			if (!raw) return null;
			const v = JSON.parse(raw) as Partial<NoteSyncFile> | null;
			if (!v || typeof v !== 'object' || v.version !== 1) return null;
			const file = typeof v.file === 'string' ? v.file : '';
			// 归属校验：副本必须声明属于目标 PDF，绝不把另一本书的便签认领过来
			if (expectedPdfPath !== undefined && file !== expectedPdfPath) {
				console.warn('[FleurPDF note-sync] 同步副本归属不符，已忽略');
				return null;
			}
			// 同步副本是 vault 内普通 JSON（可能被同步账号 / 手工编辑篡改）：
			// 读入即按字段白名单净化，后续渲染/导出不再信任原始内容。
			return {
				version: 1,
				file,
				updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : '',
				notes: sanitizeNotes(v.notes),
				exportPath: typeof v.exportPath === 'string' ? v.exportPath : '',
				tombstones: sanitizeTombstoneMap(v.tombstones),
			};
		} catch {
			console.warn('[FleurPDF note-sync] 同步副本读取失败，将按空处理');
			return null;
		}
	}

	private syncPayload(pdfPath: string, data: NotesData): NoteSyncFile {
		return {
			version: 1,
			file: pdfPath,
			updatedAt: new Date().toISOString(),
			notes: data.notes,
			exportPath: data.exportPath ?? '',
			tombstones: sanitizeTombstoneMap(data.tombstones),
		};
	}

	private async writeSyncFile(path: string, data: NoteSyncFile): Promise<void> {
		try {
			const dir = path.slice(0, path.lastIndexOf('/'));
			const adapter = this.app.vault.adapter;
			if (!(await adapter.exists(dir))) await adapter.mkdir(dir);
			await adapter.write(path, JSON.stringify(data));
		} catch {
			console.warn('[FleurPDF note-sync] 同步副本写入失败（不影响本地便签）');
		}
	}

	/**
	 * 拉取合并：同步副本 → 本端 store 数据。
	 * changed 时把合并结果写回本地 sidecar；合并结果与副本不一致（副本缺失 / 陈旧 /
	 * 本端有新便签）时写回同步副本完成引导或修复。
	 * 返回调用方应采用的（可能已合并的）数据。
	 */
	async pullMerge(
		pdfPath: string,
		store: { load: (p: string) => Promise<NotesData>; save: (p: string, d: NotesData) => Promise<void> },
		local?: NotesData,
	): Promise<NotesData> {
		if (!this.isEnabled()) return local ?? (await store.load(pdfPath));
		const cur = local ?? (await store.load(pdfPath));
		const path = this.filePathFor(pdfPath);
		const remote = await this.readSyncFile(path, pdfPath);
		const { data, changed } = mergeNotesData(cur, remote);
		const hasContent =
			data.notes.length > 0 || !!data.exportPath || Object.keys(data.tombstones ?? {}).length > 0;
		// 副本侧是否需要更新：缺失时仅在确有内容可写时创建；存在时与合并结果做内容比对。
		// 注意不能只看 changed —— changed 比较的是「合并结果 vs 本端」，当本端已有新便签
		// 而副本陈旧（缺这些便签）时合并结果与本端相同（changed=false），但副本仍必须修复。
		const syncNeedsWrite = remote
			? notesContentKey({
					notes: remote.notes,
					exportPath: remote.exportPath ?? '',
					tombstones: remote.tombstones,
				}) !== notesContentKey(data)
			: hasContent;
		if (changed) await store.save(pdfPath, data);
		if (syncNeedsWrite) await this.writeSyncFile(path, this.syncPayload(pdfPath, data));
		return data;
	}

	/**
	 * 推写并回读合并：本端数据 → 同步副本（每次便签落盘后调用）。read-merge-write，
	 * 对端新增 / 删除在本轮一并收编，返回合并结果供调用方采纳（changed 时本地也更新）。
	 */
	async pushSyncFile(pdfPath: string, local: NotesData): Promise<NotesData> {
		if (!this.isEnabled()) return local;
		const path = this.filePathFor(pdfPath);
		const remote = await this.readSyncFile(path, pdfPath);
		const { data } = mergeNotesData(local, remote);
		await this.writeSyncFile(path, this.syncPayload(pdfPath, data));
		return data;
	}
}
