// 不可信文本批注数据的输入净化与导出转义（纯函数，不依赖 obsidian）。
//
// 文本批注可能来自：本地 sidecar、跨设备同步副本（vault 内普通 JSON，可被同步
// 账号 / 第三方工具或手工编辑篡改）、导出的 Markdown。与手写 sanitizeStrokes、
// 便签 sanitizeNotes 对齐：读入时做字段白名单与类型校验，渲染/导出时不再信任
// 原始字段（颜色只接受严格 hex，避免任意 CSS 值进入 style；字符串再做转义）。

import type { Annotation, AIResult, PDFAnnotationData } from './types';

const MAX_ID_LEN = 200;
const MAX_TEXT_LEN = 200_000;

/** 严格校验十六进制颜色（#RGB / #RGBA / #RRGGBB / #RRGGBBAA）。 */
export function isHexColor(v: unknown): v is string {
	return typeof v === 'string' && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v);
}

/** 合法 hex 原样返回，否则回退到 fallback（避免任意 CSS 值进入 style）。 */
export function safeHexColor(v: unknown, fallback: string): string {
	return isHexColor(v) ? v : fallback;
}

/** HTML 实体转义（导出批注笔记 / 必须拼 HTML 字符串的场景）。 */
export function escapeHtml(s: string): string {
	return String(s)
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function cleanId(v: unknown): string | null {
	if (typeof v !== 'string') return null;
	if (!v || v.length > MAX_ID_LEN) return null;
	if (v === '__proto__' || v === 'constructor' || v === 'prototype') return null;
	if (/[\u0000-\u001f\u007f]/.test(v)) return null;
	return v;
}

function cleanText(v: unknown): string {
	return typeof v === 'string' ? v.slice(0, MAX_TEXT_LEN) : '';
}

function finiteNum(v: unknown): number | null {
	return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function sanitizeAnnotation(raw: unknown): Annotation | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const id = cleanId(r.id);
	if (!id) return null;
	const type = r.type === 'highlight' || r.type === 'underline' || r.type === 'comment' ? r.type : null;
	if (!type) return null;
	const page = finiteNum(r.page);
	if (page === null || page < 1) return null;
	const out: Annotation = {
		id,
		type,
		page: Math.floor(page),
		text: cleanText(r.text),
		createdAt: finiteNum(r.createdAt) ?? 0,
	};
	const endPage = finiteNum(r.endPage);
	if (endPage !== null && endPage >= out.page) out.endPage = Math.floor(endPage);
	if (typeof r.comment === 'string' && r.comment.length) out.comment = r.comment.slice(0, MAX_TEXT_LEN);
	if (isHexColor(r.color)) out.color = r.color;
	if (r.underlineStyle === 'solid' || r.underlineStyle === 'wavy') out.underlineStyle = r.underlineStyle;
	const updatedAt = finiteNum(r.updatedAt);
	if (updatedAt !== null) out.updatedAt = updatedAt;
	if (r.pos && typeof r.pos === 'object' && !Array.isArray(r.pos)) {
		const p = r.pos as Record<string, unknown>;
		const top = finiteNum(p.top);
		const left = finiteNum(p.left);
		if (top !== null && left !== null) out.pos = { top, left };
	}
	return out;
}

export function sanitizeAIResult(raw: unknown): AIResult | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	const id = cleanId(r.id);
	if (!id) return null;
	return {
		id,
		text: cleanText(r.text),
		question: cleanText(r.question),
		answer: cleanText(r.answer),
		createdAt: finiteNum(r.createdAt) ?? 0,
	};
}

/** 墓碑表净化：保留合法「id → 删除时刻」，屏蔽原型链键。 */
export function sanitizeTombstoneMap(raw: unknown): Record<string, number> {
	const out: Record<string, number> = {};
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
		const id = cleanId(k);
		if (!id) continue;
		const ts = finiteNum(v);
		if (ts !== null && ts > 0) out[id] = ts;
	}
	return out;
}

/** 批注数据集（本地 sidecar 读入 / addAnnotation 落盘前统一净化）。 */
export function sanitizeAnnotationData(raw: unknown, expectedFileId?: string): PDFAnnotationData | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;
	if (expectedFileId !== undefined && r.fileId !== expectedFileId) return null;
	if (typeof r.fileId !== 'string' || !r.fileId) return null;
	if (!Array.isArray(r.annotations)) return null;
	const annotations: Annotation[] = [];
	for (const a of r.annotations) {
		const clean = sanitizeAnnotation(a);
		if (clean) annotations.push(clean);
	}
	const out: PDFAnnotationData = { fileId: r.fileId, annotations };
	if (Array.isArray(r.aiResults)) {
		const aiResults: AIResult[] = [];
		for (const item of r.aiResults) {
			const clean = sanitizeAIResult(item);
			if (clean) aiResults.push(clean);
		}
		out.aiResults = aiResults;
	}
	if (r.tombstones && typeof r.tombstones === 'object' && !Array.isArray(r.tombstones)) {
		out.tombstones = sanitizeTombstoneMap(r.tombstones);
	}
	return out;
}
