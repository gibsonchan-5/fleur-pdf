// 手写批注的 UI 层：悬浮切换器 + 笔盒 + 落盘调度。
//
// ⚠️ **0.6.0 架构切换说明。** 输入接管 / 橡皮 / 套索 / 手势盾 / 触摸路由全部
// 移入覆盖层引擎（ink/overlay-engine.ts）—— 那一层的复杂度曾在这里堆了上千行，
// 且全部建立在「笔迹活在 pdf.js 编辑器表里」这个前提上，正是真机四个顽疾的根源。
// 现在本文件只做三件事：
//   ① 悬浮切换器与笔盒（视觉与交互，沿袭 0.5 的三态胶囊 + 显隐设置）；
//   ② 进入 / 退出手写模式时把覆盖层引擎挂上 / 摘下，并恢复历史笔迹；
//   ③ 落盘调度（空闲防抖 + 退出落盘 + 切文件兜底 + 切后台抢存）。
//
// 拿不到 UIManager 就「笔色/橡皮/撤销全废」的旧限制随编辑器架构一起消失 ——
// 现在不依赖 pdf.js 的任何编辑器接口。

import { Notice, setIcon } from 'obsidian';
import type FleurPDFPlugin from '../main';
import type { InkEngine, PenSpec } from './ink-engine';
import { InkOverlayEngine, type InkTool } from './ink/overlay-engine';
import { shouldEndInkSession } from './ink/session-guard';
import { v1EntryToStroke, INK_SHAPE_DEFAULT_FILL, type InkStroke, type InkStrokeShape } from './ink/strokes';
import { InkStore } from './ink-store';
import { openSnapResult } from './snap-result';

/**
 * 首版四笔。钢笔与荧光笔同走墨迹通道；荧光笔的半透明感来自 opacity 0.45
 * （0.3.0 从 0.4 上调：真机反馈颜色太淡）。
 */
export const DEFAULT_PENS: PenSpec[] = [
	{ kind: 'pen', color: '#1f1f1f', thickness: 3, opacity: 1 },
	{ kind: 'marker', color: '#f2c200', thickness: 14, opacity: 0.45 },
	{ kind: 'eraser', color: '', thickness: 16, opacity: 1 },
	{ kind: 'lasso', color: '', thickness: 12, opacity: 1 },
];

/** 钢笔可选色（沿用 fleur-pdf 已有的标注配色基调：深金 / 深蓝 / 深红）。 */
const PEN_COLORS = ['#1f1f1f', '#D4A017', '#2979C4', '#D32F2F', '#2E7D32'];
/** 荧光笔可选色（0.3.0 起整体加深一档，浅色正文上立得住）。 */
const MARKER_COLORS = ['#f2c200', '#5fc93f', '#2f9fe0', '#ee5f86', '#a06edb'];

/** 形状填充色板（首格荧光黄 = 默认；半透明由渲染端按荧光笔语义统一压）。 */
const SHAPE_FILL_COLORS = ['#ffe94a', '#7ee787', '#79c0ff', '#ffa657', '#ff9bce'];

/** 形状种类 → 图标 / 无障碍名。 */
const SHAPE_ICON: Record<InkStrokeShape, string> = {
	rect: 'square',
	ellipse: 'circle',
	line: 'slash',
};
const SHAPE_LABEL: Record<InkStrokeShape, string> = {
	rect: '矩形',
	ellipse: '圆形',
	line: '直线',
};

/**
 * 笔触大小滑块的取值范围 [min, max, step]（PDF 用户空间单位）。
 * 0.3.0 起由固定档位改为连续滑块；滑块步长对钢笔取 0.5，其余取 1。
 */
const SIZE_RANGE: Record<PenSpec['kind'], [number, number, number]> = {
	pen: [1, 12, 0.5],
	marker: [6, 40, 1],
	eraser: [6, 48, 1],
	lasso: [1, 1, 1],
};

/**
 * 停笔后多久静默落盘一次。
 * 落盘对象是插件自己的 JSON（不触碰 PDF），写盘很轻 —— 1.5s 内用户几乎不可能
 * 完成「落笔 → 关闭文件」。
 */
const AUTO_SAVE_IDLE_MS = 1500;

/** 擦除模式的展示名（pixel 沿袭旧设置值，行为等同笔画擦除）。 */
const ERASE_MODE_LABEL: Record<EraseMode, string> = {
	pixel: '笔画擦除',
	stroke: '笔画擦除',
	select: '选区擦除',
};

/** 橡皮弹层里实际展示的模式（pixel 已并入笔画擦除，不再单独展示）。 */
const ERASE_MODES: EraseMode[] = ['stroke', 'select'];

/** 笔的种类 → 图标 / 无障碍名（lucide 图标名，Obsidian setIcon 消费）。 */
const PEN_ICON: Record<PenSpec['kind'], string> = {
	pen: 'pen-tool',
	marker: 'highlighter',
	eraser: 'eraser',
	lasso: 'lasso-select',
};
const PEN_LABEL: Record<PenSpec['kind'], string> = {
	pen: '钢笔',
	marker: '荧光笔',
	eraser: '橡皮',
	lasso: '套索',
};

type EraseMode = 'pixel' | 'stroke' | 'select';

export class InkUI {
	private toggleBtn: HTMLElement | null = null;
	/** 双态切换器的两段：编辑 / 手写。 */
	private editSeg: HTMLElement | null = null;
	private inkSeg: HTMLElement | null = null;
	/** 第三段：批注列表（打开文本批注侧边栏）。 */
	private sideSeg: HTMLElement | null = null;
	private penBar: HTMLElement | null = null;

	/** 是否处于手写模式。 */
	private active = false;
	/**
	 * 当前手写会话绑定的 PDF 视图 / pdf.js viewer / 路径（切换离开与判活用）。
	 * 视图被卸载重建（如移动端打开 epub 再切回 PDF）后旧会话必须结束，否则
	 * 覆盖层挂在已销毁的 viewer 上、body 的触控接管类残留 → 新 PDF 滚不动。
	 */
	private inkView: any = null;
	private inkViewer: any = null;
	private inkFilePath = '';
	/** 自动离场（切换文件 / 视图）进行中：防工作区事件重复触发并发退出。 */
	private leavingInk = false;
	/** 折叠态圆钮（胶囊内常驻 DOM，显隐由 .is-collapsed 的 CSS 控制）。 */
	private collapsedSeg: HTMLElement | null = null;
	/** 当前选中的笔序号（对应 DEFAULT_PENS）。 */
	private penIndex = 0;
	/** 每支笔的当前参数（颜色/粗细按笔独立记忆，持久化到插件设置）。 */
	private readonly pens: PenSpec[];
	/** 当前擦除模式（仅橡皮笔生效，持久化）。 */
	private eraserMode: EraseMode;
	/** 覆盖层自绘引擎 —— 笔迹的唯一处理者（输入 / 渲染 / 擦除 / 套索 / 撤销）。 */
	private readonly overlay: InkOverlayEngine;
	/** 覆盖层 onChange / onSnap 的退订句柄（enterInk 每次进入都重挂，先退旧监听防累积重复触发）。 */
	private offOverlayChange: (() => void) | null = null;
	private offOverlaySnap: (() => void) | null = null;
	/** 笔迹的 sidecar 存储 —— 真相源（见 ink-store.ts 的架构说明）。 */
	private readonly inkStore: InkStore;
	/** 上次落盘的内容指纹（JSON 字符串），用于判断「是否真有新内容要存」。 */
	private lastSavedJson = '';
	/** 内存快照归属（视图销毁后 salvageSnapshot 用）。 */
	private lastFile: import('obsidian').TFile | null = null;
	private lastStrokes: InkStroke[] | null = null;
	/**
	 * 已接管过的固有注释 id 全集（只增不减），随每次落盘写回 sidecar。
	 * ⚠️ 每次 save 都必须带上：落盘是整份覆盖，漏传等于清空认领名单，
	 * 用户擦掉的笔迹会在下次进入时从 PDF 原件里复活。
	 */
	private claimedIds = new Set<string>();

	/** 局部截图模式（相机按钮）：开启后引擎工具切到 snap，完成后自动退出。 */
	private snapMode = false;
	/**
	 * 形状模式（形状按钮）：临时工具不占 pens 槽位，与相机同款。
	 * 形状 / 填充 / 颜色 / 粗细是形状工具自己的会话记忆（不进设置、重启即忘，
	 * 与直尺开合同一策略）。
	 */
	private shapeMode = false;
	private shapeKind: InkStrokeShape = 'rect';
	private shapeFill: string | null = INK_SHAPE_DEFAULT_FILL;
	private shapeColor = '#1f1f1f';
	private shapeWidth = 1;
	/**
	 * 直尺开合（会话内存：不进设置、退出 Obsidian 即忘，与 Apple Notes 一致）。
	 * 位置与角度的记忆在引擎（ruler 状态跨 attach/detach 存活），这里只记开合。
	 */
	private rulerOn = false;
	/**
	 * 本端删除墓碑（笔迹 id → 删除时刻 ms），随每次落盘写回 sidecar。
	 * 跨设备同步开启时用于「删过就别复活」；撤销恢复 / 重加同 id 笔迹时撤销墓碑。
	 */
	private deleted: Record<string, number> = {};
	/** 空闲自动落盘的防抖计时器（见 autoSave）。 */
	private autoSaveTimer: number | null = null;
	/** 落盘互斥：避免自动落盘与显式保存叠加。 */
	private saving = false;
	/** 本会话是否已提示过保存失败（自动保存的失败多为视图切换途中的一次性错误，避免刷屏）。 */
	private saveErrorNotified = false;

	constructor(
		private plugin: FleurPDFPlugin,
		private engine: InkEngine,
	) {
		this.inkStore = new InkStore(plugin.app);
		this.overlay = new InkOverlayEngine(plugin.app);
		this.pens = InkUI.loadPens(plugin);
		this.eraserMode = plugin.settings.inkEraserMode ?? 'stroke';
	}

	/**
	 * 供真机诊断（InkDebugRecorder.setProbe）：掉帧那一刻「覆盖层里有多少东西要画」。
	 * 判定卡顿属于「输入没来」还是「画不过来」全靠这份瞬时状态：surface 张数与位图
	 * 像素总量决定栅格化/合成代价，笔画数决定一次重绘的路径长度，savePending 说明
	 * 当时是否正压在落盘/合并上。纯读取，不产生任何副作用。
	 */
	get debugInfo(): Record<string, unknown> {
		if (!this.active) return { active: false };
		try {
			return { active: true, pen: this.penIndex, snapMode: this.snapMode, savePending: this.autoSaveTimer !== null, ...this.overlay.debugInfo };
		} catch {
			return { active: true, probeError: true };
		}
	}

	/* ============================ 设置持久化 ============================ */

	/** 从插件设置恢复笔参数。结构变化时回落默认值，保证旧数据不会让笔盒坏掉。 */
	private static loadPens(plugin: FleurPDFPlugin): PenSpec[] {
		const saved = plugin.settings.inkPens;
		if (
			Array.isArray(saved) &&
			saved.length === DEFAULT_PENS.length &&
			saved.every((p, i) => p && p.kind === DEFAULT_PENS[i].kind)
		) {
			return saved.map((p, i) => ({
				kind: p.kind,
				color: String(p.color ?? ''),
				thickness: Number(p.thickness) || DEFAULT_PENS[i].thickness,
				opacity: Number.isFinite(Number(p.opacity)) ? Number(p.opacity) : 1,
			}));
		}
		return DEFAULT_PENS.map((p) => ({ ...p }));
	}

	/** 把笔参数与橡皮配置写回插件设置（每次改动后调用，静默失败不影响使用）。 */
	private persist(): void {
		this.plugin.settings.inkPens = this.pens.map((p) => ({ ...p }));
		this.plugin.settings.inkEraserMode = this.eraserMode;
		void this.plugin.saveSettings().catch(() => {
			/* 写盘失败仅影响下次会话的记忆，不打断当前使用 */
		});
	}

	/* ============================ 挂载 / 卸载 ============================ */

	/** 挂载指引每次插件会话只提示一次（InkUI 可能因开关切换被多次 mount/unmount）。 */
	private static mountHintShown = false;

	mount(): void {
		if (this.toggleBtn) return;

		// 显式三态切换器（常驻胶囊，右下角）：编辑 / 手写 / 批注列表。
		const sw = document.body.createDiv('fleur-pdf-ink-toggle');

		const editBtn = sw.createDiv('fleur-pdf-ink-switch-btn');
		setIcon(editBtn, 'type');
		editBtn.setAttribute('aria-label', '编辑模式');
		editBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			if (this.active) void this.exitInk();
		});

		const inkBtn = sw.createDiv('fleur-pdf-ink-switch-btn');
		setIcon(inkBtn, 'pen-tool');
		inkBtn.setAttribute('aria-label', '手写批注');
		inkBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			// 再点一次即退出：即便用户在设置里关掉了「编辑」段，也仍有路走出写模式。
			if (this.active) void this.exitInk();
			else void this.enterInk();
		});

		const sideBtn = sw.createDiv('fleur-pdf-ink-switch-btn');
		setIcon(sideBtn, 'list');
		sideBtn.setAttribute('aria-label', '批注列表');
		sideBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			void this.plugin.activateSidebar();
		});

		this.editSeg = editBtn;
		this.inkSeg = inkBtn;
		this.sideSeg = sideBtn;
		this.toggleBtn = sw;

		// ── 拖把手（胶囊移动的唯一入口，语义与笔盒对齐：只认把手，按钮区不参与拖动）──
		const grip = createDiv('fleur-pdf-ink-grip');
		setIcon(grip, 'grip-vertical');
		grip.setAttribute('aria-label', '拖动悬浮按钮');
		sw.insertBefore(grip, sw.firstChild);
		this.attachSwitcherMove(sw, grip);

		// ── 折叠钮（末端）：整盒收成一枚圆钮，替代 1.7.11 前不直观的长按收起 ──
		const collapseBtn = sw.createDiv('fleur-pdf-ink-switch-btn fleur-pdf-ink-collapse');
		setIcon(collapseBtn, 'chevrons-right');
		collapseBtn.setAttribute('aria-label', '折叠悬浮按钮');
		collapseBtn.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.setSwitcherCollapsed(true);
		});

		// ── 折叠圆钮：常驻 DOM，仅 .is-collapsed 态可见；点按展开、按住拖动 ──
		const collapsedBtn = sw.createDiv('fleur-pdf-ink-collapsed-btn');
		collapsedBtn.setAttribute('aria-label', '展开悬浮按钮');
		this.collapsedSeg = collapsedBtn;
		this.attachSwitcherMove(sw, collapsedBtn, () => this.setSwitcherCollapsed(false));

		this.syncSwitcher();
		this.syncSwitcherVisibility();

		// 位置恢复（上次拖到哪就回到哪）+ 钉进当前焦点的 PDF 窗格
		this.applySwitcherPos();
		sw.toggleClass('is-collapsed', this.plugin.settings.inkSwitcherCollapsed === true);
		this.syncHosts();

		document.body.addEventListener('click', this.onBodyClick, true);

		// ── 离开当前 PDF 前的兜底落盘（见 autoSave）──
		this.plugin.registerEvent(
			this.plugin.app.workspace.on('file-open', (file) => {
				void this.flushBeforeLeave(file?.path ?? null);
			}),
		);
		this.plugin.registerEvent(
			this.plugin.app.workspace.on('layout-change', () => {
				const path = this.plugin.app.workspace.getActiveFile()?.path ?? null;
				void this.flushBeforeLeave(path);
				this.syncInkSession(null);
			}),
		);

		// ── 切后台 / 页面卸载前的兜底落盘 ──
		// 「写完直接杀掉 App」在移动端是高频操作，visibilitychange → hidden 是
		// 最后一班可靠的车；pagehide 再兜一层（部分 WebView 只派发它）。
		this.onHiddenFlush = () => {
			if (this.active) void this.autoSave(true);
		};
		document.addEventListener('visibilitychange', this.onHiddenFlush);
		window.addEventListener('pagehide', this.onHiddenFlush);

		// ── 按当前视图同步悬浮胶囊的显隐 ──
		this.plugin.registerEvent(
			this.plugin.app.workspace.on('active-leaf-change', () => {
				this.syncSwitcherVisibility();
				this.syncInkSession(null);
			}),
		);
		this.plugin.registerEvent(
			this.plugin.app.workspace.on('file-open', (file) => {
				this.syncSwitcherVisibility();
				this.syncInkSession(file?.path ?? null);
			}),
		);
		// 分屏比例拖动 / 转屏 / 窗格销毁重建 → 重新认领宿主并夹回位置
		this.plugin.registerEvent(
			this.plugin.app.workspace.on('layout-change', () => this.syncHosts()),
		);
		this.plugin.registerDomEvent(window, 'resize', () => this.syncHosts());
	}

	unmount(): void {
		document.body.removeEventListener('click', this.onBodyClick, true);
		document.removeEventListener('visibilitychange', this.onHiddenFlush);
		window.removeEventListener('pagehide', this.onHiddenFlush);
		// 卸载前尽力落盘（异步发起，不阻塞卸载流程）
		if (this.active) void this.exitInk();
		else this.overlay.detach();
		this.cancelAutoSave();
		this.toggleBtn?.remove();
		this.toggleBtn = null;
		this.collapsedSeg = null;
		this.editSeg = null;
		this.inkSeg = null;
		this.sideSeg = null;
	}

	/** 点空白处收起「颜色/粗细」展开面板（笔盒本身不收起）。 */
	private readonly onBodyClick = (e: MouseEvent): void => {
		const t = e.target as HTMLElement | null;
		if (!t) return;
		if (t.closest('.fleur-pdf-ink-bar')) return;
		this.penBar?.findAll('.fleur-pdf-ink-pop').forEach((el) => el.removeClass('is-open'));
	};

	/** 切后台 / 页面卸载前的兜底落盘（见 mount 里的 visibilitychange 注册）。 */
	private onHiddenFlush: () => void = () => undefined;

	/* ============================ 模式切换 ============================ */

	/**
	 * 把设置里的书写相关参数推给覆盖层引擎（抬笔归并 + 笔迹层渲染倍率）。
	 * 进入手写模式时推一次，设置页每次改动再推一次（改完立刻生效，不用退出重进）。
	 * 数值合法性由引擎侧 normalizeTuning / RENDER_SCALE_DPR 统一兜底，这里只管原样传。
	 */
	applyInkTuning(): void {
		const s = this.plugin.settings;
		this.overlay.setGraceTuning({
			enabled: s.inkGraceMerge !== false,
			windowMs: s.inkGhostWindowMs,
			nearPx: s.inkGhostNearPx,
		});
		this.overlay.setRenderScale(s.inkRenderScale);
	}

	/** 设置面板改「直尺朝向」时即时转发给覆盖层引擎。 */
	setRulerSide(side: 'above' | 'below'): void {
		this.overlay.setRulerSide(side);
	}

	async enterInk(): Promise<void> {
		// 手写模式下选不出文本，文本批注面板留着只会挡住落笔区域
		this.plugin.patcher?.closeFloatingMenu();

		// 每次进入都重新解析：视图可能刚被重建（切换文件、重新打开）
		const handle = await this.engine.resolve();
		if (!handle) {
			const why = this.engine.resolveError ?? 'unknown';
			new Notice(`手写模式不可用（${why}），详情见控制台`);
			console.warn('[FleurPDF Ink] resolve() 失败:', why, this.engine.resolveDebug);
			return;
		}
		// 解析期间用户可能已经切走（或 PDF 视图被重建）：此时挂到旧视图上会留下
		// 失效会话，放弃本次进入，避免污染新页面的滚动
		if (this.isViewStale(handle.view)) return;

		// 记录本次会话绑定的 PDF 视图 / viewer / 路径（离场判定用）
		this.inkView = handle.view;
		this.inkViewer = handle.viewer;
		this.inkFilePath = handle.filePath;

		// 覆盖层引擎挂上 —— 输入 / 渲染 / 橡皮 / 套索全归它管。
		// 不再需要 pdf.js 的编辑模式与 UIManager：这两层正是旧架构一切顽疾的来源。
		// 第二个参数把输入接管范围限定在该 PDF 的视图容器内（容器外放行原生手势）。
		this.overlay.attach(handle.viewer, (handle.view as { containerEl?: HTMLElement } | null)?.containerEl ?? null);
		this.applyInkTuning();
		this.shapeMode = false; // 临时模式不跨进出手写会话，进来永远是普通笔
		this.overlay.setTool(this.currentTool());
		// 尺子朝向取自设置（'below' 默认＝尺在笔画下方、贴上缘变直）
		this.overlay.setRulerSide(this.plugin.settings.rulerSide ?? 'below');
		// 会话内开过直尺 → 恢复（位姿沿用引擎里记的上次状态）
		if (this.rulerOn) this.overlay.setRulerVisible(true);
		// 先退掉上一次进入可能残留的监听：覆盖层的 changeListeners 不随 detach 清空，
		// 重复挂会在每次提交时多次 captureSnapshot / autoSave。
		this.offOverlayChange?.();
		this.offOverlaySnap?.();
		this.offOverlayChange = this.overlay.onChange(() => {
			// 每次数据变化（一笔提交 / 擦除 / 移动 / 撤销）都排一次空闲落盘
			this.scheduleAutoSave();
		});
		this.offOverlaySnap = this.overlay.onSnap((page, rect) => void this.handleSnap(page, rect));

		this.active = true;
		document.body.addClass('fleur-pdf-ink-active');
		this.syncSwitcher();
		this.buildPenBar();

		// 恢复历史笔迹（含 0.5.x 数据迁移与 0.4.x 固有注释接管），不等它完成也可以写
		void this.loadInkFromStore();
	}

	/**
	 * 恢复历史笔迹 —— 覆盖层架构的读端。
	 *
	 * 三段职责，顺序不能换：
	 *   ① 读 sidecar：v2 直接用；v1（0.5.x 的编辑器快照）现场迁移成自有模型；
	 *   ② 增量接管：把 PDF 里既有的固有 /Ink 注释（0.4.x 写回的老数据）转成
	 *      自有数据。走 page.getAnnotations() 纯数据接口 —— 与注释层渲染时机
	 *      完全无关，这是 0.4.x 六轮修复反复栽跟头的地方，如今彻底绕开。
	 *   ③ 隐藏原件：被接管过的注释仍在 PDF 里（我们不写回、不删它），不藏
	 *      就会与覆盖层叠成双影。页面重建后由引擎的 reconcile 自动补涂。
	 */
	private async loadInkFromStore(): Promise<void> {
		const file = this.engine.getFile();
		if (!file) return;
		// 换文件后基线必须作废：否则新文件的第一笔会拿旧文件的指纹比对，被误判成「没变化」
		this.lastSavedJson = '';
		this.lastFile = file;
		this.lastStrokes = null;

		let strokes: InkStroke[] = [];
		let claimed = new Set<string>();
		let deleted: Record<string, number> = {};

		try {
			const loaded = await this.inkStore.load(file);
			if (loaded?.kind === 'v2') {
				strokes = loaded.strokes;
				for (const id of loaded.claimedIds) claimed.add(id);
				deleted = loaded.deleted;
			} else if (loaded?.kind === 'v1') {
				// v1 迁移：按「页 + 页内序号」的归一化坐标 × 页框 = PDF 用户空间
				for (const id of loaded.legacy.claimedIds ?? []) claimed.add(id);
				for (const e of loaded.legacy.entries) {
					if (e.sourceId) claimed.add(e.sourceId);
				}
				const boxCache = new Map<number, number[] | null>();
				let migrated = 0;
				for (const entry of loaded.legacy.entries) {
					const page = entry.page + 1;
					if (!boxCache.has(page)) boxCache.set(page, await this.engine.getPageViewBox(page));
					const s = v1EntryToStroke(entry, boxCache.get(page) ?? null);
					if (s) {
						strokes.push(s);
						migrated++;
					}
				}
				console.debug(`[FleurPDF Ink] 已迁移 0.5.x 笔迹 ${migrated}/${loaded.legacy.entries.length} 条`);
			}
		} catch (err) {
			console.warn('[FleurPDF Ink] 读取手写数据失败（不影响新书写）');
		}

		// ── 增量接管 0.4.x 固有注释（每次进入都补扫，claimedIds 防复活）──
		try {
			const res = await this.engine.readInherentInk(claimed);
			if (res.strokes.length) {
				strokes = strokes.concat(res.strokes);
				for (const id of res.ids) claimed.add(id);
				console.debug(`[FleurPDF Ink] 已接管 PDF 固有手写笔迹 ${res.strokes.length} 条`);
			}
		} catch (err) {
			console.warn('[FleurPDF Ink] 接管固有笔迹失败（下一轮重试）:', err);
		}

		// ── 跨设备同步（inkCrossDeviceSync 开启时）：进入手写模式即 pull-merge ──
		// 移动端写的笔迹经 vault 内 FleurPDF/data/ink/ 非隐藏副本到达本端；
		// 对端的删除经墓碑生效（比笔迹时刻晚才删）。合并结果即本会话起点。
		if (this.plugin.settings.inkCrossDeviceSync && this.plugin.inkSync) {
			try {
				const merged = await this.plugin.inkSync.merge(file, {
					strokes,
					claimedIds: claimed,
					deleted,
				});
				strokes = merged.strokes;
				claimed = new Set(merged.claimedIds);
				deleted = merged.deleted;
			} catch (err) {
				console.warn('[FleurPDF Ink] 跨设备同步合并失败（不影响本地笔迹）');
			}
		}

		this.claimedIds = claimed;
		this.deleted = deleted;
		this.overlay.hideInherentInk(claimed);
		this.overlay.loadStrokes(strokes);
		this.lastSavedJson = JSON.stringify(strokes);
		this.lastStrokes = strokes;
	}

	async exitInk(opts?: { silent?: boolean }): Promise<void> {
		// 退出即落盘：点「完成」的用户语义是「我写完了」。
		// 自动离场（切文件 / 视图销毁）传 silent，静默落盘不弹提示。
		this.cancelAutoSave();
		this.overlay.flushActiveStroke();
		await this.autoSave(opts?.silent === true);

		this.offOverlayChange?.();
		this.offOverlayChange = null;
		this.offOverlaySnap?.();
		this.offOverlaySnap = null;
		// flushActiveStroke 的 emitChange 可能又排了一个空闲落盘定时器：摘监听前清掉，
		// 否则 detach 清空 pages 后定时器触发会把空笔迹写回 sidecar
		this.cancelAutoSave();
		this.overlay.detach();

		this.active = false;
		this.inkView = null;
		this.inkViewer = null;
		this.inkFilePath = '';
		document.body.removeClass('fleur-pdf-ink-active');
		this.syncSwitcher();
		this.penBar?.remove();
		this.penBar = null;
		// 退出时把当前笔参数落盘（下次进入原样恢复）
		this.persist();
	}

	/** 笔盒上的保存钮：显式落盘（不退出手写模式，可以接着写）。 */
	private async save(): Promise<void> {
		this.cancelAutoSave();
		await this.autoSave(false);
	}

	/** 供设置页调用：开启跨设备同步后立即合并一次（未在手写模式时静默跳过，下次进入自然同步）。 */
	async syncNow(): Promise<void> {
		if (!this.plugin.settings.inkCrossDeviceSync) return;
		if (this.active && this.engine.isReady) await this.autoSave(true);
	}

	/* ============================ 自动落盘 ============================ */

	/**
	 * 把手写批注落盘（插件自己的 JSON，不触碰 PDF ⇒ 视图永不因落盘而重载）。
	 *
	 * 四层保障：
	 *   ① 每次数据变化后空闲 AUTO_SAVE_IDLE_MS 静默落盘；
	 *   ② 退出手写模式（点 ✓）时立刻落盘；
	 *   ③ 切换文件 / 工作区布局变化时兜底落盘（flushBeforeLeave）；
	 *   ④ 视图被销毁后用内存快照抢存（salvageSnapshot）。
	 *
	 * @param flushActive 是否先把进行中的手势提交掉。退出 / 显式保存 / 切后台 / 切文件
	 *   走默认 true；**空闲定时自动保存必须传 false** —— 1.5s 定时器可能在长笔画写到
	 *   一半时触发，getStrokes() 会把活动笔画截断提交，此后 pointermove 全被丢弃，
	 *   表现就是「写着写着断触」。
	 */
	private async autoSave(silent: boolean, flushActive = true): Promise<boolean> {
		if (this.saving) {
			if (!silent) new Notice('正在保存手写批注，请稍候');
			return false;
		}
		this.saving = true;
		try {
			if (!this.engine.isReady) {
				const salvaged = await this.salvageSnapshot();
				this.resetInkStateIfDead();
				return salvaged;
			}

			const file = this.engine.getFile();
			if (!file) {
				if (!silent) new Notice('找不到对应的 PDF 文件，无法保存手写批注');
				return false;
			}
			this.lastFile = file;

			// flushActive=false 时只取已提交笔迹快照，绝不打断进行中的笔画；
			// 活动笔画会在提交后的下一次自动保存 / 退出 / 切后台时落盘。
			const strokes = flushActive
				? this.overlay.getStrokes()
				: this.overlay.getStrokesSnapshot();

			// ── 删除墓碑增量（相对上次快照的 id 集合 diff）──
			const curIds = new Set(strokes.map((s) => s.id));
			// 消失的 id → 立墓碑（同步开启时阻止对端复活；本地也留档）
			if (this.lastStrokes) {
				const now = Date.now();
				for (const s of this.lastStrokes) {
					if (!curIds.has(s.id) && !this.deleted[s.id]) this.deleted[s.id] = now;
				}
			}
			// 重新出现的 id（撤销恢复 / 重画同 id）→ 撤墓碑
			for (const id of curIds) delete this.deleted[id];

			// ── 跨设备同步：read-merge-write（对端新增收编进画布，对端删除生效）──
			let finalStrokes = strokes;
			if (this.plugin.settings.inkCrossDeviceSync && this.plugin.inkSync) {
				const merged = await this.plugin.inkSync.merge(file, {
					strokes,
					claimedIds: this.claimedIds,
					deleted: this.deleted,
				});
				this.deleted = merged.deleted;
				this.claimedIds = new Set(merged.claimedIds);
				if (merged.changed) {
					finalStrokes = merged.strokes;
					// 会话中途应用对端增量：不清撤销栈，只增删差异部分
					const localIds = new Set(strokes.map((s) => s.id));
					const mergedIds = new Set(finalStrokes.map((s) => s.id));
					this.overlay.addStrokes(finalStrokes.filter((s) => !localIds.has(s.id)));
					this.overlay.removeStrokes(new Set([...localIds].filter((id) => !mergedIds.has(id))));
				}
			}

			const json = JSON.stringify(finalStrokes);
			if (json === this.lastSavedJson) {
				this.lastStrokes = finalStrokes;
				// 无变化 → 静默返回。此路径在每次切换模式 / 点侧边栏（exitInk）都会
				// 走到，弹提示纯属打扰；真正落盘时下方已有「已保存（N 条）」反馈。
				return false;
			}

			await this.inkStore.save(file, finalStrokes, Array.from(this.claimedIds), this.deleted);
			this.lastSavedJson = json;
			this.lastStrokes = finalStrokes;
			if (!silent) new Notice(`已保存手写批注（${finalStrokes.length} 条）`);
			return true;
		} catch (err) {
			if (!silent || !this.saveErrorNotified) {
				this.saveErrorNotified = true;
				new Notice(`手写批注保存失败：${err instanceof Error ? err.message : String(err)}`);
			}
			return false;
		} finally {
			this.saving = false;
		}
	}

	/**
	 * PDF 视图已被销毁时的状态复位。
	 *
	 * 关闭文件不会走 exitInk（用户没点「完成」），active 会一直留在 true。
	 * 覆盖层架构下视图销毁的后果极轻：笔迹数据在我们手上（lastStrokes），
	 * 重新进入手写时 loadInkFromStore() 原样恢复，不存在「笔迹丢了」。
	 */
	private resetInkStateIfDead(): void {
		if (!this.active) return;
		this.cancelAutoSave();
		this.offOverlayChange?.();
		this.offOverlayChange = null;
		this.offOverlaySnap?.();
		this.offOverlaySnap = null;
		this.overlay.detach();
		this.lastSavedJson = '';
		this.active = false;
		this.inkView = null;
		this.inkViewer = null;
		this.inkFilePath = '';
		document.body.removeClass('fleur-pdf-ink-active');
		this.syncSwitcher();
		this.penBar?.remove();
		this.penBar = null;
	}

	/** 安排一次空闲落盘（每次改动后调用，重复调用只保留最后一次）。 */
	private scheduleAutoSave(): void {
		// 先同步刷新内存快照，再排防抖。顺序不能反：快照的意义就是
		// 「视图还活着的时候把状态接住」，放到定时器里就晚了。
		this.captureSnapshot();
		if (this.autoSaveTimer !== null) window.clearTimeout(this.autoSaveTimer);
		this.autoSaveTimer = window.setTimeout(() => {
			this.autoSaveTimer = null;
			// 定时自动保存绝不提交进行中的手势（见 autoSave 的 flushActive 说明）
			void this.autoSave(true, false);
		}, AUTO_SAVE_IDLE_MS);
	}

	private cancelAutoSave(): void {
		if (this.autoSaveTimer !== null) {
			window.clearTimeout(this.autoSaveTimer);
			this.autoSaveTimer = null;
		}
	}

	/**
	 * 同步把「此刻引擎里有什么」抄进内存（不落盘）。
	 * 刻意不加节流：调用点是「一笔画完 / 一次擦除完成」，不是 pointermove。
	 */
	private captureSnapshot(): void {
		try {
			if (!this.active || !this.engine.isReady) return;
			const file = this.engine.getFile();
			if (!file) return;
			this.lastFile = file;
			// 只读快照：绝不提交进行中的手势（此函数可能在任意 emitChange 里被调到）
			const strokes = this.overlay.getStrokesSnapshot();

			// ── 墓碑增量必须在这里（数据变化的那一刻）diff，不能等 autoSave ──
			// captureSnapshot 会把 lastStrokes 刷新成本次状态；若 diff 留到防抖的
			// autoSave 里做，基准已被抢先更新，「消失的 id」永远 diff 不出来，
			// 墓碑立不起来 → 跨设备合并时被同步文件里的旧笔迹复活（实测踩坑）。
			const curIds = new Set(strokes.map((s) => s.id));
			if (this.lastStrokes) {
				const now = Date.now();
				for (const s of this.lastStrokes) {
					if (!curIds.has(s.id) && !this.deleted[s.id]) this.deleted[s.id] = now;
				}
			}
			// 重新出现的 id（撤销恢复 / 重画同 id）→ 撤墓碑
			for (const id of curIds) delete this.deleted[id];

			this.lastStrokes = strokes;
		} catch {
			/* 快照失败只是少一层保险，不打断书写 */
		}
	}

	/**
	 * 视图已销毁时的抢存：用最后一次内存快照（captureSnapshot）写进 sidecar。
	 * 空闲落盘覆盖「写完停手再关」，抢存覆盖「写完立刻关」。
	 */
	private async salvageSnapshot(): Promise<boolean> {
		const file = this.lastFile;
		const strokes = this.lastStrokes;
		if (!file || !strokes) return false;
		const json = JSON.stringify(strokes);
		if (json === this.lastSavedJson) return false;
		try {
			await this.inkStore.save(file, strokes, Array.from(this.claimedIds), this.deleted);
			this.lastSavedJson = json;
			console.debug(`[FleurPDF Ink] 视图已销毁，已用内存快照补存 ${strokes.length} 条笔迹`);
			return true;
		} catch (err) {
			console.warn('[FleurPDF Ink] 快照补存失败:', err);
			return false;
		}
	}

	/**
	 * 要离开当前 PDF 了（切文件 / 布局变化）→ 兜底落盘。
	 * 只在「手写模式开着」且「当前 PDF 确实换了」时才动手。
	 */
	private async flushBeforeLeave(nextPath: string | null): Promise<void> {
		if (!this.active) return;
		const cur = this.engine.pdfFilePath;
		if (!cur) return;
		if (nextPath && nextPath === cur) return;
		// 已判定要离开当前 PDF（切到其他文件 / 视图被销毁）：交给会话离场统一
		// 静默落盘并摘监听，不在这里和 exitInk 并发写盘
		if (this.sessionShouldEnd(nextPath)) {
			this.syncInkSession(nextPath);
			return;
		}
		this.cancelAutoSave();
		await this.autoSave(true);
	}

	/* ==================== 手写会话与 PDF 视图的生命周期 ==================== */

	/** 活动叶子是否侧边栏（左右 dock）：焦点落到侧边栏不算离开 PDF，会话保留。 */
	private isSidebarLeaf(leaf: any): boolean {
		try {
			const ws = this.plugin.app.workspace as unknown as { leftSplit?: unknown; rightSplit?: unknown };
			if (!leaf || typeof leaf.getRoot !== 'function') return false;
			const root = leaf.getRoot();
			return root != null && (root === ws.leftSplit || root === ws.rightSplit);
		} catch {
			return false;
		}
	}

	/** 该 PDF 视图是否已不是当前活动的主区视图（用于 enterInk 异步解析后的过期校验）。 */
	private isViewStale(view: any): boolean {
		const leaf: any = this.plugin.app.workspace.activeLeaf ?? null;
		if (!leaf || this.isSidebarLeaf(leaf)) return false;
		return leaf.view !== view;
	}

	/**
	 * 活动文件 / 活动叶子 / 布局变化后：手写会话已不在当前 PDF 视图上就自动离场。
	 *
	 * 自动离场 = 静默落盘 → 摘掉覆盖层 document 监听与 body 的触控接管类 → 回到
	 * 编辑态。这样切到的其他页面立即恢复原生滚动；从 epub 等视图切回 PDF 时也是
	 * 干净的新会话（再点手写会重新 resolve 当前 viewer），不会沿用已销毁的旧视图。
	 */
	private syncInkSession(nextPath: string | null): void {
		if (!this.active || this.leavingInk) return;
		if (!this.sessionShouldEnd(nextPath)) return;
		void this.leaveInkForNavigation();
	}

	/** 当前手写会话是否已随活动文件 / 视图变化而离开（纯判定，无副作用）。 */
	private sessionShouldEnd(nextPath: string | null): boolean {
		if (!this.active) return false;
		const leaf: any = this.plugin.app.workspace.activeLeaf ?? null;
		return shouldEndInkSession({
			nextFilePath: nextPath,
			inkFilePath: this.inkFilePath,
			activeLeafKnown: !!leaf,
			activeIsSidebar: this.isSidebarLeaf(leaf),
			activeView: leaf?.view,
			attachedView: this.inkView,
			attachedViewer: this.inkViewer,
		});
	}

	private async leaveInkForNavigation(): Promise<void> {
		if (this.leavingInk) return;
		this.leavingInk = true;
		try {
			await this.exitInk({ silent: true });
		} finally {
			this.leavingInk = false;
		}
	}

	/* ============================ 工具切换 ============================ */

	/** 把当前选中的笔翻译成引擎工具。 */
	private currentTool(): InkTool {
		const pen = this.pens[this.penIndex];
		if (pen.kind === 'eraser') {
			return { mode: 'eraser', radius: Math.max(2, pen.thickness) };
		}
		if (pen.kind === 'lasso') {
			return { mode: 'lasso' };
		}
		return {
			mode: 'pen',
			color: pen.color,
			width: pen.thickness,
			opacity: pen.opacity,
			kind: pen.kind === 'marker' ? 'marker' : 'pen',
		};
	}

	/** 当前笔（含擦除模式的选区映射）下发给引擎。 */
	private applyTool(): void {
		if (!this.active) return;
		// 截图 / 形状模式优先：临时工具不占 pens 槽位
		if (this.snapMode) {
			this.overlay.setTool({ mode: 'snap' });
		} else if (this.shapeMode) {
			this.overlay.setTool({
				mode: 'shape',
				shape: this.shapeKind,
				color: this.shapeColor,
				width: this.shapeWidth,
				fill: this.shapeFill,
			});
		} else {
			this.overlay.setTool(this.currentTool());
		}
	}

	/** 截图完成：渲染 + 打开结果面板，随后自动退出截图模式。 */
	private async handleSnap(page: number, rect: { x0: number; y0: number; x1: number; y1: number }): Promise<void> {
		// 先退出截图模式（回到之前的笔），再开面板 —— 面板打开时手已释放
		this.snapMode = false;
		this.applyTool();
		this.refreshPenBar();
		const viewer = this.overlay.getPdfViewer();
		if (!viewer) {
			new Notice('截图失败：无法访问 PDF 视图');
			return;
		}
		await openSnapResult(this.plugin, viewer, page, rect);
	}

	private async selectPen(i: number): Promise<void> {
		// 记录「点的就是当前已选中的那支」——橡皮要靠它判断是否展开设置弹层
		const wasSame = this.penIndex === i;
		this.snapMode = false; // 选笔即退出截图模式
		this.shapeMode = false; // 选笔即退出形状模式
		this.penIndex = i;
		this.applyTool();
		this.persist();
		this.refreshPenBar();
		// 再次点击橡皮图标 → 展开橡皮设置（擦除模式 + 大小）
		if (this.pens[i].kind === 'eraser' && wasSame) this.openEraserPop();
	}

	/** 展开橡皮设置弹层（擦除模式 + 大小）。 */
	private openEraserPop(): void {
		const pop = this.penBar?.querySelector<HTMLElement>('.fleur-pdf-ink-eraser-pop');
		if (!pop) return;
		const willOpen = !pop.hasClass('is-open');
		this.closePops(pop);
		pop.toggleClass('is-open', willOpen);
	}

	/** 展开形状弹层（形状三选 + 填充色板）。 */
	private openShapePop(): void {
		const pop = this.penBar?.querySelector<HTMLElement>('.fleur-pdf-ink-shape-pop');
		if (!pop) return;
		const willOpen = !pop.hasClass('is-open');
		this.closePops(pop);
		pop.toggleClass('is-open', willOpen);
	}

	/** 切形状（弹层内点选：就地更新高亮 + 显隐填充行 + 下发引擎，不重建笔盒）。 */
	private setShapeKind(kind: InkStrokeShape): void {
		this.shapeKind = kind;
		// 直线无填充，隐藏色板行；切回矩形/圆形时重建弹层（重新生成填充行）
		const pop = this.penBar?.querySelector<HTMLElement>('.fleur-pdf-ink-shape-pop');
		if (pop) {
			const fillRow = pop.querySelector('.fleur-pdf-ink-fill-row');
			const divider = pop.querySelector('.fleur-pdf-ink-shape-divider');
			if (fillRow) fillRow.toggleClass('is-hidden', kind === 'line');
			if (divider) divider.toggleClass('is-hidden', kind === 'line');
		}
		this.applyTool();
		this.penBar
			?.findAll('.fleur-pdf-ink-shape-pop .fleur-pdf-ink-shape-opt')
			.forEach((el) => el.toggleClass('is-active', el.getAttribute('data-shape') === kind));
	}

	/** 切填充色（含「无填充」= null）。 */
	private setShapeFill(fill: string | null): void {
		this.shapeFill = fill;
		this.applyTool();
		this.penBar
			?.findAll('.fleur-pdf-ink-shape-pop .fleur-pdf-ink-fill')
			.forEach((el) => {
				const val = el.getAttribute('data-fill');
				el.toggleClass('is-active', val === fill || (fill === null && val === ''));
			});
	}

	private setColor(color: string): void {
		if (this.shapeMode) {
			// 形状模式下调色盘改的是形状描边色，不动当前笔
			this.shapeColor = color;
		} else {
			this.pens[this.penIndex].color = color;
		}
		this.applyTool();
		this.persist();
		this.refreshPenBar();
	}

	/**
	 * 切换擦除模式（仅橡皮生效；随切换写回设置）。
	 * 「选区擦除」= 套索圈选 + 删除按钮（引擎的 lasso 工具）。
	 */
	private setEraseMode(mode: EraseMode): void {
		this.eraserMode = mode;
		this.applyTool();
		this.persist();
		this.penBar
			?.findAll('.fleur-pdf-ink-eraser-pop .fleur-pdf-ink-mode')
			.forEach((el) => {
				const label = el.textContent ?? '';
				el.toggleClass('is-active', label === ERASE_MODE_LABEL[mode]);
			});
	}

	/** 重绘笔盒（选中态、颜色方块、粗细圆点都要跟着变）。 */
	private refreshPenBar(): void {
		const wasActive = this.active;
		this.buildPenBar();
		if (!wasActive) this.penBar?.remove();
	}

	/* ============================ 笔盒 ============================ */

	private buildPenBar(): void {
		this.penBar?.remove();
		// 折叠态：整盒换成一枚笔尖圆钮。refreshPenBar（换笔/换色）会重建 ——
		// 圆钮的图标与色点每次都跟当前笔走，折叠态在重绘后不会丢。
		if (this.plugin.settings.inkBarCollapsed === true) {
			this.buildCollapsedBar();
			return;
		}
		const bar = createDiv('fleur-pdf-ink-bar');
		this.penBar = bar;

		// ── 拖把手（笔盒整体拖动的唯一入口：只认把手，按钮区不受影响）──
		const grip = bar.createDiv('fleur-pdf-ink-grip');
		setIcon(grip, 'grip-vertical');
		grip.setAttribute('aria-label', '拖动笔盒');
		this.attachBarDrag(bar, grip);

		// ── 笔 ──
		const penGroup = bar.createDiv('fleur-pdf-ink-group');
		this.pens.forEach((pen, i) => {
			const btn = penGroup.createDiv('fleur-pdf-ink-btn');
			setIcon(btn, PEN_ICON[pen.kind]);
			btn.setAttribute('aria-label', PEN_LABEL[pen.kind]);
			if (i === this.penIndex && !this.snapMode && !this.shapeMode) btn.addClass('is-active');
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				void this.selectPen(i);
			});
		});

		// ── 局部截图（相机）：临时工具，框选后自动回到当前笔 ──
		const snapBtn = penGroup.createDiv('fleur-pdf-ink-btn');
		setIcon(snapBtn, 'camera');
		snapBtn.setAttribute('aria-label', '局部截图（框选区域，可 OCR / 问 AI）');
		if (this.snapMode) snapBtn.addClass('is-active');
		snapBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.snapMode = !this.snapMode;
			this.applyTool();
			this.refreshPenBar();
		});

		// ── 形状（矩形/圆/直线）：临时工具，弹层选形状与填充色 ──
		const shapeBtn = penGroup.createDiv('fleur-pdf-ink-btn');
		setIcon(shapeBtn, 'shapes');
		shapeBtn.setAttribute('aria-label', '形状（矩形 / 圆形 / 直线；矩形圆可选填充色，默认荧光黄）');
		if (this.shapeMode) shapeBtn.addClass('is-active');
		shapeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			if (this.shapeMode) {
				// 已在形状模式：再点开弹层（与橡皮「再点开设置」同一交互）
				this.openShapePop();
			} else {
				this.snapMode = false;
				this.shapeMode = true;
				this.applyTool();
				this.refreshPenBar();
				this.openShapePop(); // 首次进入顺手展开，选完即画
			}
		});

		// ── 颜色 ──
		const colorBtn = bar.createDiv('fleur-pdf-ink-btn');
		setIcon(colorBtn, 'palette');
		colorBtn.setAttribute('aria-label', '颜色');
		const curKind = this.pens[this.penIndex].kind;
		// 形状模式下调色盘服务形状描边色；色点跟形状描边走
		const curColor = this.shapeMode
			? this.shapeColor
			: curKind === 'eraser' || curKind === 'lasso'
				? ''
				: this.pens[this.penIndex].color;
		colorBtn.createDiv('fleur-pdf-ink-swatch').setCssStyles({
			background: curColor === '' ? 'transparent' : curColor,
		});
		const colorPop = this.buildColorPop();
		bar.appendChild(colorPop);
		colorBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.closePops(colorPop);
			colorPop.toggleClass('is-open', !colorPop.hasClass('is-open'));
		});

		// ── 大小（钢笔 / 荧光笔 / 形状描边）或橡皮设置 ──
		const pen = this.pens[this.penIndex];
		if (pen.kind !== 'eraser' || this.shapeMode) {
			const sizeBtn = bar.createDiv('fleur-pdf-ink-btn');
			setIcon(sizeBtn, 'circle-dot');
			sizeBtn.setAttribute('aria-label', '粗细');
			const sizePop = this.buildSizePop();
			bar.appendChild(sizePop);
			sizeBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.closePops(sizePop);
				sizePop.toggleClass('is-open', !sizePop.hasClass('is-open'));
			});
		} else {
			// 橡皮设置弹层（擦除模式 + 大小）常驻笔盒，由「再次点击橡皮图标」展开
			bar.appendChild(this.buildEraserPop());
		}

		// 形状弹层常驻笔盒（形状模式中「再点形状图标」展开）
		bar.appendChild(this.buildShapePop());

		// ── 直尺：贴着尺子上缘书写自动变直（可拖动 / 旋转 / 调长短，Apple Notes 式）──
		const rulerBtn = bar.createDiv('fleur-pdf-ink-btn');
		setIcon(rulerBtn, 'ruler');
		rulerBtn.setAttribute('aria-label', '直尺（贴着尺上缘书写变直；拖尺身移动 / 圆钮旋转 / 两端调长短）');
		if (this.rulerOn) rulerBtn.addClass('is-active');
		rulerBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.rulerOn = !this.rulerOn;
			this.overlay.setRulerVisible(this.rulerOn);
			this.refreshPenBar();
		});

		// 直尺恢复水平：只在尺开着时出现（旋转歪了一键扳平）
		if (this.rulerOn) {
			const levelBtn = bar.createDiv('fleur-pdf-ink-btn');
			setIcon(levelBtn, 'rotate-ccw');
			levelBtn.setAttribute('aria-label', '直尺恢复水平');
			levelBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				this.overlay.setRulerHorizontal();
			});
		}

		bar.createDiv('fleur-pdf-ink-sep');

		// ── 撤销 / 重做 ──
		const undoBtn = bar.createDiv('fleur-pdf-ink-btn');
		setIcon(undoBtn, 'undo-2');
		undoBtn.setAttribute('aria-label', '撤销');
		undoBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			if (!this.overlay.undo()) new Notice('没有可撤销的操作');
		});

		const redoBtn = bar.createDiv('fleur-pdf-ink-btn');
		setIcon(redoBtn, 'redo-2');
		redoBtn.setAttribute('aria-label', '重做');
		redoBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			if (!this.overlay.redo()) new Notice('没有可重做的操作');
		});

		// ── 删除选中（仅套索激活时出现：删除的是选区里的笔迹）──
		if (pen.kind === 'lasso') {
			const delBtn = bar.createDiv('fleur-pdf-ink-btn');
			setIcon(delBtn, 'trash-2');
			delBtn.setAttribute('aria-label', '删除选中');
			delBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				if (!this.overlay.deleteSelection()) new Notice('先用套索圈选要删除的笔迹');
			});
		}

		bar.createDiv('fleur-pdf-ink-sep');

		// ── 保存 / 完成 ──
		const saveBtn = bar.createDiv('fleur-pdf-ink-btn is-primary');
		setIcon(saveBtn, 'save');
		saveBtn.setAttribute('aria-label', '保存批注');
		saveBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			void this.save();
		});

		const doneBtn = bar.createDiv('fleur-pdf-ink-btn');
		setIcon(doneBtn, 'check');
		doneBtn.setAttribute('aria-label', '退出手写模式');
		doneBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			void this.exitInk();
		});

		// ── 折叠：整盒收成一枚笔尖圆钮（状态跨会话记住，见 settings.inkBarCollapsed）──
		const collapseBtn = bar.createDiv('fleur-pdf-ink-btn fleur-pdf-ink-collapse');
		setIcon(collapseBtn, 'chevrons-right');
		collapseBtn.setAttribute('aria-label', '折叠笔盒');
		collapseBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			this.setBarCollapsed(true);
		});

		// 笔盒每次都被整体重建（选笔 / 换色等都会走 refreshPenBar）——
		// syncHosts 负责挂进当前焦点 PDF 窗格并把用户拖过的位置贴回去，
		// 否则一换笔就跳回底部居中。
		this.syncHosts();
	}

	/**
	 * 折叠形态：一枚 44px 圆钮（当前工具图标 + 右下角当前色点）。
	 * 点按展开、按住拖动（与整盒共用把手拖动逻辑与 inkBarPos 落盘）；
	 * 只收 UI 不改当前工具 —— 收起后笔照样能落墨，这正是腾地方的意义。
	 */
	private buildCollapsedBar(): void {
		const bar = createDiv('fleur-pdf-ink-bar is-collapsed');
		this.penBar = bar;
		const pen = this.pens[this.penIndex];
		const btn = bar.createDiv('fleur-pdf-ink-collapsed-btn');
		setIcon(btn, this.snapMode ? 'camera' : this.shapeMode ? 'shapes' : PEN_ICON[pen.kind]);
		btn.setAttribute('aria-label', '展开笔盒');
		if (pen.kind !== 'eraser' && pen.kind !== 'lasso') {
			btn.createDiv('fleur-pdf-ink-cdot').setCssStyles({ background: pen.color });
		}
		// 点按 = 展开走 attachBarDrag 的 onTap（6px 阈值内、pointerup 无位移才触发）。
		// 不用 click：拖动收尾的吞 click 监听注册在本元素监听之后，
		// 同一目标节点上按注册序派发，压不住「拖完松手误展开」。
		this.attachBarDrag(bar, btn, () => this.setBarCollapsed(false));
		this.syncHosts();
	}

	/** 折叠 / 展开笔盒：写设置（跨会话）+ 重建。 */
	private setBarCollapsed(v: boolean): void {
		if (this.plugin.settings.inkBarCollapsed === v) return;
		this.plugin.settings.inkBarCollapsed = v;
		void this.plugin.saveSettings().catch(() => undefined);
		this.refreshPenBar();
	}

	/* ==================== 笔盒：拖动与位置恢复 ==================== */

	/**
	 * 把笔盒放回用户上次拖到的位置（宿主窗格内比例 → 像素，钳在窗格内）。
	 * 没拖过（无 inkBarPos）→ 什么都不做，走 CSS 默认（窗格内底部居中）。
	 * 尚未挂上宿主（offsetParent 为空）时退回视口尺寸，挂上后 syncHosts 会再贴一次。
	 */
	private applyBarPos(): void {
		const bar = this.penBar;
		if (!bar) return;
		const pos = this.plugin.settings.inkBarPos;
		if (!pos) return;
		const p = bar.offsetParent as HTMLElement | null;
		const W = p ? p.getBoundingClientRect().width : window.innerWidth;
		const H = p ? p.getBoundingClientRect().height : window.innerHeight;
		const w = bar.offsetWidth;
		const h = bar.offsetHeight;
		if (!w || !h) return; // 尚未布局完成，等下一次重建再贴
		const left = Math.min(W - w - 8, Math.max(8, pos.x * W - w / 2));
		const top = Math.min(H - h - 8, Math.max(8, pos.y * H - h / 2));
		bar.setCssStyles({
			left: `${Math.round(left)}px`,
			top: `${Math.round(top)}px`,
			right: 'auto',
			bottom: 'auto',
			transform: 'none',
		});
	}

	/**
	 * 笔盒拖动：只认把手（grip），阈值 6px 以内当误触。
	 * 位移改 left/top（transform 归零），松手把中心点折成视口比例存进设置。
	 * onTap：调用方想让把手同时承担「点按」语义时用（折叠圆钮 = 点按展开）；
	 * 只在无位移的 pointerup 上触发一次，与拖动天然互斥。
	 */
	private attachBarDrag(bar: HTMLElement, grip: HTMLElement, onTap?: () => void): void {
		let dragging = false;
		let moved = false;
		let startX = 0;
		let startY = 0;
		let originLeft = 0;
		let originTop = 0;

		// 坐标参考系 = 宿主 PDF 窗格（position:absolute 的包含块），与切换器一致
		const hostRect = () => {
			const p = bar.offsetParent as HTMLElement | null;
			if (p) {
				const r = p.getBoundingClientRect();
				return { left: r.left, top: r.top, width: r.width || 1, height: r.height || 1 };
			}
			return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
		};

		grip.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'mouse' && e.button !== 0) return;
			dragging = true;
			moved = false;
			startX = e.clientX;
			startY = e.clientY;
			const hr = hostRect();
			const r = bar.getBoundingClientRect();
			originLeft = r.left - hr.left;
			originTop = r.top - hr.top;
			bar.setCssStyles({
				left: `${originLeft}px`,
				right: 'auto',
				bottom: 'auto',
				top: `${originTop}px`,
				transform: 'none',
			});
			try {
				grip.setPointerCapture(e.pointerId);
			} catch {
				/* 某些 WebView 对已释放指针抛错，忽略 */
			}
			e.preventDefault();
			e.stopPropagation();
		}, true);

		grip.addEventListener('pointermove', (e) => {
			if (!dragging) return;
			e.preventDefault();
			const dx = e.clientX - startX;
			const dy = e.clientY - startY;
			if (!moved) {
				if (Math.hypot(dx, dy) < 6) return;
				moved = true;
				bar.addClass('is-dragging');
			}
			bar.setCssStyles({ left: `${originLeft + dx}px`, top: `${originTop + dy}px` });
		});

		const finish = (e: PointerEvent) => {
			if (!dragging) return;
			dragging = false;
			try {
				grip.releasePointerCapture?.(e.pointerId);
			} catch {
				/* 忽略 */
			}
			if (!moved) {
				bar.removeClass('is-dragging');
				this.applyBarPos();
				onTap?.();
				return;
			}
			bar.removeClass('is-dragging');
			// 吞掉拖动收尾产生的 click，防止误触
			grip.addEventListener('click', (ev) => {
				ev.stopPropagation();
				ev.preventDefault();
			}, { capture: true, once: true });
			const hr = hostRect();
			const r = bar.getBoundingClientRect();
			this.plugin.settings.inkBarPos = {
				x: Math.min(1, Math.max(0, (r.left + r.width / 2 - hr.left) / hr.width)),
				y: Math.min(1, Math.max(0, (r.top + r.height / 2 - hr.top) / hr.height)),
			};
			void this.plugin.saveSettings().catch(() => undefined);
			this.applyBarPos();
		};
		grip.addEventListener('pointerup', finish);
		grip.addEventListener('pointercancel', finish);
	}

	private closePops(except: HTMLElement): void {
		this.penBar?.findAll('.fleur-pdf-ink-pop').forEach((el) => {
			if (el !== except) el.removeClass('is-open');
		});
	}

	private buildColorPop(): HTMLElement {
		const pop = createDiv('fleur-pdf-ink-pop fleur-pdf-ink-colors');
		const isMarker = this.pens[this.penIndex].kind === 'marker';
		const colors = isMarker && !this.shapeMode ? MARKER_COLORS : PEN_COLORS;
		const curColor = this.shapeMode ? this.shapeColor : this.pens[this.penIndex].color;
		for (const c of colors) {
			const dot = pop.createDiv('fleur-pdf-ink-color');
			dot.setCssStyles({ background: c });
			if (c === curColor) dot.addClass('is-active');
			dot.addEventListener('click', (e) => {
				e.stopPropagation();
				this.setColor(c);
			});
		}
		return pop;
	}

	/**
	 * 大小滑块（钢笔 / 荧光笔 / 橡皮共用）。
	 * 拖动过程只改内存值 + 实时下发，不重建笔盒（重建会让滑块在手指下消失）；
	 * 松手（change）时才落盘。
	 */
	private buildSizeSlider(): HTMLElement {
		const pen = this.pens[this.penIndex];
		const [min, max, step] = SIZE_RANGE[pen.kind];
		// 形状模式：滑块调形状描边宽度（与钢笔同档位），不写 pen 槽位
		const shapeMode = this.shapeMode;
		const row = createDiv('fleur-pdf-ink-slider-row');

		const input = row.createEl('input', { cls: 'fleur-pdf-ink-slider' });
		input.type = 'range';
		input.min = String(shapeMode ? 1 : min);
		input.max = String(shapeMode ? 12 : max);
		input.step = String(shapeMode ? 0.5 : step);
		input.value = String(shapeMode ? this.shapeWidth : pen.thickness);

		const value = row.createDiv('fleur-pdf-ink-slider-val');
		value.setText(String(shapeMode ? this.shapeWidth : pen.thickness));

		// 滑块自己吃掉指针事件，避免冒泡到 body 的「点空白收起面板」逻辑
		for (const ev of ['pointerdown', 'touchstart', 'click']) {
			input.addEventListener(ev, (e) => e.stopPropagation());
		}

		input.addEventListener('input', () => {
			const v = Number(input.value);
			if (shapeMode) {
				this.shapeWidth = v;
			} else {
				this.pens[this.penIndex].thickness = v;
			}
			value.setText(String(v));
			this.applyTool();
		});
		input.addEventListener('change', () => this.persist());

		return row;
	}

	/** 粗细弹层（单根滑块）。 */
	private buildSizePop(): HTMLElement {
		const pop = createDiv('fleur-pdf-ink-pop fleur-pdf-ink-sizes');
		pop.appendChild(this.buildSizeSlider());
		return pop;
	}

	/** 橡皮设置弹层：擦除模式（笔画 / 选区）+ 大小滑块。 */
	private buildEraserPop(): HTMLElement {
		const pop = createDiv('fleur-pdf-ink-pop fleur-pdf-ink-eraser-pop');
		for (const m of ERASE_MODES) {
			const item = pop.createDiv('fleur-pdf-ink-modes');
			// 复用容器结构：每个模式一个选项行
			const opt = item.createDiv('fleur-pdf-ink-mode');
			opt.setText(ERASE_MODE_LABEL[m]);
			if (m === this.eraserMode || (m === 'stroke' && this.eraserMode === 'pixel')) {
				opt.addClass('is-active');
			}
			opt.addEventListener('click', (e) => {
				e.stopPropagation();
				this.setEraseMode(m);
			});
		}
		pop.appendChild(this.buildSizeSlider());
		return pop;
	}

	/** 形状弹层：形状三选一行 + 填充色板一行（末格「无填充」）。 */
	private buildShapePop(): HTMLElement {
		const pop = createDiv('fleur-pdf-ink-pop fleur-pdf-ink-shape-pop');

		// 形状三选一（图标 + 文字标签）
		const shapeRow = pop.createDiv('fleur-pdf-ink-shape-row');
		for (const shape of ['rect', 'ellipse', 'line'] as const) {
			const opt = shapeRow.createDiv('fleur-pdf-ink-shape-opt');
			opt.setAttribute('data-shape', shape);
			setIcon(opt, SHAPE_ICON[shape]);
			const lbl = opt.createDiv('fleur-pdf-ink-shape-lbl');
			lbl.setText(SHAPE_LABEL[shape]);
			if (shape === this.shapeKind) opt.addClass('is-active');
			opt.addEventListener('click', (e) => {
				e.stopPropagation();
				this.setShapeKind(shape);
			});
		}

		// 分隔线
		pop.createDiv('fleur-pdf-ink-shape-divider');

		// 填充色板（仅矩形 / 圆形，线条无填充）
		if (this.shapeKind !== 'line') {
			const fills = pop.createDiv('fleur-pdf-ink-fill-row');
			for (const c of SHAPE_FILL_COLORS) {
				const dot = fills.createDiv('fleur-pdf-ink-color fleur-pdf-ink-fill');
				dot.setAttribute('data-fill', c);
				dot.setCssStyles({ background: c });
				if (c === this.shapeFill) dot.addClass('is-active');
				dot.addEventListener('click', (e) => {
					e.stopPropagation();
					this.setShapeFill(c);
				});
			}
			// 无填充：描边圆环
			const none = fills.createDiv('fleur-pdf-ink-color fleur-pdf-ink-fill is-none');
			none.setAttribute('aria-label', '无填充');
			if (this.shapeFill === null) none.addClass('is-active');
			none.addEventListener('click', (e) => {
				e.stopPropagation();
				this.setShapeFill(null);
			});
		}

		return pop;
	}

	/* ==================== 悬浮切换器：显隐 ==================== */

	/** 同步切换器的高亮（编辑段 / 手写段互斥）。 */
	private syncSwitcher(): void {
		this.editSeg?.toggleClass('is-active', !this.active);
		this.inkSeg?.toggleClass('is-active', this.active);
		// 折叠圆钮的图标 = 当前模式（手写中是笔尖，编辑态是 T），一眼知现状
		if (this.collapsedSeg) setIcon(this.collapsedSeg, this.active ? 'pen-tool' : 'type');
	}

	/**
	 * 同步悬浮胶囊（含三段）的显隐。设置里改开关、切换文件、切换标签页都会走到这里。
	 */
	syncSwitcherVisibility(): void {
		const sw = this.toggleBtn;
		if (!sw) return;
		const s = this.plugin.settings;

		const showEdit = s.inkShowEditSeg !== false;
		const showInk = s.inkShowInkSeg !== false;
		const showSide = s.inkShowSideSeg !== false;
		const anySeg = showEdit || showInk || showSide;

		const hidden = s.inkSwitcherHidden === true || !this.activePdfHost() || !anySeg;
		sw.toggleClass('is-hidden', hidden);

		this.editSeg?.toggleClass('is-hidden', !showEdit);
		this.inkSeg?.toggleClass('is-hidden', !showInk);
		this.sideSeg?.toggleClass('is-hidden', !showSide);

		// 指引只在按钮真的出现时给一次
		if (!hidden && !InkUI.mountHintShown) {
			InkUI.mountHintShown = true;
			new Notice(
				`FleurPDF 手写批注已就绪 v${this.plugin.manifest.version}：点击右下角的“手写”按钮开始批注`,
			);
		}

		// 焦点可能换了窗格（本方法在 active-leaf-change / file-open 上被调）——
		// 顺带把悬浮层重新钉到当前焦点的 PDF 窗格里。
		this.syncHosts();
	}

	/** 供外部（设置页改开关后）刷新显隐。 */
	refreshVisibility(): void {
		this.syncSwitcherVisibility();
		this.applySwitcherPos();
	}

	/* ==================== 悬浮切换器：拖动 / 收起 ==================== */

	/**
	 * 把胶囊放到设置里记住的位置。
	 * y 存的是视口比例而不是像素：换设备、转屏后像素值会落到屏幕外，比例不会。
	 */
	private applySwitcherPos(): void {
		const sw = this.toggleBtn;
		if (!sw) return;
		const side = this.plugin.settings.inkSwitcherSide ?? 'right';
		const y = Math.min(1, Math.max(0, this.plugin.settings.inkSwitcherY ?? 0.78));
		sw.setCssStyles({
			left: side === 'left' ? '12px' : 'auto',
			right: side === 'right' ? '12px' : 'auto',
			top: `${Math.round(y * 100)}%`,
			bottom: 'auto',
			transform: 'translateY(-50%)',
		});
	}

	/**
	 * 悬浮按钮拖动（把手 = 展开态唯一拖动入口；折叠圆钮 = 点按展开 + 按住拖动）。
	 * 语义与笔盒一致：位移 <6px 一律当点击；坐标以宿主 PDF 窗格为参考系，
	 * 松手把中心点折成窗格内比例存进设置。
	 * onTap：把手同时承担「点按」语义时（圆钮）在无位移的 pointerup 上触发一次。
	 */
	private attachSwitcherMove(sw: HTMLElement, handle: HTMLElement, onTap?: () => void): void {
		let dragging = false;
		let moved = false;
		let startX = 0;
		let startY = 0;
		let originLeft = 0;
		let originTop = 0;

		// 宿主窗格（.workspace-leaf，position:relative）的视口矩形；
		// 极端情况（尚未挂上）退回视口，保证算式不除零。
		const hostRect = () => {
			const p = sw.offsetParent as HTMLElement | null;
			if (p) {
				const r = p.getBoundingClientRect();
				return { left: r.left, top: r.top, width: r.width || 1, height: r.height || 1 };
			}
			return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
		};

		handle.addEventListener('pointerdown', (e) => {
			if (e.pointerType === 'mouse' && e.button !== 0) return;
			dragging = true;
			moved = false;
			startX = e.clientX;
			startY = e.clientY;
			const hr = hostRect();
			const r = sw.getBoundingClientRect();
			originLeft = r.left - hr.left;
			originTop = r.top - hr.top;
			sw.setCssStyles({
				left: `${originLeft}px`,
				right: 'auto',
				top: `${originTop}px`,
				bottom: 'auto',
				transform: 'none',
			});
			try {
				// ⚠️ 只有触摸在 pointerdown 立即捕获。鼠标绝不能在这里捕获：
				// Chromium 会把后续 click 重定向到 pointerdown/pointerup 目标的公共祖先
				// （真机触摸的 click 仍落在原始命中元素，不受影响，
				// 已用 Playwright 双端对照实验实锤）。鼠标改为拖动真正开始时再捕获。
				if (e.pointerType !== 'mouse') handle.setPointerCapture(e.pointerId);
			} catch {
				/* 某些 WebView 对已释放指针抛错，忽略 */
			}
			e.preventDefault();
			e.stopPropagation();
		});

		handle.addEventListener('pointermove', (e) => {
			if (!dragging) return;
			if (e.pointerType !== 'mouse') e.preventDefault();
			const dx = e.clientX - startX;
			const dy = e.clientY - startY;
			if (!moved) {
				if (Math.hypot(dx, dy) < 6) return;
				moved = true;
				sw.addClass('is-dragging');
				// 鼠标的捕获推迟到此刻：拖动意图确立后才接管后续指针事件。
				// 触摸靠隐式捕获不丢 move，无需此处补捕获。
				if (e.pointerType === 'mouse') {
					try {
						handle.setPointerCapture(e.pointerId);
					} catch {
						/* 忽略 */
					}
				}
			}
			sw.setCssStyles({ left: `${originLeft + dx}px`, top: `${originTop + dy}px` });
		});

		const finish = (e: PointerEvent) => {
			if (!dragging) return;
			dragging = false;
			try {
				handle.releasePointerCapture?.(e.pointerId);
			} catch {
				/* 忽略 */
			}
			if (!moved) {
				sw.removeClass('is-dragging');
				this.applySwitcherPos();
				onTap?.();
				return;
			}
			sw.removeClass('is-dragging');
			handle.addEventListener('click', (ev) => {
				ev.stopPropagation();
				ev.preventDefault();
			}, { capture: true, once: true });

			const hr = hostRect();
			const r = sw.getBoundingClientRect();
			const side: 'left' | 'right' = r.left + r.width / 2 < hr.left + hr.width / 2 ? 'left' : 'right';
			const half = r.height / 2;
			const centerY = Math.min(hr.top + hr.height - half - 8, Math.max(hr.top + half + 8, r.top + r.height / 2));
			this.plugin.settings.inkSwitcherSide = side;
			this.plugin.settings.inkSwitcherY = (centerY - hr.top) / hr.height;
			void this.plugin.saveSettings().catch(() => undefined);
			this.applySwitcherPos();
		};
		handle.addEventListener('pointerup', (e) => finish(e as PointerEvent));
		handle.addEventListener('pointercancel', (e) => finish(e as PointerEvent));
	}

	/* ==================== 悬浮层宿主：只钉在当前焦点的 PDF 窗格 ==================== */

	/**
	 * 当前焦点 PDF 叶子的 .workspace-leaf 容器；焦点不在 PDF 上返回 null。
	 * 只认 activeLeaf（「只跟焦点」策略）：切到笔记/其他窗格 ⇒ 悬浮层整体摘除。
	 */
	private activePdfHost(): HTMLElement | null {
		try {
			const leaf = this.plugin.app.workspace.activeLeaf;
			if (!leaf) return null;
			if ((leaf.view as any)?.getViewType?.() !== 'pdf') return null;
			return ((leaf as any).containerEl as HTMLElement | undefined) ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * 把胶囊 / 笔盒重新钉到当前宿主窗格：
	 * · 有 PDF 焦点 → appendChild 过去（同一节点 move 不丢监听），再贴位置；
	 * · 无 PDF 焦点 → remove() 摘除（引用保留，回来原地恢复；手写模式与未落盘笔迹不动）。
	 */
	private syncHosts(): void {
		const host = this.activePdfHost();
		if (this.toggleBtn && this.toggleBtn.parentElement !== host) {
			if (host) host.appendChild(this.toggleBtn);
			else this.toggleBtn.remove();
		}
		if (this.penBar && this.penBar.parentElement !== host) {
			if (host) host.appendChild(this.penBar);
			else this.penBar.remove();
		}
		this.applySwitcherPos();
		this.applyBarPos();
	}

	/** 折叠 / 展开悬浮胶囊，状态持久化。 */
	private setSwitcherCollapsed(collapsed: boolean): void {
		this.plugin.settings.inkSwitcherCollapsed = collapsed;
		void this.plugin.saveSettings().catch(() => undefined);
		this.toggleBtn?.toggleClass('is-collapsed', collapsed);
		this.syncSwitcher();
		if (collapsed) {
			new Notice('悬浮按钮已折叠：点圆钮展开，也可用命令面板的「显示 / 隐藏手写批注悬浮按钮」');
		}
	}

	/** 供命令面板调用：显示 / 收起悬浮胶囊（用户彻底找不到入口时的兜底）。 */
	toggleSwitcher(): void {
		const s = this.plugin.settings;

		if (s.inkSwitcherHidden === true) {
			s.inkSwitcherHidden = false;
			s.inkSwitcherCollapsed = false;
			void this.plugin.saveSettings().catch(() => undefined);
			this.toggleBtn?.removeClass('is-collapsed');
			this.syncSwitcherVisibility();
			new Notice('已显示手写批注悬浮按钮');
			return;
		}
		if (s.inkSwitcherCollapsed === true) {
			this.setSwitcherCollapsed(false);
			return;
		}
		// 手写模式中不留无按钮的死角：先退出手写，用户就不必自己找出口
		if (this.active) {
			new Notice('请先退出手写模式，再隐藏悬浮按钮');
			return;
		}
		s.inkSwitcherHidden = true;
		void this.plugin.saveSettings().catch(() => undefined);
		this.syncSwitcherVisibility();
		new Notice('已隐藏悬浮按钮：可用命令面板或设置里的「显示悬浮按钮」重新打开');
	}
}
