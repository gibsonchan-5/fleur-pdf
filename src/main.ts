// 主入口
import { Notice, Plugin } from 'obsidian';
import { SidebarView, VIEW_TYPE_SIDEBAR } from './sidebar';
import { PDFPatcher } from './patcher';
import { AnnotationStore } from './store';
import { PdfSearchService } from './search';
import { FleurSettings, DEFAULT_SETTINGS, DEFAULT_HIGHLIGHT_OPACITY, FleurSettingTab } from './settings';
import { withAlpha } from './color-utils';
import {
  SECRET_FIELDS,
  hydrateSecrets,
  scrubSecretsForPersistence,
  secretStorageAvailable,
  migrateSecrets,
  resolveBackend,
  type SecretBackend,
} from './secret-store';
import { applyMobileBodyClass, isMobileUI } from './platform';
import { InkEngine } from './mobile/ink-engine';
import { OcrEngine } from './mobile/ocr';
import { InkSync } from './mobile/ink-sync';
import { AnnotationSync } from './annotation-sync';
import { InkUI } from './mobile/ink-ui';
import { InkDebugRecorder } from './mobile/ink-debug';
import { installInkStyles, removeInkStyles } from './mobile/ink-styles';
import { NoteLayer } from './notes/note-layer';
import { NoteUI } from './notes/note-ui';
import { ReaderFullscreen } from './fullscreen';
import { NoteSync } from './notes/note-sync';
import { getFleurDictBridge, queryMeaning, type FleurDictBridge } from './dict-bridge';
import { WordbookSync, type WordbookTombstone } from './wordbook-sync';

export default class FleurPDFPlugin extends Plugin {
  store: AnnotationStore;
  patcher: PDFPatcher;
  search: PdfSearchService;
  settings: FleurSettings = DEFAULT_SETTINGS;
  /** 本机 Obsidian 是否支持官方 SecretStorage（系统钥匙串）。 */
  secretStorageAvailable = false;
  /** 钥匙串写入失败提示：每会话只弹一次，避免 saveSettings 频繁触发刷屏。 */
  private secretPersistWarned = false;

  /** 独立生词本跨设备同步（wordbookSync 开关，默认关；详见 wordbook-sync.ts） */
  wordbookSync = new WordbookSync(this.app, this);

  /** 手写笔迹跨设备同步（inkCrossDeviceSync 开关，默认关；详见 mobile/ink-sync.ts） */
  inkSync = new InkSync(this.app, () => this.settings.inkCrossDeviceSync === true);

  /** 文本批注跨设备同步（annCrossDeviceSync 开关，默认关；详见 annotation-sync.ts） */
  annSync = new AnnotationSync(this.app, () => this.settings.annCrossDeviceSync === true);

  /** 便签跨设备同步（noteCrossDeviceSync 开关，默认关；详见 notes/note-sync.ts） */
  noteSync = new NoteSync(this.app, () => this.settings.noteCrossDeviceSync === true);

  /** 移动端手写批注：内置墨迹引擎的接入层。桌面端也会构造，但不会激活。 */
  inkEngine: InkEngine;
  /** 手写批注的 UI。仅 isMobileUI() 为真时创建（真机移动端，或桌面开启「桌面端手写批注」）。 */
  inkUI: InkUI | null = null;
  /** 手写断触真机诊断记录器（命令开关，桌面默认零影响） */
  inkDebug: InkDebugRecorder | null = null;

  /**
   * PDF 页面便签（notesEnabled 开关）。
   * 两个对象常驻构造（开销只是几个事件监听），开关只控制「挂层/显隐」——
   * 与 patcher 同一套「装一次、按设置短路」的模式，避免挂载/卸载的状态机。
   */
  noteLayer: NoteLayer;
  noteUI: NoteUI;
  /** 阅读全屏控制器（移动端沉浸 / 桌面专注共用；会话级状态，不落盘）。 */
  fullscreen: ReaderFullscreen | null = null;

  /** 本地 OCR（tesseract.js 懒加载）：截图取字的离线通道。 */
  ocr = new OcrEngine(this);

  /**
   * 左侧栏图标元素。
   *
   * `addRibbonIcon` 返回的就是那颗 .side-dock-ribbon-action，持有它才能在设置里
   * 把图标藏起来 —— 真机反馈「批注按钮全局都显示很碍眼」，而 ribbon 是桌面端
   * 与移动端共用的同一个入口，两边都要能关。
   */
  private ribbonEl: HTMLElement | null = null;

  /** 当前实际生效的密钥后端（system=钥匙串，vault=data.json 明文）。 */
  get secretBackend(): SecretBackend {
    return resolveBackend(this.app, this.settings.secretStorageMode);
  }

  // ── 独立生词本（dictSyncWordbook = false 时使用；存 settings.wordbook → data.json）──
  // 移植自 fleur-epub 同名方法；事件名改为 fleur-pdf:wordbook-changed。

  /**
   * 加入独立生词本：去重（同词忽略）、填充释义（复用 FleurDict 词典引擎，可失败）、
   * 落盘并 Notice。不触碰 FleurDict 的词库数据。
   */
  async addLocalWordbookEntry(word: string, context: string | undefined, bridge: FleurDictBridge | null, prefetched?: { meaning: string; phonetic: string }): Promise<void> {
    const norm = word.trim().toLowerCase();
    if (!norm) return;
    if (this.settings.wordbook.some((w) => w.word === norm)) {
      new Notice(`"${norm}" 已在独立生词本中`, 2000);
      return;
    }
    // 释义来源优先级：弹窗已查到的预取释义 > FleurDict 引擎查询 > 空串
    const { meaning, phonetic } = prefetched ?? (bridge ? await queryMeaning(bridge, norm) : { meaning: '', phonetic: '' });
    this.settings.wordbook.push({
      word: norm,
      meaning,
      phonetic,
      context: context?.trim() || undefined,
      addedAt: new Date().toISOString(),
    });
    await this.saveSettings();
    new Notice(`✓ "${norm}" 已加入 fleur-pdf 独立生词本`, 2500);
    await this.wordbookSync.push();
    this.app.workspace.trigger('fleur-pdf:wordbook-changed');
  }

  /** 删除独立生词本词条（生词本管理 Modal 用；广播事件） */
  async removeWordbookEntry(word: string): Promise<void> {
    const removed = this.settings.wordbook.find((w) => w.word === word);
    const before = this.settings.wordbook.length;
    this.settings.wordbook = this.settings.wordbook.filter((w) => w.word !== word);
    if (this.settings.wordbook.length === before) return;
    await this.saveSettings();
    new Notice(`已删除 "${word}"`, 2000);
    // 删除留墓碑：否则另一端合并时该词会被「复活」
    await this.wordbookSync.push(removed ? [{ word: removed.word, deletedAt: removed.addedAt }] : []);
    this.app.workspace.trigger('fleur-pdf:wordbook-changed');
  }

  /** 编辑独立生词本词条（按原词定位；word 字段允许改名） */
  async updateWordbookEntry(originalWord: string, patch: { word: string; phonetic: string; meaning: string }): Promise<void> {
    const entry = this.settings.wordbook.find((w) => w.word === originalWord);
    if (!entry) return;
    const renamed = patch.word !== originalWord;
    entry.word = patch.word;
    entry.phonetic = patch.phonetic;
    entry.meaning = patch.meaning;
    await this.saveSettings();
    // 改名 = 旧词留墓碑（否则另一端合并时新旧两词并存）；仅改释义不留
    await this.wordbookSync.push(renamed ? [{ word: originalWord, deletedAt: entry.addedAt }] : []);
    this.app.workspace.trigger('fleur-pdf:wordbook-changed');
  }

  /** 清空独立生词本（生词本管理 Modal 二次确认后调用） */
  async clearWordbook(): Promise<void> {
    // 全部词条留墓碑：否则另一端同步会把清空「复活」回来
    const deletions: WordbookTombstone[] = this.settings.wordbook.map((w) => ({ word: w.word, deletedAt: w.addedAt }));
    this.settings.wordbook = [];
    await this.saveSettings();
    await this.wordbookSync.push(deletions);
    new Notice('独立生词本已清空', 2500);
    this.app.workspace.trigger('fleur-pdf:wordbook-changed');
  }

  /**
   * 立即同步当前 PDF 的文本批注（命令与设置开关共用）：
   * 拉取合并 → 重绘标注 → 刷新侧栏。开关关闭时 pullMerge 原样返回，等价于重绘。
   */
  async syncActivePdfAnnotations(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== 'pdf') {
      new Notice('当前活动文件不是 PDF');
      return;
    }
    const local = await this.store.load(file.path);
    const merged = await this.annSync.pullMerge(file.path, this.store, local);
    this.patcher.resyncPdf(file.path);
    void this.getSidebar()?.refresh(file.path);
    new Notice(`批注同步完成：当前 ${merged.annotations.length} 条批注`, 2500);
  }

  /**
   * 立即同步便签（设置开关与命令共用）：
   * 先把本机所有既有便签的 sidecar 全量回填/合并到 vault 副本（没打开的 PDF 也入库），
   * 再对便签层当前挂载的 PDF 拉取合并并按变化重绘。不依赖 getActiveFile ——
   * 设置页激活时它返回 null，开着设置点开关曾导致既有便签一直没写进 vault。
   */
  async syncActivePdfNotes(): Promise<void> {
    if (this.settings.notesEnabled !== true) {
      new Notice('请先在设置中开启 PDF 页面便签');
      return;
    }
    if (this.settings.noteCrossDeviceSync !== true) {
      new Notice('请先在设置中开启「便签跨设备同步」');
      return;
    }
    const count = await this.noteLayer.syncAllLocalNotes();
    await this.noteLayer.syncNow();
    new Notice(`便签同步完成：已合并 ${count} 本 PDF 的本地便签，当前 ${this.noteLayer.currentNotes.length} 条便签`, 2500);
  }

  async onload() {
    await this.loadSettings();
    this.applyBubbleVisibility();

    // 独立生词本跨设备同步（开关关闭时内部全部跳过，桌面/移动零影响）
    this.wordbookSync.init();

    this.store = new AnnotationStore(this.app, this.manifest.id);
    // 落盘后推写同步副本（开关关闭时 pushSyncFile 内部直接跳过，零行为差异）
    this.store.syncHook = (data) => { void this.annSync.pushSyncFile(data.fileId, data); };
    // 旧版有损键文件名含 PDF 书名/路径片段：加载阶段一次性迁成哈希键（幂等，失败静默）
    await this.store.migrateLegacyFiles().catch(() => 0);
    this.patcher = new PDFPatcher(this);
    this.patcher.install();
    this.search = new PdfSearchService(this.app);

    // 这里必须真正 new 一次，不能只把 InkEngine 当类型用。
    // 若它只出现在类型位置（`inkEngine: InkEngine`），TS 类型擦除后就没有任何值引用，
    // 打包器（esbuild treeShaking）会把整个 mobile/ink-engine 模块摇掉 ——
    // 产物里没有引擎，移动端 this.inkEngine 恒为 undefined，
    // 而故障是静默的：笔盒按钮照常显示，点下去毫无反应，控制台也不报错。
    this.inkEngine = new InkEngine(this.app);

    // 便签：借用 inkEngine 的视图解析（三层包装耦合收口在那一处），必须在其后构造。
    this.noteLayer = new NoteLayer(this);
    this.noteUI = new NoteUI(this, this.noteLayer);
    await this.noteLayer.migrateLegacySidecars().catch(() => 0);

    // 阅读全屏（PDF 工具栏右侧按钮 + 命令）：桌面 / 移动端共用控制器
    this.fullscreen = new ReaderFullscreen(this);
    this.fullscreen.mount();

    this.registerView(VIEW_TYPE_SIDEBAR, (leaf) => {
      return new SidebarView(leaf, this);
    });

    this.ribbonEl = this.addRibbonIcon('file-text', 'FleurPDF', () => {
      void this.activateSidebar();
    });
    this.applyRibbonVisibility();

    this.addCommand({
      id: 'open-sidebar',
      name: '打开批注侧边栏',
      callback: () => { void this.activateSidebar(); }
    });

    this.addCommand({
      id: 'toggle-reader-fullscreen',
      name: '切换阅读全屏',
      callback: () => { this.fullscreen?.toggle(); }
    });

    // 手写批注相关命令只在移动端 UI 生效时（真机，或桌面开启手写批注）注册 ——
    // 桌面默认状态下命令面板与 1.5.15 完全一致（桌面零影响）。
    if (isMobileUI(this)) {
      // 悬浮胶囊被收起 / 被隐藏后，必须留一条「用命令就能找回来」的路：
      // 否则用户一旦关掉，就只能翻设置页。
      this.addCommand({
        id: 'toggle-ink-switcher',
        name: '显示 / 隐藏手写批注悬浮按钮',
        callback: () => {
          if (!this.inkUI) {
            new Notice('当前未启用移动端批注界面');
            return;
          }
          this.inkUI.toggleSwitcher();
        }
      });

      // ribbon 图标藏起来之后的找回路径（设置页之外的第二条）。
      this.addCommand({
        id: 'toggle-ribbon-icon',
        name: '显示 / 隐藏左侧栏图标',
        callback: () => {
          this.settings.hideRibbonIcon = this.settings.hideRibbonIcon !== true;
          void this.saveSettings();
          this.applyRibbonVisibility();
          new Notice(this.settings.hideRibbonIcon ? '已隐藏左侧栏图标' : '已显示左侧栏图标');
        }
      });

      // 手写断触真机诊断：记录断触前后完整的指针/触摸/焦点事件流到
      // FleurPDF/ink-debug.json（非隐藏文件，可随 vault 同步到电脑端分析）。
      this.addCommand({
        id: 'ink-debug-record',
        name: '手写断触诊断：开始 / 停止事件记录',
        callback: () => {
          if (!this.inkDebug) this.inkDebug = new InkDebugRecorder(this);
          if (this.inkDebug.recording) {
            void this.inkDebug.stop().then(({ count, path }) => {
              new Notice(`诊断已停止：共 ${count} 条事件，已写入 ${path}`, 6000);
            });
          } else {
            // 帧探针要能在掉帧那一刻抄一份覆盖层瞬时状态（几张 canvas、多少笔迹、
            // 什么笔），否则「输入没来」和「画不过来」在事件流里长得一模一样。
            this.inkDebug.setProbe(() => this.inkUI?.debugInfo ?? null);
            this.inkDebug.start();
            new Notice('诊断已开始：请正常书写并复现断触，完成后再次运行本命令停止', 8000);
          }
        }
      });
    }

    this.addCommand({
      id: 'restore-annotations',
      name: '重新渲染当前 PDF 的标注',
      callback: () => { this.patcher.restoreNow(); }
    });

    this.addCommand({
      id: 'sync-annotations',
      name: '同步批注（跨设备拉取 / 推送）',
      callback: () => { void this.syncActivePdfAnnotations(); }
    });

    this.addCommand({
      id: 'sync-notes',
      name: '同步便签（跨设备拉取 / 推送）',
      callback: () => { void this.syncActivePdfNotes(); }
    });

    this.addCommand({
      id: 'diagnose-pdf',
      name: '诊断当前 PDF 结构',
      callback: () => { this.patcher.diagnose(); }
    });

    this.addCommand({
      id: 'clear-search-flash',
      name: '清除检索定位高亮',
      callback: () => { this.patcher.clearSearchFlash(); }
    });

    this.addSettingTab(new FleurSettingTab(this.app, this));

    // 监听文件切换，刷新侧边栏：显式传入事件携带的 PDF 路径，
    // 不在 refresh 内部临时取 getActiveFile（快速切换/焦点在侧栏时会取到旧书）
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        if (file?.extension === 'pdf') {
          void this.getSidebar()?.refresh(file.path);
        }
      })
    );

    // 切换已打开的标签页 / 分屏窗格时，active-leaf-change 也需同步侧栏
    // （同一文件分屏切换时 file-open 不会再触发；refreshSeq 保证与 file-open 重复触发不互相覆盖）
    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        const file = (leaf?.view as any)?.file;
        if (file?.extension === 'pdf') {
          void this.getSidebar()?.refresh(file.path);
        }
      })
    );

    // ── 跨设备同步兜底（快通道）：同步副本被 Remotely Save / iCloud 拉回时，vault
    // 的 modify/create 事件会路过这里 —— 防抖 800ms 后拉取合并并重绘。注意 vault
    // 对 json 文件的事件受「检测所有文件扩展名」等设置影响，可能不触发 —— 那也没
    // 关系，打开 PDF（restore 拉合并）与手动命令是确定性兜底，这条只是更快。 ──
    let annSyncWatchTimer: number | null = null;
    const pendingAnnSyncPaths = new Set<string>();
    const annSyncWatch = (f: { path?: string } | null) => {
      const p = f?.path;
      if (typeof p !== 'string' || !this.annSync.isSyncFile(p)) return;
      // 多 PDF 并存时各自同步副本可能先后变更：按路径排队，不能用单个计时器互相覆盖
      pendingAnnSyncPaths.add(p);
      if (annSyncWatchTimer) window.clearTimeout(annSyncWatchTimer);
      annSyncWatchTimer = window.setTimeout(() => {
        annSyncWatchTimer = null;
        const batch = Array.from(pendingAnnSyncPaths);
        pendingAnnSyncPaths.clear();
        void (async () => {
          for (const syncPath of batch) {
            const pdfPath = await this.annSync.pdfPathOfSyncFile(syncPath);
            if (!pdfPath) continue;
            const local = await this.store.load(pdfPath);
            await this.annSync.pullMerge(pdfPath, this.store, local);
            // 只有「当前正在使用的 PDF」才动 DOM 与侧栏；后台书的同步副本变更
            // 若在这里 resync/refresh，会把 currentPagePath 和侧栏抢占到另一本书
            if (this.patcher.isCurrentPdfPath(pdfPath)) {
              this.patcher.resyncPdf(pdfPath);
              // 侧栏当前若展示的是别的书，也不要用后台书覆盖
              if (this.getSidebar()) void this.getSidebar()!.refresh(pdfPath);
              console.debug('[FleurPDF ann-sync] 当前 PDF 同步副本变更，已合并并重绘');
            }
          }
        })().catch(() => console.warn('[FleurPDF ann-sync] 副本事件合并失败（不影响本地批注）'));
      }, 800);
    };
    this.registerEvent(this.app.vault.on('modify', annSyncWatch));
    this.registerEvent(this.app.vault.on('create', annSyncWatch));

    // ── 便签跨设备同步（快通道）：vault 内 FleurPDF/data/notes/ 副本被同步拉回时，
    // 去抖后对当前正在看的 PDF 拉取合并并重绘（后台书不动 DOM，打开时自然再合并）。──
    let noteSyncWatchTimer: number | null = null;
    const pendingNoteSyncPaths = new Set<string>();
    const noteSyncWatch = (f: { path?: string } | null) => {
      const p = f?.path;
      if (typeof p !== 'string' || !this.noteSync.isSyncFile(p)) return;
      pendingNoteSyncPaths.add(p);
      if (noteSyncWatchTimer) window.clearTimeout(noteSyncWatchTimer);
      noteSyncWatchTimer = window.setTimeout(() => {
        noteSyncWatchTimer = null;
        const batch = Array.from(pendingNoteSyncPaths);
        pendingNoteSyncPaths.clear();
        void (async () => {
          for (const syncPath of batch) {
            const pdfPath = await this.noteSync.pdfPathOfSyncFile(syncPath);
            if (!pdfPath) continue;
            await this.noteLayer.handleExternalSyncChange(pdfPath);
          }
        })().catch(() => console.warn('[FleurPDF note-sync] 副本事件合并失败（不影响本地便签）'));
      }, 800);
    };
    this.registerEvent(this.app.vault.on('modify', noteSyncWatch));
    this.registerEvent(this.app.vault.on('create', noteSyncWatch));

    // 默认打开侧边栏
    // 问题根因：onLayoutReady 后 Obsidian 可能还在异步恢复工作区状态，
    // 如果此时就创建新叶子，之后状态恢复又会恢复旧叶子 → 两个
    // 解决方案：不主动创建叶子，只清理重复的叶子
    // 用户可通过 ribbon 图标 / 命令 / 打开 PDF 时自动出现
    let cleanupTimer: number | null = null;

    const deduplicate = () => {
      if (cleanupTimer) window.clearTimeout(cleanupTimer);
      cleanupTimer = window.setTimeout(() => {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR);
        if (leaves.length > 1) {
          for (let i = 1; i < leaves.length; i++) {
            leaves[i].detach();
          }
        }
      }, 1500);
    };

    // 监听 layout-change（工作区状态恢复完成后会触发，此时去重）
    this.registerEvent(
      this.app.workspace.on('layout-change', () => {
        deduplicate();
      })
    );

    // 打开 PDF 时激活侧边栏（受「默认打开侧边栏」开关控制）。
    // ⚠️ 该设置此前从未被消费（只在设置页读写），自动弹出实际无条件执行，
    // 关闭了照样弹 —— 死设置，现按设置项描述接线。
    // 关闭后仍可用 ribbon 图标 / 命令手动打开；已开着时下面的 refresh 照常工作。
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        if (file?.extension === 'pdf' && this.settings.sidebarDefaultOpen) {
          void this.activateSidebar();
        }
      })
    );

    // 延迟去重兜底（确保状态恢复完成后的叶子不重复）
    this.app.workspace.onLayoutReady(() => {
      deduplicate();
    });

    // 首次加载就同步一次移动端状态。
    // 桌面端走 else 分支：body class 不添加、<style> 不存在 —— 零影响；
    // 真机移动端则在插件加载完就把手写入口挂上，不必等用户进设置里拨开关。
    this.applyMobileMode();

    // 便签总开关同步（默认关 → 只走 detachAll/hide，桌面零影响）。
    this.applyNotesMode();
  }

  onunload() {
    this.fullscreen?.unmount();
    this.fullscreen = null;
    this.patcher?.uninstall();
    this.inkUI?.unmount();
    this.inkUI = null;
    this.inkEngine?.dispose();
    this.noteLayer?.destroy();
    document.body.style.removeProperty('--fleur-note-bg');
    document.body.style.removeProperty('--fleur-note-fg');
    document.body.style.removeProperty('--fleur-note-font-size');
    void this.inkDebug?.stop('插件卸载');
    this.inkDebug = null;
    void this.ocr.terminate();
    removeInkStyles();
  }

  /**
   * 同步左侧栏图标的显隐（设置项 / 命令 / 视图重建后都要调一次）。
   *
   * 用 class 而不是 detach()：`addRibbonIcon` 的自动清理只在插件卸载时生效，
   * 手动 detach 后如果用户又打开开关，就得自己重新 add 一次并重挂 click，
   * 徒增一条易错分支。加类只影响绘制，元素本身始终在册。
   */
  applyRibbonVisibility(): void {
    this.ribbonEl?.toggleClass('fleur-pdf-ribbon-hidden', this.settings.hideRibbonIcon === true);
  }

  /**
   * 同步「移动端 UI 是否生效」这一全局状态。
   *
   * 由 onload 与设置里的调试开关共同调用，是桌面零影响的唯一开关点：
   * 关闭时不仅不创建 UI，连 <style> 元素也会从文档里移除 —— 桌面端既不加载
   * 移动端样式，也不执行任何移动端事件逻辑。
   */
  applyMobileMode(): void {
    applyMobileBodyClass(this);
    if (isMobileUI(this)) {
      installInkStyles();
      if (!this.inkUI) {
        this.inkUI = new InkUI(this, this.inkEngine);
        this.inkUI.mount();
      }
    } else {
      this.inkUI?.unmount();
      this.inkUI = null;
      removeInkStyles();
    }
    // 胶囊刚被建掉 / 拆掉 —— 便签按钮的宿主变了，重新认领一次
    this.noteUI?.syncPlacement();
  }

  /**
   * 同步便签功能开关（设置页拨动后调用）。
   * 开 = 挂覆盖层 + 工具栏按钮出现；关 = 拆层藏钮（数据留在 sidecar，不删）。
   */
  applyNotesMode(): void {
    this.applyNoteStyle();
    if (this.settings.notesEnabled === true) {
      void this.noteLayer.sync();
      this.noteUI.syncPlacement();
      // 便签与便签同步都已开启：启动（或刚切换便签总开关）时回填本机全部既有便签，
      // 不要求逐本打开 PDF 才会在 vault 内生成同步副本。
      if (this.settings.noteCrossDeviceSync === true) {
        void this.noteLayer.syncAllLocalNotes();
      }
    } else {
      this.noteLayer.detachAll();
      this.noteUI.hide();
    }
  }

  /**
   * 便签外观设置 → body 级 CSS 变量（styles.css 里 .fleur-pdf-note 消费）。
   * 颜色与字号都只改自定义属性，已挂的便签元素无需重建即可生效；
   * 开关/卸载之外的任何路径都不会调用它 —— 便签关闭时这些变量无人引用，零影响。
   *
   * 字色不交给用户：按 WCAG 相对亮度选深墨或米白，保证任意底色都可读。
   */
  applyNoteStyle(): void {
    const raw = this.settings.noteColor ?? '#fef3a6';
    const hex = /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : '#fef3a6';
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    // 透明度与底色在这里合成：CSS 变量拿到 rgba，已挂的便签无需重建即时生效
    const bg = withAlpha(hex, this.settings.noteOpacity ?? 100);
    document.body.style.setProperty('--fleur-note-bg', bg);
    document.body.style.setProperty('--fleur-note-fg', lum < 0.55 ? '#f2ecd9' : '#4a3f12');
    const size = this.settings.noteFontSize ?? 15;
    document.body.style.setProperty('--fleur-note-font-size', `${size}px`);
  }

  async loadSettings() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // 迁移：旧的调试开关 mobileDebug（「在桌面端预览移动端形态」）已转正为
    // 正式功能开关 desktopInk（「桌面端手写批注」）。曾开启预览的用户无感升级。
    const legacyMobileDebug = (this.settings as unknown as Record<string, unknown>).mobileDebug;
    if (legacyMobileDebug === true && this.settings.desktopInk !== true) {
      this.settings.desktopInk = true;
    }
    // 迁移：早期版本只有单一的「自定义 Prompt」文本框（customPrompt: string），
    // 现已改为三个自定义槽（customPrompts: string[]，对应 custom-1/2/3）。
    // 把旧文本落进 1 号槽，并沿用旧版行为——写过自定义提示词的用户自动切到「自定义 1」，
    // 避免他们写好的内容被预设静默覆盖。
    const legacyCustomPrompt = (this.settings as unknown as Record<string, unknown>).customPrompt;
    const hasLegacyKey = typeof legacyCustomPrompt === 'string';
    if (hasLegacyKey && legacyCustomPrompt.trim()) {
      if (!Array.isArray(this.settings.customPrompts)) {
        this.settings.customPrompts = ['', '', ''];
      }
      if (!(this.settings.customPrompts[0] ?? '').trim()) {
        this.settings.customPrompts[0] = legacyCustomPrompt;
      }
      if (!saved || !('promptPreset' in saved)) {
        this.settings.promptPreset = 'custom-1';
      }
    }
    // 旧键（无论有没有内容）都不再需要，留着只会在 data.json 里堆积死字段
    if (hasLegacyKey) {
      delete (this.settings as unknown as Record<string, unknown>).customPrompt;
    }
    // 防止共享 DEFAULT_SETTINGS 的数组引用，并补齐长度
    const customArr: string[] = Array.isArray(this.settings.customPrompts)
      ? this.settings.customPrompts
      : ['', '', ''];
    this.settings.customPrompts = [customArr[0] ?? '', customArr[1] ?? '', customArr[2] ?? ''];
    // 兼容更旧的 'custom' 模式键 → custom-1
    if ((this.settings.promptPreset as string) === 'custom') {
      this.settings.promptPreset = 'custom-1';
    }
    let settingsChanged = false;
    // 1.9.8：高亮透明度默认 100% → 50%。旧版已把当时的默认值 100 写进 data.json，
    // 只改 DEFAULT_SETTINGS 对老用户不生效；按设置结构版本一次性迁移，
    // 迁移后用户再手动调回 100 不会被覆盖。
    if (Number(this.settings.settingsRevision ?? 0) < 1) {
      if (this.settings.highlightOpacity === undefined || this.settings.highlightOpacity === null) {
        this.settings.highlightOpacity = DEFAULT_SETTINGS.highlightOpacity;
      } else if (Number(this.settings.highlightOpacity) === 100) {
        this.settings.highlightOpacity = DEFAULT_HIGHLIGHT_OPACITY;
      }
      this.settings.settingsRevision = 1;
      settingsChanged = true;
    }
    // 1.9.8：DeepSeek 旧默认模型 deepseek-chat 改为 deepseek-flash。
    if (this.settings.aiProvider === 'deepseek' && (!this.settings.model || this.settings.model.trim() === 'deepseek-chat')) {
      this.settings.model = 'deepseek-flash';
      settingsChanged = true;
    }

    // API Key 存入系统钥匙串；磁盘上若还留有明文，在这里迁走并清掉。
    // 用户切到 data.json 模式时则反其道行之：文件即真相，不写钥匙串。
    this.secretStorageAvailable = secretStorageAvailable(this.app);
    const savedObj = (saved ?? null) as Record<string, unknown> | null;
    const savedHasPlainSecret = SECRET_FIELDS.some(
      (field) => typeof savedObj?.[field] === 'string' && String(savedObj[field]).length > 0,
    );
    const secrets = await hydrateSecrets(
      this.app,
      this.settings as unknown as Record<string, unknown>,
      savedObj,
      this.secretBackend,
    );
    // 系统钥匙串后端下，data.json 里不应残留任何明文：迁移成功，或钥匙串已持有
    // 但旧文件仍留有明文副本时，都立刻重写抹掉（后者此前会静默残留到下次保存）。
    if (secrets.migrated.length > 0 || (secrets.backend === 'system' && savedHasPlainSecret)) {
      const scrubbed = await scrubSecretsForPersistence(
        this.app,
        this.settings as unknown as Record<string, unknown>,
        this.secretBackend,
      );
      await this.saveData(scrubbed.persisted);
      if (secrets.migrated.length > 0) {
        new Notice('FleurPDF：API Key 已移入系统钥匙串，data.json 中不再保存明文');
      }
      if (scrubbed.failed.length > 0) {
        new Notice('FleurPDF：系统钥匙串写入失败，API Key 仍以明文保存在 data.json；请检查系统钥匙串权限后重新保存设置', 8000);
      }
    } else if (secrets.failed.length > 0) {
      new Notice('FleurPDF：系统钥匙串写入失败，API Key 仍以明文保存在 data.json；请检查系统钥匙串权限后重新保存设置', 8000);
    }
    if (secrets.backend === 'vault') {
      // 旧版 Obsidian 不支持 SecretStorage：仅当确实存有 Key 时明确告知当前为明文落盘
      if (!this.secretStorageAvailable && (this.settings.apiKey || this.settings.visionApiKey)) {
        new Notice('FleurPDF：当前 Obsidian 不支持系统钥匙串，API Key 将以明文保存在 data.json', 8000);
      }
    }
    if (settingsChanged) await this.saveSettings();
  }

  async saveSettings() {
    // 密钥只写系统钥匙串；写盘时从副本里抹掉（钥匙串不可用时保留明文，避免丢密钥）。
    // data.json 模式下原样落盘——明文正是用户的选择。
    const scrubbed = await scrubSecretsForPersistence(
      this.app,
      this.settings as unknown as Record<string, unknown>,
      this.secretBackend,
    );
    await this.saveData(scrubbed.persisted);
    if (scrubbed.failed.length > 0 && !this.secretPersistWarned) {
      this.secretPersistWarned = true;
      new Notice('FleurPDF：系统钥匙串写入失败，API Key 当前以明文保存在 data.json；请检查系统钥匙串后重新保存设置', 8000);
    }
  }

  /**
   * 批注气泡显隐（设置 → 标注设置「PDF 页内显示批注气泡」）。
   * body 级 CSS 开关：命中 .fleur-comment-bubble 直接 display:none，
   * 恢复流程照常创建/跳过气泡节点，开回来自动复现，无需重走恢复。
   * 桌面端与移动端共用同一个类。
   */
  applyBubbleVisibility(): void {
    document.body.toggleClass('fleur-pdf-hide-bubbles', this.settings.showCommentBubbles === false);
  }

  /**
   * 切换密钥保存位置并搬迁现有密钥。
   *
   * 搬入钥匙串逐字段校验；任何一步写不进去就回滚到原模式，
   * 宁可维持明文也不丢密钥。
   */
  async setSecretStorageMode(
    mode: 'system' | 'vault',
  ): Promise<{ ok: boolean; failed: string[] }> {
    const previous = this.settings.secretStorageMode;
    const target = resolveBackend(this.app, mode);

    this.settings.secretStorageMode = mode;
    const result = await migrateSecrets(
      this.app,
      this.settings as unknown as Record<string, unknown>,
      target,
    );

    if (!result.ok) {
      this.settings.secretStorageMode = previous;
      await this.saveSettings();
      return { ok: false, failed: [...result.failed] };
    }

    await this.saveSettings();
    return { ok: true, failed: [] };
  }

  getSidebar(): SidebarView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR)[0];
    const view = leaf?.view;
    // instanceof 守卫：叶子在 view 切换/卸载间隙时 leaf.view 可能是其它对象，
    // 直接强转会导致 file-open 等事件里 .refresh() 抛 "refresh is not a function"
    return view instanceof SidebarView ? view : null;
  }

  async activateSidebar() {
    const { workspace } = this.app;
    const existingLeaves = workspace.getLeavesOfType(VIEW_TYPE_SIDEBAR);

    // 优先使用已存在的叶子（可能是状态恢复的），只保留第一个，关闭多余的
    if (existingLeaves.length > 1) {
      for (let i = 1; i < existingLeaves.length; i++) {
        existingLeaves[i].detach();
      }
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    }

    let leaf = existingLeaves[0];

    // 如果没有叶子（首次使用），才创建新的
    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({ type: VIEW_TYPE_SIDEBAR, active: true });
        leaf = rightLeaf;
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
    }
  }

  generateId(): string {
    return Date.now().toString(36) + Math.random().toString(36).slice(2);
  }
}
