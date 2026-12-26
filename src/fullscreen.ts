// 阅读全屏（沉浸模式）：移动端隐藏宿主 chrome 并把当前 PDF 窗格固定铺满视口；
// 桌面端隐藏 ribbon / 状态栏 / 根标签栏并收起左右侧栏（退出时按快照恢复）。
//
// 交互与 FleurEPUB 的全屏按钮对齐：
//   · 一个按钮（PDF 工具栏右侧），图标 maximize / minimize 随状态切换；
//   · 纯会话状态，不写 data.json、不落盘；
//   · 切换活动 leaf（不再是当前 PDF）或插件卸载时自动退出并恢复宿主 chrome。
// 移动端优先：真机移动端走 fixed 沉浸层；桌面端走 focus body 类。
import { Notice, Platform, setIcon } from 'obsidian';
import type FleurPDFPlugin from './main';

export const FOCUS_BODY_CLASS = 'fleur-pdf-focus';
export const IMMERSIVE_BODY_CLASS = 'fleur-pdf-immersive';
export const FULLSCREEN_LEAF_CLASS = 'fleur-pdf-fs-leaf';

export interface FocusSnapshot {
	/** 进入前左栏是否已收起 */
	left: boolean;
	/** 进入前右栏是否已收起 */
	right: boolean;
}

export interface FocusTransition {
	active: boolean;
	/** null 表示退出；非 null 表示进入后的快照 */
	snapshot: FocusSnapshot | null;
	collapseLeft: boolean;
	collapseRight: boolean;
	expandLeft: boolean;
	expandRight: boolean;
}

/**
 * 桌面全屏状态迁移：进入时记录左右侧栏真实开合，收起尚未收起的；
 * 退出时只展开进入前原本展开的一侧，保留用户原先收起的那一侧。
 */
export function toggleFocusState(
	current: FocusSnapshot | null,
	leftCollapsed: boolean,
	rightCollapsed: boolean,
): FocusTransition {
	if (current === null) {
		return {
			active: true,
			snapshot: { left: leftCollapsed, right: rightCollapsed },
			collapseLeft: !leftCollapsed,
			collapseRight: !rightCollapsed,
			expandLeft: false,
			expandRight: false,
		};
	}
	return {
		active: false,
		snapshot: null,
		collapseLeft: false,
		collapseRight: false,
		expandLeft: !current.left,
		expandRight: !current.right,
	};
}

interface ActiveFullscreen {
	doc: Document;
	leaf: WorkspaceLeafLike;
	host: HTMLElement;
	mobile: boolean;
	snapshot: FocusSnapshot | null;
}

interface WorkspaceLeafLike {
	containerEl?: HTMLElement;
	view?: { getViewType?: () => string; contentEl?: HTMLElement };
}

export class ReaderFullscreen {
	private btn: HTMLElement | null = null;
	private active: ActiveFullscreen | null = null;
	private placementTimer: number | null = null;
	private resizeHandler: (() => void) | null = null;

	constructor(private plugin: FleurPDFPlugin) {}

	mount(): void {
		if (this.btn) return;
		const btn = document.body.createDiv({ cls: 'fleur-pdf-fs-btn is-hidden' });
		btn.setAttribute('role', 'button');
		btn.setAttribute('tabindex', '0');
		btn.setAttribute('aria-pressed', 'false');
		btn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.toggle();
		});
		btn.addEventListener('keydown', (e) => {
			if (e.key !== 'Enter' && e.key !== ' ') return;
			e.preventDefault();
			e.stopPropagation();
			this.toggle();
		});
		this.btn = btn;
		this.renderButton();

		const ws = this.plugin.app.workspace;
		this.plugin.registerEvent(ws.on('active-leaf-change', () => this.onLeafChange()));
		this.plugin.registerEvent(ws.on('file-open', () => this.schedulePlacement()));
		this.plugin.registerEvent(ws.on('layout-change', () => this.onLayoutChange()));
		this.resizeHandler = () => this.syncPlacement();
		window.addEventListener('resize', this.resizeHandler);
		this.schedulePlacement();
	}

	unmount(): void {
		this.exit();
		this.clearPlacementTimer();
		if (this.resizeHandler) {
			window.removeEventListener('resize', this.resizeHandler);
			this.resizeHandler = null;
		}
		this.btn?.remove();
		this.btn = null;
	}

	isActive(): boolean {
		return this.active !== null;
	}

	/** 切换当前 PDF 的阅读全屏；无活动 PDF 时给出提示。 */
	toggle(): void {
		if (this.active) {
			this.exit();
			return;
		}
		const leaf = this.activePdfLeaf();
		if (!leaf) {
			new Notice('请先打开一个 PDF 再切换全屏');
			return;
		}
		this.enter(leaf);
	}

	/** 进入全屏（当前活动 PDF 叶子）；移动端 fixed 沉浸，桌面端 focus + 侧栏快照。 */
	private enter(leaf: WorkspaceLeafLike): void {
		if (this.active) this.exit();
		const host = leaf.containerEl;
		if (!host) return;
		const doc = host.ownerDocument;
		const mobile = Platform.isMobile;
		const ws = this.plugin.app.workspace;
		let snapshot: FocusSnapshot | null = null;

		this.active = { doc, leaf, host, mobile, snapshot: null };
		host.addClass(FULLSCREEN_LEAF_CLASS);
		if (mobile) {
			doc.body.addClass(IMMERSIVE_BODY_CLASS);
			doc.body.removeClass(FOCUS_BODY_CLASS);
		} else {
			const before = {
				left: ws.leftSplit?.collapsed === true,
				right: ws.rightSplit?.collapsed === true,
			};
			const tr = toggleFocusState(null, before.left, before.right);
			snapshot = tr.snapshot;
			this.active.snapshot = snapshot;
			doc.body.addClass(FOCUS_BODY_CLASS);
			doc.body.removeClass(IMMERSIVE_BODY_CLASS);
			try {
				if (tr.collapseLeft) ws.leftSplit.collapse();
				if (tr.collapseRight) ws.rightSplit.collapse();
			} catch {
				/* 侧栏 API 不可用不影响全屏本身 */
			}
		}

		this.renderButton();
		this.refreshPluginHosts();
		this.syncPlacement();
	}

	/** 退出全屏并恢复宿主 chrome（桌面端按进入前快照恢复侧栏）。幂等。 */
	exit(): void {
		const a = this.active;
		if (!a) return;
		this.active = null;
		a.host.removeClass(FULLSCREEN_LEAF_CLASS);
		a.doc.body.removeClass(FOCUS_BODY_CLASS);
		a.doc.body.removeClass(IMMERSIVE_BODY_CLASS);
		if (!a.mobile && a.snapshot) {
			const ws = this.plugin.app.workspace;
			try {
				const tr = toggleFocusState(
					a.snapshot,
					ws.leftSplit?.collapsed === true,
					ws.rightSplit?.collapsed === true,
				);
				if (tr.expandLeft) ws.leftSplit.expand();
				if (tr.expandRight) ws.rightSplit.expand();
			} catch {
				/* 同上：侧栏恢复失败不阻断撤类 */
			}
		}
		this.renderButton();
		this.refreshPluginHosts();
		this.schedulePlacement();
	}

	private refreshPluginHosts(): void {
		// 窗格尺寸变化后，胶囊百分比定位 / 便签工具宿主需要重新认领
		this.plugin.inkUI?.refreshVisibility?.();
		this.plugin.noteUI?.scheduleSyncPlacement?.();
	}

	private activePdfLeaf(): WorkspaceLeafLike | null {
		try {
			const leaf = this.plugin.app.workspace.activeLeaf as unknown as WorkspaceLeafLike | null;
			if (!leaf) return null;
			if (leaf.view?.getViewType?.() !== 'pdf') return null;
			return leaf.containerEl ? leaf : null;
		} catch {
			return null;
		}
	}

	private isPdfLeaf(leaf: WorkspaceLeafLike | null): boolean {
		try {
			return !!leaf && leaf.view?.getViewType?.() === 'pdf' && !!leaf.containerEl;
		} catch {
			return false;
		}
	}

	private onLeafChange(): void {
		if (this.active) {
			const now = this.plugin.app.workspace.activeLeaf as unknown as WorkspaceLeafLike | null;
			if (!now || now !== this.active.leaf || !this.isPdfLeaf(now)) this.exit();
		}
		this.syncPlacement();
	}

	private onLayoutChange(): void {
		if (this.active) {
			const now = this.plugin.app.workspace.activeLeaf as unknown as WorkspaceLeafLike | null;
			if (!now || now !== this.active.leaf || !this.isPdfLeaf(now) || !this.active.host.isConnected) {
				this.exit();
			}
		}
		this.schedulePlacement();
	}

	/* ------------------------------ 按钮宿主 ------------------------------ */

	private schedulePlacement(): void {
		if (!this.btn) return;
		this.clearPlacementTimer();
		this.placementTimer = window.setTimeout(() => {
			this.placementTimer = null;
			this.syncPlacement();
			// PDF 工具栏 / 视图异步渲染：尾补两次，避免首次没找到入口
			window.setTimeout(() => this.syncPlacement(), 400);
			window.setTimeout(() => this.syncPlacement(), 1200);
		}, 120);
	}

	private clearPlacementTimer(): void {
		if (this.placementTimer !== null) {
			window.clearTimeout(this.placementTimer);
			this.placementTimer = null;
		}
	}

	/**
	 * 反查当前活动 PDF 的按钮宿主：
	 *   ① PDF 工具栏右侧槽（桌面与移动端共用；全屏时工具栏保留，按钮天然可退出）
	 *   ② 找不到工具栏 → 退化为 PDF 窗格内右下角悬浮钮
	 */
	private findToolbarHost(leaf: WorkspaceLeafLike): HTMLElement | null {
		const content = leaf.view?.contentEl;
		if (!content) return null;
		const right = content.querySelector<HTMLElement>('.pdf-toolbar-right');
		if (right) return right;
		// 与 NoteUI 同款反查：含缩放按钮的那一行
		const btns = Array.from(content.querySelectorAll<HTMLElement>('button, .clickable-icon'));
		const zoom = btns.find((b) =>
			/zoom|缩小|放大/i.test(`${b.getAttribute('aria-label') ?? ''} ${b.title ?? ''}`),
		);
		const row = zoom?.parentElement;
		if (row && row !== content && row.querySelectorAll('button, .clickable-icon').length >= 2) return row;
		return content.querySelector<HTMLElement>('.pdf-toolbar, .toolbar.toolbarHorizontal, .view-actions');
	}

	private syncPlacement(): void {
		const btn = this.btn;
		if (!btn) return;
		const leaf = this.active?.leaf ?? this.activePdfLeaf();
		if (!leaf || !this.isPdfLeaf(leaf)) {
			btn.addClass('is-hidden');
			btn.removeClass('is-fab');
			return;
		}
		const toolbar = this.findToolbarHost(leaf);
		const host = toolbar ?? leaf.containerEl ?? null;
		if (!host) {
			btn.addClass('is-hidden');
			return;
		}
		const fab = host === leaf.containerEl;
		if (btn.parentElement !== host) host.appendChild(btn);
		btn.toggleClass('is-fab', fab);
		btn.removeClass('is-hidden');
	}

	/* ------------------------------ 按钮外观 ------------------------------ */

	private renderButton(): void {
		const btn = this.btn;
		if (!btn) return;
		const active = this.active !== null;
		btn.toggleClass('is-active', active);
		setIcon(btn, active ? 'minimize' : 'maximize');
		btn.setAttribute('aria-label', active ? '退出全屏' : '全屏');
		btn.setAttribute('aria-pressed', active ? 'true' : 'false');
	}
}
