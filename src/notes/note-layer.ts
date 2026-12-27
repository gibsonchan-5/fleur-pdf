// 便签的页面覆盖层：把 notes 渲染成贴在每一页 .page 上的可交互 div。
//
// 生命周期完全照搬 ink/overlay-engine.ts 验证过的模式：
//   · pdf.js 会虚拟化页面（销毁/重建 .page DOM），缩放时还会**原地清空 .page 子节点**
//     —— 所以每次 reconcile 必须校验 layer.isConnected，不能只查 Map；
//   · MutationObserver(root, childList+subtree) + 80ms 去抖驱动 reconcile；
//   · 每页一个 ResizeObserver，缩放/重排后按 viewport.scale 重新换算便签几何。
//
// 与 ink 层的差异只有两点：
//   · 载体是 DOM div 而非 canvas（便签要原生文本编辑）；
//   · 层常驻（不分手写/编辑模式）。手写模式按**指针类型**分流（不再整片
//     pointer-events:none，否则桌面端鼠标对便签全失能）：pen/touch 落便签由
//     overlay-engine.surfaceOfEvent 放行给书写/滚动，本文件的交互一律让位；
//     鼠标落便签则正常操作（输入/拖拽/缩放/折叠）。
//
// 数据不随 DOM 走：notes 数组是唯一真相源，页面重建只是重画。

import { Notice, Platform, setIcon } from 'obsidian';
import type FleurPDFPlugin from '../main';
import { NoteArrowKeyGuard } from './note-keys';
import { NoteEditorSheet } from './note-editor';
import {
  mintNoteId,
  NOTE_DEFAULT_H,
  NOTE_DEFAULT_W,
  NOTE_MIN_H,
  NOTE_MIN_W,
  NoteStore,
  type NotesData,
  type PDFNote,
} from './note-store';
import { notesContentKey } from './note-sync';
import { noteInteractionYieldsToInk } from './note-touch';

/** 一页的覆盖层记录。 */
interface PageSurface {
  /** .page 元素本体。 */
  el: HTMLElement;
  /** 我们挂进去的绝对定位容器（pointer-events: none，便签各自 auto）。 */
  layer: HTMLElement;
  /** 便签 id → 便签元素。 */
  notes: Map<string, HTMLElement>;
  resizeObs: ResizeObserver;
}

/** 折叠态便签的横条高度（CSS px，不随缩放 —— 它是操作把手不是内容）。 */
const NOTE_FOLD_H = 22;

export class NoteLayer {
  private store: NoteStore;
  private notes: PDFNote[] = [];
  private exportPath = '';
  /** 删除墓碑（跨设备同步防复活）：便签 id → 删除时刻 ms，随 sidecar 与同步副本持久化。 */
  private tombstones: Record<string, number> = {};
  /** 正在编辑便签时收到远端同步变更：延迟到 blur 落盘后再合并，避免打断输入。 */
  private pendingExternalMerge = false;
  private pdfPath: string | null = null;
  /** pdf.js 真 viewer 的渲染根（.pdfViewer 容器）。 */
  private root: HTMLElement | null = null;
  private viewer: any = null;
  private surfaces = new Map<number, PageSurface>();
  private domObs: MutationObserver | null = null;
  private reconcileTimer: number | null = null;
  private syncTimer: number | null = null;
  /** 便签正文聚焦期间接管左右键（Obsidian PDF 视图漏判 TEXTAREA，见 note-keys.ts）。 */
  private keyGuard: NoteArrowKeyGuard;
  /** 便签正文自上次落盘后是否有改动（避免 IME 抖动造成的空 blur 反复写盘 + 同步）。 */
  private textDirty = false;
  /** 移动端便签编辑面板（body 级固定输入层，见 note-editor.ts）；桌面端不创建。 */
  private editorSheet: NoteEditorSheet | null = null;
  /** 移动端编辑面板输入期间的写盘去抖（停手才落盘 + 推同步副本）。 */
  private persistTimer: number | null = null;

  constructor(private plugin: FleurPDFPlugin) {
    this.store = new NoteStore(plugin.app, plugin.manifest.id);
    this.keyGuard = new NoteArrowKeyGuard(plugin.app);
    plugin.register(() => this.keyGuard.release());
    const ws = plugin.app.workspace;
    const on = () => {
      if (this.enabled) this.scheduleSync();
    };
    plugin.registerEvent(ws.on('file-open', on));
    plugin.registerEvent(ws.on('active-leaf-change', on));
    plugin.registerEvent(ws.on('layout-change', on));
  }

  private get enabled(): boolean {
    return this.plugin.settings.notesEnabled === true;
  }

  /** 启动时迁移旧版带书名文件名的便签 sidecar（供 main.onload 调用，幂等）。 */
  migrateLegacySidecars(): Promise<number> {
    return this.store.migrateLegacyFiles();
  }

  /* ------------------------------ 对外状态 ------------------------------ */

  get currentNotes(): PDFNote[] {
    return this.notes;
  }

  get currentPdfPath(): string | null {
    return this.pdfPath;
  }

  get currentExportPath(): string {
    return this.exportPath;
  }

  /** 导出成功后回写路径（记进 sidecar，二次导出按它识别覆盖）。 */
  setExportPath(path: string): void {
    this.exportPath = path;
    void this.persist();
  }

  /* ------------------------------ 同步 / 生命周期 ------------------------------ */

  /** 去抖同步（事件风暴里只解析一次视图）。 */
  scheduleSync(): void {
    if (this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      void this.sync();
    }, 150);
  }

  /**
   * 对齐「当前活动 PDF」与便签层。可反复调用（幂等）；
   * 解析不出 PDF 视图时清层（数据不丢，回到 PDF 时 reconcile 自动重画）。
   */
  async sync(): Promise<void> {
    if (!this.enabled) {
      this.detachAll();
      return;
    }
    // 借用 InkEngine 的三层包装解析（版本耦合已收口在它一个函数里）
    const handle = await this.plugin.inkEngine.resolve();
    const root: HTMLElement | undefined = handle?.viewer?.viewer;
    if (!handle || !root) {
      this.detachAll();
      return;
    }
    if (this.pdfPath !== handle.filePath) {
      // 切书 / 换文件：先把旧书的编辑面板收尾落盘（persist 同步捕获旧 pdfPath）
      this.closeMobileEditor(true);
      let data: NotesData;
      try {
        // 跨设备同步开启时 pull-merge 同步副本（关闭时原样返回本地 sidecar 数据）
        data = await this.plugin.noteSync.pullMerge(handle.filePath, this.store);
      } catch {
        data = await this.store.load(handle.filePath);
      }
      this.pdfPath = handle.filePath;
      this.notes = data.notes;
      this.exportPath = data.exportPath;
      this.tombstones = data.tombstones ?? {};
    }
    if (this.root !== root) {
      this.detachSurfaces();
      this.root = root;
      this.viewer = handle.viewer;
      this.domObs?.disconnect();
      this.domObs = new MutationObserver(() => this.scheduleReconcile());
      this.domObs.observe(root, { childList: true, subtree: true });
    }
    this.reconcile();
  }

  /** 关开关 / 解析失败：只拆 DOM 与观察者，数据留在内存与 sidecar。 */
  detachAll(): void {
    this.closeMobileEditor(true);
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.keyGuard.release();
    if (this.reconcileTimer !== null) {
      window.clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    this.domObs?.disconnect();
    this.domObs = null;
    this.root = null;
    this.viewer = null;
    this.detachSurfaces();
  }

  destroy(): void {
    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.detachAll();
    this.editorSheet?.destroy();
    this.editorSheet = null;
  }

  private detachSurfaces(): void {
    for (const n of Array.from(this.surfaces.keys())) this.unmountSurface(n);
  }

  /* ------------------------------ 跨设备同步入口 ------------------------------ */

  private snapshot(): NotesData {
    return { notes: this.notes, exportPath: this.exportPath, tombstones: this.tombstones };
  }

  /** 焦点是否落在便签正文输入框（编辑中不重绘，避免打断输入与丢焦点）。 */
  private isEditingNote(): boolean {
    if (this.editorSheet?.active) return true;
    const doc = this.root?.ownerDocument ?? document;
    const ae = doc.activeElement;
    return (
      !!ae &&
      typeof (ae as HTMLElement).closest === 'function' &&
      !!(ae as HTMLElement).closest('.fleur-pdf-note-text, .fleur-pdf-note-editor-text')
    );
  }

  /** 采纳合并结果；返回内容是否确实变化（按规范指纹，数组顺序差异不算）。 */
  private adopt(data: NotesData): boolean {
    if (notesContentKey(data) === notesContentKey(this.snapshot())) return false;
    this.notes = data.notes;
    this.exportPath = data.exportPath;
    this.tombstones = data.tombstones ?? {};
    return true;
  }

  /** 重建所有已挂载页面的便签 DOM（数据被远端合并改变后调用）。 */
  private rerenderAll(): void {
    for (const page of Array.from(this.surfaces.keys())) this.renderPage(page);
  }

  /** 正在进行的全量回填（避免设置页切换与启动流程并发重复扫）。 */
  private backfilling: Promise<number> | null = null;

  /**
   * 全量回填：把本机所有已有便签的 PDF 与 vault 同步副本做一次 read-merge-write。
   * 用于开启同步开关（此时设置页处于激活状态，拿不到「当前活动文件」）以及启动修复：
   * 书没打开也能把既有便签写进 vault，其它设备才能发现。返回处理的 PDF 数。
   */
  async syncAllLocalNotes(): Promise<number> {
    if (!this.enabled || this.plugin.settings.noteCrossDeviceSync !== true) return 0;
    if (this.backfilling) return this.backfilling;
    this.backfilling = (async () => {
      const paths = await this.store.listLocalPdfPaths();
      let count = 0;
      for (const pdfPath of paths) {
        try {
          await this.plugin.noteSync.pullMerge(pdfPath, this.store);
          count++;
        } catch (err) {
          console.warn('[FleurPDF Notes] 回填同步副本失败:', err);
        }
      }
      return count;
    })().finally(() => {
      this.backfilling = null;
    });
    return this.backfilling;
  }

  /**
   * 对当前 PDF 立即拉取合并（设置页开启同步 / 手动命令 / 远端副本变更）。
   * 合并结果与当前不同则整页重绘；正在输入便签时延迟到 blur 后的落盘流程。
   */
  async syncNow(): Promise<void> {
    if (!this.enabled) return;
    if (!this.pdfPath) {
      await this.sync();
      return;
    }
    if (this.isEditingNote()) {
      this.pendingExternalMerge = true;
      return;
    }
    const path = this.pdfPath;
    let data: NotesData;
    try {
      data = await this.plugin.noteSync.pullMerge(path, this.store);
    } catch {
      return;
    }
    if (this.pdfPath !== path) return;
    if (this.adopt(data)) {
      this.rerenderAll();
      this.scheduleReconcile();
    }
  }

  /** vault 内某本 PDF 的便签同步副本发生变化（对端同步到达）：当前正在看的书才拉取合并。 */
  async handleExternalSyncChange(pdfPath: string): Promise<void> {
    if (!this.enabled) return;
    if (!this.pdfPath || this.pdfPath !== pdfPath) return;
    if (this.isEditingNote()) {
      this.pendingExternalMerge = true;
      return;
    }
    await this.syncNow();
  }

  /* ------------------------------ reconcile ------------------------------ */

  private scheduleReconcile(): void {
    if (this.reconcileTimer !== null) return;
    this.reconcileTimer = window.setTimeout(() => {
      this.reconcileTimer = null;
      this.reconcile();
    }, 80);
  }

  private reconcile(): void {
    if (!this.root) return;
    const seen = new Set<number>();
    for (const el of Array.from(this.root.querySelectorAll<HTMLElement>('.page[data-page-number]'))) {
      const n = Number(el.dataset.pageNumber);
      if (!Number.isFinite(n) || n < 1) continue;
      seen.add(n);
      const sf = this.surfaces.get(n);
      // ⚠️ 缩放时 pdf.js 原地清空 .page 子节点：.page 还连着 DOM，但我们的层已被摘走。
      // 必须校验 layer.isConnected，否则便签缩放后消失且再也回不来。
      if (sf && (!sf.layer.isConnected || !sf.el.isConnected)) this.unmountSurface(n);
      // 只给已渲染出内容的页挂层（canvasWrapper 存在 = 内容已渲染）
      if (!this.surfaces.has(n) && el.querySelector('.canvasWrapper')) this.mountSurface(n, el);
    }
    for (const n of Array.from(this.surfaces.keys())) {
      const sf = this.surfaces.get(n)!;
      if (!seen.has(n) || !sf.el.isConnected || !sf.layer.isConnected) this.unmountSurface(n);
    }
  }

  private mountSurface(page: number, el: HTMLElement): void {
    const layer = el.createDiv('fleur-pdf-note-layer');
    const sf: PageSurface = {
      el,
      layer,
      notes: new Map(),
      resizeObs: new ResizeObserver(() => this.positionPageNotes(sf)),
    };
    sf.resizeObs.observe(el);
    this.surfaces.set(page, sf);
    this.renderPage(page);
  }

  private unmountSurface(page: number): void {
    const sf = this.surfaces.get(page);
    if (!sf) return;
    // 被拆的层里若是正在输入的便签，blur 不一定来得及触发 —— 主动归还左右键
    this.releaseGuardIfFocusWithin(sf.layer);
    sf.resizeObs.disconnect();
    sf.layer.remove();
    this.surfaces.delete(page);
  }

  /**
   * 接管中的左右键只对「仍然存在的便签输入框」有意义。
   * 节点被销毁（重挂页 / 缩放 / 切文件）时 blur 可能不派发，这里兜底释放；
   * 只影响焦点确实落在该子树内的情况，别页重画不会误伤正在输入的那张便签。
   */
  private releaseGuardIfFocusWithin(node: Node | null): void {
    if (!this.keyGuard.active || !node) return;
    const ae = this.root?.ownerDocument?.activeElement ?? null;
    if (ae && node.contains(ae)) this.keyGuard.release();
  }

  /* ------------------------------ 几何换算 ------------------------------ */

  /** 当前页的缩放比（viewport.scale 优先，CSS 变量兜底）。 */
  private scaleFor(page: number): number {
    try {
      const s = this.viewer?.getPageView?.(page - 1)?.viewport?.scale;
      if (typeof s === 'number' && s > 0) return s;
    } catch {
      /* 页未渲染时 getPageView 可能抛，走 CSS 变量 */
    }
    const f = this.plugin.inkEngine.getScaleFactor();
    return f > 0 ? f : 1;
  }

  /** 该页在 scale=1 下的可用宽高（CSS px）。 */
  private pageSize(sf: PageSurface, scale: number): { w: number; h: number } {
    return { w: sf.el.clientWidth / scale, h: sf.el.clientHeight / scale };
  }

  private applyGeometry(note: PDFNote, el: HTMLElement, scale: number): void {
    // 审核规则 obsidianmd/no-static-styles-assignment：不直接写 el.style，统一走 setCssStyles；
    // 折叠态的 width:auto / height:22px 交给 .is-collapsed 的 CSS 规则（这里清空展开态
    // 留下的行内尺寸，规则才能生效），展开尺寸在数据里原样记忆，展开即恢复。
    if (note.collapsed === true) {
      el.setCssStyles({
        left: `${note.x * scale}px`,
        top: `${note.y * scale}px`,
        width: '',
        height: '',
      });
    } else {
      el.setCssStyles({
        left: `${note.x * scale}px`,
        top: `${note.y * scale}px`,
        width: `${note.w * scale}px`,
        height: `${note.h * scale}px`,
      });
    }
  }

  /** 缩放后重定位该页全部便签（只改样式，不动数据）。 */
  private positionPageNotes(sf: PageSurface): void {
    const pageEl = sf.el;
    const n = Number(pageEl.dataset.pageNumber);
    if (!Number.isFinite(n)) return;
    const scale = this.scaleFor(n);
    for (const note of this.notes) {
      if (note.page !== n) continue;
      const el = sf.notes.get(note.id);
      if (el) this.applyGeometry(note, el, scale);
    }
  }

  /* ------------------------------ 渲染 ------------------------------ */

  /** 重建某一页的全部便签（数据变化 / 页面重挂时调用）。 */
  private renderPage(page: number): void {
    const sf = this.surfaces.get(page);
    if (!sf) return;
    this.releaseGuardIfFocusWithin(sf.layer);
    sf.layer.empty();
    sf.notes.clear();
    const scale = this.scaleFor(page);
    for (const note of this.notes) {
      if (note.page !== page) continue;
      const el = this.buildNoteEl(note, sf);
      this.applyGeometry(note, el, scale);
      sf.layer.appendChild(el);
      sf.notes.set(note.id, el);
    }
  }

  private buildNoteEl(note: PDFNote, sf: PageSurface): HTMLElement {
    const el = sf.layer.createDiv('fleur-pdf-note');
    el.dataset.noteId = note.id;
    if (note.collapsed === true) el.addClass('is-collapsed');

    const bar = el.createDiv('fleur-pdf-note-bar');
    // 折叠摘要（仅折叠态可见）：定宽 + 首行截断省略（CSS 负责），加载即刷文案
    const preview = bar.createDiv('fleur-pdf-note-preview');
    if (note.collapsed === true) {
      const line = note.text.split('\n').map((s) => s.trim()).find(Boolean) ?? '';
      preview.setText(line || '（空白便签）');
    }
    const fold = bar.createDiv('fleur-pdf-note-fold');
    setIcon(fold, note.collapsed === true ? 'chevron-right' : 'chevron-down');
    fold.setAttribute('aria-label', '折叠 / 展开便签');
    fold.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // 折叠/删除按钮是显式控件：手写模式下手指点按也必须生效（见 note-touch.ts）
      if (this.yieldsToInk((e as PointerEvent).pointerType, e.target)) return;
      this.toggleFold(note, el);
    });
    const del = bar.createDiv('fleur-pdf-note-del fleur-pdf-ink-switch-btn');
    setIcon(del, 'x');
    del.setAttribute('aria-label', '删除便签');
    del.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.yieldsToInk((e as PointerEvent).pointerType, e.target)) return;
      this.removeNote(note.id);
    });

    // 便签正文输入框。
    // 桌面端：页内直接编辑（原行为）。
    // 移动端：只读展示 —— Android WebView 里嵌在 pdf.js 页面内的 textarea 退格删除
    // 严重发粘（见 note-editor.ts 文件头），点按改为打开 body 级底部编辑面板输入。
    // 拼写检查 / 自动更正 / 自动大写一律关掉（与 Obsidian 自己的输入框一致）。
    const mobileInline = Platform.isMobile;
    const ta = el.createEl('textarea', {
      cls: 'fleur-pdf-note-text',
      attr: {
        spellcheck: 'false',
        autocapitalize: 'off',
        autocorrect: 'off',
        enterkeyhint: 'enter',
      },
    });
    if (mobileInline) ta.readOnly = true;
    ta.placeholder = '写点什么…';
    ta.value = note.text;
    ta.addEventListener('input', () => {
      const value = ta.value;
      if (value === note.text) return;
      note.text = value;
      note.updatedAt = Date.now();
      this.textDirty = true;
    });
    ta.addEventListener('blur', () => {
      // 移动端页内只读、改动与落盘全走编辑面板（见 note-editor.ts），此处不重复处理
      if (Platform.isMobile) return;
      void (async () => {
        // 只有正文真的改过才落盘 + 推同步副本：输入法在删除/合成期间偶尔会派发
        // 没有内容变化的 blur，空写盘在开启跨设备同步时会连带读写 vault 副本、放大卡顿
        if (this.textDirty) {
          this.textDirty = false;
          await this.persist();
        }
        if (this.pendingExternalMerge) {
          this.pendingExternalMerge = false;
          await this.syncNow();
        }
      })();
    });
    // 输入期间左右键归光标：Obsidian PDF 视图的翻页守卫漏了 TEXTAREA，
    // 焦点进来时压入自己的 Scope（返回 true，不 preventDefault），离开即归还。
    ta.addEventListener('focus', () => {
      if (Platform.isMobile) {
        // 页内 textarea 只作展示：聚焦即交给体外面板（面板聚焦时自动让出页内焦点）
        this.openMobileEditor(note.id);
        return;
      }
      this.keyGuard.acquire();
    });
    if (Platform.isMobile) {
      // 兜底入口：个别 WebView 里只读 textarea 点按不一定派发 focus，click 也接一道
      ta.addEventListener('click', (e) => {
        if (this.yieldsToInk(undefined, e.target)) return;
        this.openMobileEditor(note.id);
      });
    }
    ta.addEventListener('blur', () => {
      // 移动端左右键由编辑面板接管（焦点根本不在页内 textarea 上）
      if (Platform.isMobile) return;
      // 焦点落在另一张便签上时保持接管（blur 先于 focus 时也不会漏）
      const ae = ta.ownerDocument?.activeElement as HTMLElement | null;
      if (ae && ae.closest?.('.fleur-pdf-note')) return;
      this.keyGuard.release();
    });
    // 文本编辑区的指针事件不外溢（pdf.js / patcher 都不该看到它）；
    // 手写模式下 pen/手指要外溢给引擎落墨，只有鼠标（或编辑模式）才吞掉
    ta.addEventListener('pointerdown', (e) => {
      if (!this.yieldsToInk(e.pointerType)) e.stopPropagation();
    });

    const grip = el.createDiv('fleur-pdf-note-resize');

    this.attachDrag(bar, note, el);
    this.attachResize(grip, note, el, sf);
    return el;
  }

  /** 折叠 / 展开：换类 + 换箭头 + 刷摘要 + 重算几何 + 落盘。 */
  private toggleFold(note: PDFNote, el: HTMLElement): void {
    note.collapsed = note.collapsed !== true;
    note.updatedAt = Date.now();
    const folded = note.collapsed === true;
    el.toggleClass('is-collapsed', folded);
    const fold = el.querySelector<HTMLElement>('.fleur-pdf-note-fold');
    if (fold) setIcon(fold, folded ? 'chevron-right' : 'chevron-down');
    if (folded) this.updatePreview(note, el);
    this.applyGeometry(note, el, this.scaleFor(note.page));
    void this.persist();
  }

  /** 摘要 = 第一段非空行；空便签给占位语。 */
  private updatePreview(note: PDFNote, el: HTMLElement): void {
    const pv = el.querySelector<HTMLElement>('.fleur-pdf-note-preview');
    if (!pv) return;
    const line = note.text.split('\n').map((s) => s.trim()).find(Boolean) ?? '';
    pv.setText(line || '（空白便签）');
  }

  /* ------------------------------ 交互 ------------------------------ */

  /**
   * 手写模式下便签对非鼠标指针让位（overlay-engine.surfaceOfEvent 会把
   * pen/touch 放行给书写/滚动）：这里同步不吞事件、不进拖拽/缩放/点击流程，
   * 保证笔迹能穿过便签落墨、便签不会被笔尖误拖误删。鼠标不受影响。
   * 例外：折叠 / 删除按钮是显式控件，手指点按必须放行（传 target 判定）。
   */
  private yieldsToInk(pointerType: string | undefined, target?: EventTarget | null): boolean {
    return noteInteractionYieldsToInk(
      document.body.classList.contains('fleur-pdf-ink-active'),
      pointerType,
      target,
    );
  }

  /** 顶栏拖拽移动。位移 <4px 一律当点击，不写盘；折叠键/删除键是独立点击目标。 */
  private attachDrag(bar: HTMLElement, note: PDFNote, el: HTMLElement): void {
    bar.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (this.yieldsToInk(e.pointerType)) return;
      if ((e.target as HTMLElement | null)?.closest('.fleur-pdf-note-del, .fleur-pdf-note-fold')) return;
      const sf = this.surfaces.get(note.page);
      if (!sf) return;
      e.preventDefault();
      e.stopPropagation();
      const scale = this.scaleFor(note.page);
      const { w: pageW, h: pageH } = this.pageSize(sf, scale);
      // 折叠态实际占位只有横条高 + 摘要芯片宽（不是存储的展开尺寸），
      // 钳制按实际渲染尺寸算，否则右侧/底部会留一大段"拖不过去"的死区
      const effH = note.collapsed === true ? NOTE_FOLD_H / scale : note.h;
      const effW = note.collapsed === true ? el.offsetWidth / scale : note.w;
      const sx = e.clientX;
      const sy = e.clientY;
      const ox = note.x;
      const oy = note.y;
      let moved = false;
      try {
        bar.setPointerCapture(e.pointerId);
      } catch {
        /* 捕获失败不拦拖动本身 */
      }
      const onMove = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
        moved = true;
        note.x = Math.max(0, Math.min(ox + (ev.clientX - sx) / scale, Math.max(0, pageW - effW)));
        note.y = Math.max(0, Math.min(oy + (ev.clientY - sy) / scale, Math.max(0, pageH - effH)));
        note.updatedAt = Date.now();
        this.applyGeometry(note, el, this.scaleFor(note.page));
      };
      const onUp = () => {
        bar.removeEventListener('pointermove', onMove);
        bar.removeEventListener('pointerup', onUp);
        bar.removeEventListener('pointercancel', onUp);
        if (moved) void this.persist();
      };
      bar.addEventListener('pointermove', onMove);
      bar.addEventListener('pointerup', onUp);
      bar.addEventListener('pointercancel', onUp);
    });
  }

  /** 右下角把手自由缩放。夹在 [MIN, 页宽/高 - 位置] 之间。 */
  private attachResize(grip: HTMLElement, note: PDFNote, el: HTMLElement, sf: PageSurface): void {
    grip.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (this.yieldsToInk(e.pointerType)) return;
      e.preventDefault();
      e.stopPropagation();
      const scale = this.scaleFor(note.page);
      const { w: pageW, h: pageH } = this.pageSize(sf, scale);
      const sx = e.clientX;
      const sy = e.clientY;
      const ow = note.w;
      const oh = note.h;
      let moved = false;
      try {
        grip.setPointerCapture(e.pointerId);
      } catch {
        /* 同上 */
      }
      const onMove = (ev: PointerEvent) => {
        moved = true;
        note.w = Math.max(NOTE_MIN_W, Math.min(ow + (ev.clientX - sx) / scale, Math.max(NOTE_MIN_W, pageW - note.x)));
        note.h = Math.max(NOTE_MIN_H, Math.min(oh + (ev.clientY - sy) / scale, Math.max(NOTE_MIN_H, pageH - note.y)));
        note.updatedAt = Date.now();
        this.applyGeometry(note, el, this.scaleFor(note.page));
      };
      const onUp = () => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        grip.removeEventListener('pointercancel', onUp);
        if (moved) void this.persist();
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
      grip.addEventListener('pointercancel', onUp);
    });
  }

  /* ------------------------------ 增删 ------------------------------ */

  /** 删除一张便签（无确认弹窗：自己的数据，一键为准）。 */
  private removeNote(id: string): void {
    const note = this.notes.find((n) => n.id === id);
    if (!note) return;
    // 正在编辑这张便签：直接收起面板且不落盘（便签已删，未保存的改动一并作废）
    if (this.editorSheet?.editingNoteId === id) this.editorSheet.close(false);
    // 墓碑时刻必须晚于该便签最近一次修改（删除永远胜出），并随同一次落盘写入
    const stamp = typeof note.updatedAt === 'number' && Number.isFinite(note.updatedAt) ? note.updatedAt : note.createdAt;
    this.tombstones[id] = Math.max(Date.now(), (Number.isFinite(stamp) ? stamp : 0) + 1);
    this.notes = this.notes.filter((n) => n.id !== id);
    this.surfaces.get(note.page)?.notes.get(id)?.remove();
    this.surfaces.get(note.page)?.notes.delete(id);
    void this.persist();
  }

  /* ------------------------------ 视口换算 ------------------------------ */

  /** 从页元素向上找真正的滚动容器（pdf.js 的 #viewerContainer / .pdfViewer）。 */
  private scrollHostOf(from: HTMLElement): HTMLElement | null {
    const doc = from.ownerDocument;
    let el: HTMLElement | null = from.parentElement;
    while (el && el !== doc.body) {
      if (el.scrollHeight > el.clientHeight + 2) {
        const ov = getComputedStyle(el).overflowY;
        if (ov === 'auto' || ov === 'scroll' || ov === 'overlay') return el;
      }
      el = el.parentElement;
    }
    return null;
  }

  /**
   * 阅读区真正的可见矩形（client 坐标）。
   *
   * ⚠️ 不能直接用全局 window：PDF 可能开在弹出窗（popout）里，window.innerHeight
   * 与它无关，会把「可见页」算成第一页 —— 贴便签时页面就整个跳回第一页。
   */
  private viewportRectOf(from: HTMLElement): { top: number; left: number; bottom: number; right: number } {
    const win = from.ownerDocument?.defaultView ?? window;
    const host = this.scrollHostOf(from);
    if (host) {
      const r = host.getBoundingClientRect();
      return { top: r.top, left: r.left, bottom: r.bottom, right: r.right };
    }
    return { top: 0, left: 0, bottom: win.innerHeight, right: win.innerWidth };
  }

  /** 该页当前真正露在视口里的部分（页内坐标 @scale=1）；完全不可见时 null。 */
  private visibleAreaOf(sf: PageSurface, scale: number): { x: number; y: number; w: number; h: number } | null {
    const page = sf.el.getBoundingClientRect();
    const vp = this.viewportRectOf(sf.el);
    const left = Math.max(page.left, vp.left);
    const right = Math.min(page.right, vp.right);
    const top = Math.max(page.top, vp.top);
    const bottom = Math.min(page.bottom, vp.bottom);
    if (right - left <= 0 || bottom - top <= 0) return null;
    return {
      x: (left - page.left) / scale,
      y: (top - page.top) / scale,
      w: (right - left) / scale,
      h: (bottom - top) / scale,
    };
  }

  /** 当前视口里最靠中间的一页（找不到就退回第一页）。 */
  private visiblePage(): number {
    if (!this.root) return 1;
    const vp = this.viewportRectOf(this.root);
    const midY = (vp.top + vp.bottom) / 2;
    let best = 1;
    let bestDist = Infinity;
    for (const el of Array.from(this.root.querySelectorAll<HTMLElement>('.page[data-page-number]'))) {
      const n = Number(el.dataset.pageNumber);
      if (!Number.isFinite(n) || n < 1) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < vp.top || r.top > vp.bottom) continue;
      const dist = Math.abs((r.top + r.bottom) / 2 - midY);
      if (dist < bestDist) {
        bestDist = dist;
        best = n;
      }
    }
    return best;
  }

  /**
   * 在「眼睛正在看的那块」中心新建便签并直接进入编辑。
   *
   * ⚠️ 不能按整页中心贴：整页常常比视口高，页面中心落在屏幕外，随后
   * textarea.focus() 会把它滚进视野 —— 表现就是「贴便条时 PDF 页面跳一下」
   * （越是在页面下缘做批注，跳得越远）。按可见区中心贴 + 无滚动聚焦，
   * 这个位移就不存在了。
   */
  async addNote(): Promise<void> {
    if (!this.enabled) return;
    if (!this.pdfPath || !this.root) await this.sync();
    if (!this.pdfPath) {
      new Notice('请先打开一个 PDF 再贴便签', 3000);
      return;
    }
    const page = this.visiblePage();
    const sf = this.surfaces.get(page);
    const scale = this.scaleFor(page);
    let pageW = NOTE_DEFAULT_W + 80;
    let pageH = NOTE_DEFAULT_H + 80;
    let area: { x: number; y: number; w: number; h: number } | null = null;
    if (sf) {
      const size = this.pageSize(sf, scale);
      pageW = size.w;
      pageH = size.h;
      area = this.visibleAreaOf(sf, scale);
    }
    const cx = area ? area.x + area.w / 2 : pageW / 2;
    const cy = area ? area.y + area.h / 2 : pageH / 2;
    const now = Date.now();
    const note: PDFNote = {
      id: mintNoteId(),
      page,
      // 夹进页内：可见区可能贴页边，减半宽高会出负值，越界就落到页外看不见了
      x: Math.max(0, Math.min(cx - NOTE_DEFAULT_W / 2, Math.max(0, pageW - NOTE_DEFAULT_W))),
      y: Math.max(0, Math.min(cy - NOTE_DEFAULT_H / 2, Math.max(0, pageH - NOTE_DEFAULT_H))),
      w: NOTE_DEFAULT_W,
      h: NOTE_DEFAULT_H,
      text: '',
      createdAt: now,
      updatedAt: now,
    };
    this.notes.push(note);
    this.renderPage(page);
    await this.persist();
    if (Platform.isMobile) {
      // 移动端：不走页内 textarea，直接打开 body 级编辑面板
      this.openMobileEditor(note.id);
      return;
    }
    const dom = this.surfaces.get(page)?.notes.get(note.id);
    this.focusNote(dom?.querySelector<HTMLTextAreaElement>('.fleur-pdf-note-text'), sf);
  }

  /* ------------------------------ 移动端编辑面板 ------------------------------ */

  /** 打开（或切换）移动端正文编辑面板；同一张便签重复调用只重新聚焦。 */
  private openMobileEditor(noteId: string): void {
    if (!Platform.isMobile) return;
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    this.ensureEditorSheet().open(note.id, note.text);
  }

  /** 收尾并关闭编辑面板（落盘 / 丢弃由 flush 决定）。 */
  private closeMobileEditor(flush: boolean): void {
    if (this.editorSheet?.active) this.editorSheet.close(flush);
  }

  private ensureEditorSheet(): NoteEditorSheet {
    if (this.editorSheet) return this.editorSheet;
    this.editorSheet = new NoteEditorSheet({
      onChange: (noteId, value) => this.onEditorInput(noteId, value),
      onFlush: () => this.flushEditorEdits(),
      onKeyGuard: (active) => {
        if (active) this.keyGuard.acquire();
        else this.keyGuard.release();
      },
    });
    return this.editorSheet;
  }

  /** 面板输入：实时写回便签数据 + 镜像到页内只读 textarea（停手 700ms 才落盘）。 */
  private onEditorInput(noteId: string, value: string): void {
    const note = this.notes.find((n) => n.id === noteId);
    if (!note) return;
    if (note.text !== value) {
      note.text = value;
      note.updatedAt = Date.now();
      this.textDirty = true;
      this.schedulePersist();
    }
    this.mirrorNoteText(noteId, value);
  }

  /** 把最新正文同步到页内展示用的只读 textarea（不重建 DOM，不打断输入）。 */
  private mirrorNoteText(noteId: string, value: string): void {
    for (const sf of this.surfaces.values()) {
      const el = sf.notes.get(noteId);
      if (!el) continue;
      const ta = el.querySelector<HTMLTextAreaElement>('.fleur-pdf-note-text');
      if (ta && ta.value !== value) ta.value = value;
    }
  }

  /** 编辑面板输入期间的落盘去抖：连续输入不反复写盘 / 推同步副本。 */
  private schedulePersist(): void {
    if (this.persistTimer !== null) window.clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      if (!this.textDirty) return;
      this.textDirty = false;
      void this.persist();
    }, 700);
  }

  /** 面板收尾（关闭 / 切便签 / 退后台）：立即落盘，并补上编辑期间延迟的外部合并。 */
  private flushEditorEdits(): void {
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.textDirty) {
      this.textDirty = false;
      void this.persist();
    }
    if (this.pendingExternalMerge) {
      this.pendingExternalMerge = false;
      void this.syncNow();
    }
  }

  /**
   * 聚焦新便签正文，但绝不因此滚动页面。
   *
   * focus() 默认带 scrollIntoView 语义（把元素滚进视野），落在 pdf.js 的
   * #viewerContainer 上就是整页平移。便签已经贴在可见区中心、本来就在视野内，
   * 这层滚动纯属副作用；preventScroll 关掉它，再兜一帧把滚动位置放回原处
   * （Obsidian/pdf.js 内部若有 focusin 顺带滚动也只回滚这一帧，用户之后的滚动照常）。
   */
  private focusNote(ta: HTMLTextAreaElement | null | undefined, sf: PageSurface | undefined): void {
    if (!ta) return;
    const host = sf ? this.scrollHostOf(sf.el) : null;
    const top = host?.scrollTop ?? 0;
    const left = host?.scrollLeft ?? 0;
    try {
      ta.focus({ preventScroll: true });
    } catch {
      ta.focus();
    }
    if (!host) return;
    const win = host.ownerDocument?.defaultView ?? window;
    win.requestAnimationFrame(() => {
      if (host.scrollTop !== top) host.scrollTop = top;
      if (host.scrollLeft !== left) host.scrollLeft = left;
    });
  }

  /* ------------------------------ 落盘 ------------------------------ */

  private async persist(): Promise<void> {
    const pdfPath = this.pdfPath;
    if (!pdfPath) return;
    try {
      await this.store.save(pdfPath, this.snapshot());
      if (this.plugin.settings.noteCrossDeviceSync !== true) return;
      // 跨设备同步：read-merge-write 推写副本，并把对端新增 / 删除一并收编
      const merged = await this.plugin.noteSync.pushSyncFile(pdfPath, this.snapshot());
      if (this.pdfPath !== pdfPath) return;
      if (this.adopt(merged)) {
        await this.store.save(pdfPath, merged);
        this.rerenderAll();
        this.scheduleReconcile();
      }
    } catch (err) {
      // 写盘失败不打断使用（下次改动会再试）；真机排查看控制台
      console.warn('[FleurPDF Notes] 落盘失败:', err);
    }
  }
}
