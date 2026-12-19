/**
 * AI 对话浮动面板 — 打开即自解释，支持多轮追问
 * 直接浮在 PDF 上方，可拖拽移动、可调整尺寸
 */
import { Notice, MarkdownRenderer } from 'obsidian';
import type FleurPDFPlugin from './main';
import type { AIAnnotationAnchor } from './patcher';
import { AIService } from './ai-service';
import { resolveSystemPrompt, resolveAskHint } from './ai-prompts';

/** Create an SVG element (SVG tags aren't in HTMLElementTagNameMap, so createElementNS is required) */
function createSvgEl(parent: Node, tag: string, attrs?: Record<string, string>): SVGElement {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
  }
  parent.appendChild(el);
  return el;
}

/** 创建发送图标 SVG */
function createSendIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '18', height: '18', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'line', { x1: '22', y1: '2', x2: '11', y2: '13' });
  createSvgEl(svg, 'polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
}

/** 创建停止图标 SVG */
function createStopIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '18', height: '18', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'rect', { x: '6', y: '6', width: '12', height: '12', rx: '1' });
}

/** 创建复制图标 SVG */
function createCopyIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '14', height: '14', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'rect', { x: '9', y: '9', width: '13', height: '13', rx: '2', ry: '2' });
  createSvgEl(svg, 'path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
}

/** 创建重新生成图标 SVG */
function createRegenIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '14', height: '14', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'polyline', { points: '23 4 23 10 17 10' });
  createSvgEl(svg, 'polyline', { points: '1 20 1 14 7 14' });
  createSvgEl(svg, 'path', { d: 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' });
}

/** 创建保存笔记图标 SVG */
function createSaveIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '14', height: '14', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z' });
  createSvgEl(svg, 'polyline', { points: '17 21 17 13 7 13 7 21' });
  createSvgEl(svg, 'polyline', { points: '7 3 7 8 15 8' });
}

/** 创建「写入批注」图标 SVG（气泡 + 加号） */
function createAnnotateIcon(container: Node): void {
  const svg = createSvgEl(container, 'svg', {
    width: '14', height: '14', viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor',
    'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'
  });
  createSvgEl(svg, 'path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' });
  createSvgEl(svg, 'line', { x1: '12', y1: '7', x2: '12', y2: '13' });
  createSvgEl(svg, 'line', { x1: '9', y1: '10', x2: '15', y2: '10' });
}

/**
 * 把内部生成的转义 Markdown 片段挂到 DOM。
 * ⚠️ 输入只能来自 renderStreamingMarkdown（已对用户/AI 文本做 HTML 实体转义），
 * 不要传入任何未经转义的原始 HTML；DOMParser 本身不做消毒。
 */
function mountStreamingFragment(el: HTMLElement, html: string): void {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  el.empty();
  while (doc.body.firstChild) {
    el.appendChild(doc.body.firstChild);
  }
}

/**
 * 去除 AI 输出中的远程图片与 vault 嵌入，再交给 Obsidian 渲染器。
 * AI 回答属于外部不可信内容：`![](https://…)` 或 `![[…]]` 在渲染时会自动
 * 触发外链请求 / 读取本地嵌入，这里降级为纯文本，避免隐式外发与追踪。
 */
function stripRemoteMediaMarkdown(md: string): string {
  return md
    .replace(/!\[([^\]]*)\]\(\s*(?:https?:)?\/\/[^)]*\)/gi, '$1')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/<\/?(?:img|iframe|video|audio|source|embed|object|link|meta|style|script)\b[^>]*>/gi, '')
    .replace(/^[ \t]*\[[^\]]+\]:\s*<?(?:https?:)?\/\/\S+>?.*$/gim, '');
}

export class AIChatPanel {
  private panelEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private followUpInput: HTMLTextAreaElement | null = null;
  private sendBtn: HTMLButtonElement | null = null;
  private clickOutsideHandler: ((e: MouseEvent) => void) | null = null;

  private chatHistory: { role: string; content: unknown }[] = [];
  private rawMarkdown = '';
  private initialSent = false;
  /** 最后一轮 AI 回答的 DOM 引用（用于"重新生成"） */
  private lastResponseEl: HTMLElement | null = null;
  private lastActionsEl: HTMLElement | null = null;

  // ─── 流式中断 ───
  private abortController: AbortController | null = null;
  private isStreaming = false;

  // ─── 拖拽 & 缩放状态 ───
  private isDragging = false;
  private dragOffsetX = 0;
  private dragOffsetY = 0;
  private isResizing = false;

  // ─── 位置记忆 ───
  private static readonly POS_KEY = 'fleur-pdf-ai-panel-pos';
  private static getSavedPos(plugin: FleurPDFPlugin): { left: number; top: number } | null {
    try {
      const pos = plugin.settings.aiPanelPos;
      if (!pos) return null;
      if (typeof pos.left === 'number' && typeof pos.top === 'number' &&
          pos.left >= 0 && pos.left < window.innerWidth - 100 &&
          pos.top >= 0 && pos.top < window.innerHeight - 100) {
        return { left: pos.left, top: pos.top };
      }
    } catch { /* ignore */ }
    return null;
  }
  private static savePos(plugin: FleurPDFPlugin, left: number, top: number) {
    try {
      plugin.settings.aiPanelPos = { left, top };
      void plugin.saveSettings();
    } catch { /* ignore */ }
  }

  constructor(
    private plugin: FleurPDFPlugin,
    private selectedText: string,
    private mode: 'explain' | 'translate' | 'image' = 'explain',
    /** image 模式的截图（PNG dataURL），作为首轮消息的多模态附件。 */
    private imageDataUrl?: string,
    /** 打开面板时的选区快照，供「写入批注」延迟落点（此时选区已塌缩） */
    private anchor?: AIAnnotationAnchor
  ) {}

  open(anchorX?: number, anchorY?: number) {
    if (this.panelEl) this.close();
    this.buildPanel(anchorX, anchorY);
    window.requestAnimationFrame(() => { void this.sendInitial(); });
  }

  close() {
    // 如果有正在进行的流式请求，先中断
    this.abortStream();
    if (this.clickOutsideHandler) {
      document.removeEventListener('mousedown', this.clickOutsideHandler);
      this.clickOutsideHandler = null;
    }
    if (this.panelEl) {
      this.panelEl.remove();
      this.panelEl = null;
    }
  }

  /** 中断当前流式请求 */
  private abortStream() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.isStreaming) {
      this.isStreaming = false;
      this.updateSendButton();
    }
  }

  // ─── 构建面板 ───

  private buildPanel(anchorX?: number, anchorY?: number) {
    this.panelEl = document.body.createDiv();
    this.panelEl.addClass('fleur-ai-panel');

    // 定位：已保存位置 > 鼠标坐标 > CSS 默认
    const saved = AIChatPanel.getSavedPos(this.plugin);
    if (saved) {
      this.panelEl.setCssStyles({ right: '', left: saved.left + 'px', top: saved.top + 'px' });
    } else if (anchorX !== undefined && anchorY !== undefined) {
      const panelWidth = 440;
      const panelHeight = 560;
      const left = anchorX + panelWidth + 20 < window.innerWidth
        ? anchorX + 20
        : Math.max(20, anchorX - panelWidth - 20);
      const top = anchorY + panelHeight + 20 < window.innerHeight
        ? anchorY + 20
        : Math.max(20, anchorY - panelHeight - 20);
      this.panelEl.setCssStyles({ right: '', left: left + 'px', top: top + 'px' });
    }

    // 点击外部关闭
    this.clickOutsideHandler = (e: MouseEvent) => {
      if (this.panelEl && !this.panelEl.contains(e.target as Node)) {
        this.close();
      }
    };
    window.setTimeout(() => document.addEventListener('mousedown', this.clickOutsideHandler!), 50);

    // ─ 标题栏（拖拽手柄） ──
    const header = this.panelEl.createDiv();
    header.addClass('fleur-ai-header');
    header.addEventListener('mousedown', (e) => this.onDragStart(e));

    const title = header.createSpan();
    title.addClass('fleur-ai-title');
    title.setText(this.mode === 'image' ? '图片解读' : '阅读助手');

    const closeBtn = header.createEl('button');
    closeBtn.addClass('fleur-ai-close-btn');
    closeBtn.setText('×');
    closeBtn.addEventListener('click', () => this.close());

    // ── 内容区（唯一滚动区） ──
    this.bodyEl = this.panelEl.createDiv();
    this.bodyEl.addClass('fleur-ai-body');

    // ── 底部输入区 ──
    const footer = this.panelEl.createDiv();
    footer.addClass('fleur-ai-footer');

    this.followUpInput = footer.createEl('textarea');
    this.followUpInput.addClass('fleur-ai-input');
    this.followUpInput.placeholder = this.mode === 'image' ? '针对这张图继续追问…' : '继续追问…';
    this.followUpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        void this.sendFollowUp();
      }
    });

    this.sendBtn = footer.createEl('button');
    this.sendBtn.addClass('fleur-ai-send-btn');
    createSendIcon(this.sendBtn);
    this.sendBtn.addEventListener('click', () => this.onSendOrAbort());

    // ── 右下角尺寸调整手柄 ──
    const resizeHandle = this.panelEl.createDiv();
    resizeHandle.addClass('fleur-ai-resize-handle');
    resizeHandle.addEventListener('mousedown', (e) => this.onResizeStart(e));
  }

  // ─── 拖拽移动 ───

  private onDragStart(e: MouseEvent) {
    // 点击关闭按钮时不触发拖拽
    const target = e.target as HTMLElement;
    if (target.closest('button')) return;

    this.isDragging = true;
    const rect = this.panelEl!.getBoundingClientRect();
    this.dragOffsetX = e.clientX - rect.left;
    this.dragOffsetY = e.clientY - rect.top;

    this.panelEl!.setCssStyles({ right: '', left: rect.left + 'px', top: rect.top + 'px' });

    const onDragMove = (ev: MouseEvent) => {
      if (!this.isDragging) return;
      this.panelEl!.setCssStyles({ left: (ev.clientX - this.dragOffsetX) + 'px', top: (ev.clientY - this.dragOffsetY) + 'px' });
    };
    const onDragEnd = () => {
      this.isDragging = false;
      document.removeEventListener('mousemove', onDragMove);
      document.removeEventListener('mouseup', onDragEnd);
      if (this.panelEl) {
        const rect = this.panelEl.getBoundingClientRect();
        void AIChatPanel.savePos(this.plugin, rect.left, rect.top);
      }
    };
    document.addEventListener('mousemove', onDragMove);
    document.addEventListener('mouseup', onDragEnd);
  }

  // ─── 尺寸调整 ───

  private onResizeStart(e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.isResizing = true;

    const rect = this.panelEl!.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const startWidth = rect.width;
    const startHeight = rect.height;

    const onResizeMove = (ev: MouseEvent) => {
      if (!this.isResizing) return;
      const newWidth = Math.max(320, startWidth + (ev.clientX - startX));
      const newHeight = Math.max(300, startHeight + (ev.clientY - startY));
      this.panelEl!.setCssStyles({ width: newWidth + 'px', height: newHeight + 'px' });
    };
    const onResizeEnd = () => {
      this.isResizing = false;
      document.removeEventListener('mousemove', onResizeMove);
      document.removeEventListener('mouseup', onResizeEnd);
      if (this.panelEl) {
        const rect = this.panelEl.getBoundingClientRect();
        AIChatPanel.savePos(this.plugin, rect.left, rect.top);
      }
    };
    document.addEventListener('mousemove', onResizeMove);
    document.addEventListener('mouseup', onResizeEnd);
  }

  // ─── 对话逻辑 ───

  private async sendInitial() {
    if (this.initialSent) return;
    this.initialSent = true;

    let systemPrompt: string;
    let userMessage: unknown;

    if (this.mode === 'image') {
      // 图片解读模式：走视觉端点（未配置时 ai-service 给出明确提示）
      systemPrompt = '你是一位专业的图像分析助手。用户会提供 PDF 截图，请准确理解图片内容后回答问题；涉及文字时如实转述，不要编造。回答使用中文、Markdown 格式。';
      userMessage = [
        { type: 'text', text: '请解读这张截图：概括内容要点；若有文字请一并列出。' },
        { type: 'image_url', image_url: { url: this.imageDataUrl } },
      ];
      // 首轮消息上方先展示截图本体（对话上下文可视）
      if (this.bodyEl && this.imageDataUrl) {
        const shot = this.bodyEl.createDiv('fleur-ai-image-attach');
        const img = shot.createEl('img');
        img.src = this.imageDataUrl;
        img.alt = '截图';
      }
    } else if (this.mode === 'translate') {
      // 翻译模式：专用角色，保持独立，不跟随「提示词模式」设置
      systemPrompt = '你是一位专业的翻译助手。请将用户提供的文本翻译成中文，保持原文的语义和风格。如果原文已经是中文，则翻译成英文。回答时只给出翻译结果，不需要额外解释。';
      userMessage = `请翻译以下内容：\n\n「${this.selectedText}」`;
    } else {
      // 解释模式：跟随设置里选的「提示词模式」，但作为对话场景不设字数限制
      systemPrompt = resolveSystemPrompt(
        this.plugin.settings.promptPreset,
        this.plugin.settings.customPrompts
      );
      systemPrompt += '回答时使用 Markdown 格式，标题用 ## 或 ###，重点加粗。';
      const hint = resolveAskHint(this.plugin.settings.promptPreset);
      userMessage = `以下是我从文档中选中的内容：\n\n「${this.selectedText}」\n\n${hint}`;
    }

    this.chatHistory = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMessage }
    ];

    await this.doStream();
  }

  private async sendFollowUp() {
    const question = this.followUpInput?.value.trim();
    if (!question) return;

    this.followUpInput!.disabled = true;
    this.followUpInput!.value = '';

    // 用户问题气泡（右对齐，区分 AI 回答）
    const userBubble = this.bodyEl!.createDiv();
    userBubble.addClass('fleur-ai-user-bubble');
    userBubble.setText(question);

    this.chatHistory.push({ role: 'user', content: question });
    await this.doStream();

    this.followUpInput!.disabled = false;
    this.followUpInput!.focus();
  }

  /** 发送或中断按钮点击处理 */
  private onSendOrAbort() {
    if (this.isStreaming) {
      this.abortStream();
    } else {
      void this.sendFollowUp();
    }
  }

  /** 更新发送按钮状态（发送/停止图标切换） */
  private updateSendButton() {
    if (!this.sendBtn) return;
    this.sendBtn.empty();
    if (this.isStreaming) {
      createStopIcon(this.sendBtn);
    } else {
      createSendIcon(this.sendBtn);
    }
  }

  /** 执行一次流式请求，在 body 中追加一轮对话 */
  private async doStream() {
    this.rawMarkdown = '';
    this.isStreaming = true;
    const controller = new AbortController();
    this.abortController = controller;
    this.updateSendButton();

    // 每轮对话的容器
    const turnContainer = this.bodyEl!.createDiv();
    turnContainer.addClass('fleur-ai-turn');

    // 加载提示
    const loading = turnContainer.createDiv();
    loading.addClass('fleur-ai-loading');
    loading.setText('正在分析…');

    // AI 回答区
    const responseEl = turnContainer.createDiv();
    responseEl.addClass('fleur-ai-response');

    // 操作按钮区
    const actionsEl = turnContainer.createDiv();
    actionsEl.addClass('fleur-ai-actions');

    // 开始流式请求
    const aiService = new AIService(this.plugin);
    const messages = this.chatHistory.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: m.content
    }));

    loading.addClass('is-hidden');
    responseEl.addClass('is-visible');

    // 流式过程中 onChunk 回调
    const onChunk = (chunk: string) => {
      this.rawMarkdown += chunk;
      mountStreamingFragment(responseEl, this.renderStreamingMarkdown(this.rawMarkdown));
      this.scrollToBottom();
    };
    // 流式结束后统一处理
    const onStreamEnd = async (aborted: boolean, errorMsg?: string) => {
      this.isStreaming = false;
      this.abortController = null;
      this.updateSendButton();

      if (errorMsg && !aborted) {
        responseEl.setText(`请求出错：${errorMsg}`);
        responseEl.addClass('error');
      } else if (this.rawMarkdown) {
        // 有内容（正常完成或被中断），完整渲染
        this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
        responseEl.empty();
        const sourceFile = this.plugin.app.workspace.getActiveFile();
        await MarkdownRenderer.renderMarkdown(
          stripRemoteMediaMarkdown(this.rawMarkdown),
          responseEl,
          sourceFile?.path ?? '',
          this.plugin
        );
        this.lastResponseEl = responseEl;
        this.lastActionsEl = actionsEl;
        this.buildActions(actionsEl);
      } else if (!aborted) {
        responseEl.setText('未能获取回复，请检查 API 配置。');
        responseEl.addClass('muted');
      }

      this.scrollToBottom();
      this.followUpInput!.disabled = false;
      this.followUpInput!.focus();
    };

    await aiService.streamChat(
      messages,
      onChunk,
      () => { void onStreamEnd(false); },
      (error) => { void onStreamEnd(false, error); },
      controller.signal,
      { vision: this.mode === 'image' }
    );

    // 如果 streamChat 返回后信号已中止（中断时 onDone/onError 均不激发）
    if (controller.signal.aborted) {
      await onStreamEnd(true);
    }
  }

  private scrollToBottom() {
    if (this.bodyEl) {
      window.requestAnimationFrame(() => {
        this.bodyEl!.scrollTop = this.bodyEl!.scrollHeight;
      });
    }
  }

  // ─── 操作按钮 ──

  private buildActions(container: HTMLElement) {
    container.addClass('fleur-ai-actions');

    // 复制
    const copyBtn = container.createEl('button');
    copyBtn.addClass('fleur-ai-action-btn');
    copyBtn.title = '复制回答';
    createCopyIcon(copyBtn);
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard.writeText(this.rawMarkdown)
        .then(() => new Notice('已复制'))
        .catch(() => new Notice('复制失败'));
    });

    // 重新生成
    const regenBtn = container.createEl('button');
    regenBtn.addClass('fleur-ai-action-btn');
    regenBtn.title = '重新生成';
    createRegenIcon(regenBtn);
    regenBtn.addEventListener('click', () => { void this.regenerate(); });

    // AI 详解：仅翻译模式（对齐 fleur-epub / FleurDict 翻译窗）——对原句做多维度讲解
    if (this.mode === 'translate' && this.selectedText) {
      const detailBtn = container.createEl('button');
      detailBtn.addClass('fleur-ai-action-btn', 'fleur-ai-detail-btn');
      detailBtn.title = '对原句进行语法、词汇、用法的详细讲解';
      detailBtn.setText('✨ AI 详解');
      detailBtn.addEventListener('click', () => {
        if (this.isStreaming) return;
        const question = `请对以下句子进行详细讲解：语法结构分析、关键词汇用法、需要注意的语言点，并给出类似结构的例句。\n\n「${this.selectedText}」`;
        // 气泡只显示短标签（原句已在面板顶部展示），完整提示词仅进 chatHistory
        const userBubble = this.bodyEl!.createDiv();
        userBubble.addClass('fleur-ai-user-bubble');
        userBubble.setText('✨ AI 详解');
        this.chatHistory.push({ role: 'user', content: question });
        void this.doStream();
      });
    }

    // 写入批注：与 FleurEPUB 对齐——把本轮回答写为顶部选段的高亮批注。
    // 仅在有选区快照时出现（截图取字模式没有可锚定的正文选区）。
    if (this.anchor) {
      const annotateBtn = container.createEl('button');
      annotateBtn.addClass('fleur-ai-action-btn');
      annotateBtn.title = '写入批注';
      createAnnotateIcon(annotateBtn);
      annotateBtn.addEventListener('click', () => {
        if (!this.rawMarkdown) { new Notice('还没有可写入的内容'); return; }
        const anchor = this.anchor!;
        void this.plugin.patcher.writeAIAnnotation(anchor, this.rawMarkdown)
          .then((ok) => { if (ok) new Notice('已写入批注'); })
          .catch(() => new Notice('写入批注失败'));
      });
    }

    // 保存笔记
    const saveBtn = container.createEl('button');
    saveBtn.addClass('fleur-ai-action-btn');
    saveBtn.title = '保存笔记';
    createSaveIcon(saveBtn);
    saveBtn.addEventListener('click', () => { void this.saveNote(); });
  }

  /** 重新生成最后一轮 AI 回答 */
  private async regenerate() {
    if (!this.lastResponseEl || !this.lastActionsEl) return;

    this.rawMarkdown = '';
    this.lastResponseEl.empty();
    this.lastActionsEl.empty();
    this.lastActionsEl.addClass('is-hidden');

    // 移除对话历史中最后一条 assistant 消息
    const lastAssistantIndex = this.chatHistory.map(m => m.role).lastIndexOf('assistant');
    if (lastAssistantIndex !== -1) {
      this.chatHistory.splice(lastAssistantIndex, 1);
    }

    const responseEl = this.lastResponseEl;
    const actionsEl = this.lastActionsEl;

    responseEl.removeClass('is-hidden');
    const aiService = new AIService(this.plugin);
    const messages = this.chatHistory.map(m => ({
      role: m.role as 'system' | 'user' | 'assistant',
      content: m.content
    }));

    await aiService.streamChat(
      messages,
      (chunk) => {
        this.rawMarkdown += chunk;
        mountStreamingFragment(responseEl, this.renderStreamingMarkdown(this.rawMarkdown));
        this.scrollToBottom();
      },
      () => { void (async () => {
        if (this.rawMarkdown === '') {
          responseEl.setText('未能获取回复，请检查 API 配置。');
          responseEl.addClass('muted');
        } else {
          this.chatHistory.push({ role: 'assistant', content: this.rawMarkdown });
          responseEl.empty();
          const sourceFile = this.plugin.app.workspace.getActiveFile();
          await MarkdownRenderer.renderMarkdown(
            stripRemoteMediaMarkdown(this.rawMarkdown),
            responseEl,
            sourceFile?.path ?? '',
            this.plugin
          );
          this.buildActions(actionsEl);
        }
        this.scrollToBottom();
      })(); },
      (error) => {
        responseEl.setText(`请求出错：${error}`);
        responseEl.addClass('error');
      }
    );
  }

  // ─── 流式 Markdown 实时渲染 ───

  /** 轻量级 Markdown → HTML 转换器（流式过程中使用） */
  private renderStreamingMarkdown(md: string): string {
    // 转义 HTML
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // 行内格式
    const inline = (s: string): string => {
      let out = esc(s);
      // 加粗 **text**
      out = out.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      // 斜体 *text*
      out = out.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, '<em>$1</em>');
      // 行内代码 `code`
      out = out.replace(/`([^`]+)`/g, '<code style="background:var(--background-secondary);padding:1px 5px;border-radius:3px;font-size:0.9em;">$1</code>');
      return out;
    };

    const lines = md.split('\n');
    const html: string[] = [];
    let inList = false;
    let inBlockquote = false;
    let paragraphLines: string[] = [];

    const flushParagraph = () => {
      if (paragraphLines.length > 0) {
        html.push(`<p style="margin:0.4em 0;">${inline(paragraphLines.join(' '))}</p>`);
        paragraphLines = [];
      }
    };
    const flushList = () => {
      if (inList) { html.push('</ul>'); inList = false; }
    };
    const flushBlockquote = () => {
      if (inBlockquote) { html.push('</blockquote>'); inBlockquote = false; }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trimStart();

      // 空行 → 段落结束
      if (trimmed === '') {
        flushParagraph();
        continue;
      }

      // 标题 ## / ###
      const headingMatch = trimmed.match(/^(#{2,4})\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        flushList();
        flushBlockquote();
        const level = headingMatch[1].length;
        const margin = level <= 2 ? '1em 0 0.4em' : '0.8em 0 0.3em';
        const size = level <= 2 ? '1.15em' : '1em';
        html.push(`<h${level} style="margin:${margin};font-size:${size};font-weight:600;line-height:1.4;">${inline(headingMatch[2])}</h${level}>`);
        continue;
      }

      // 引用块 >
      if (trimmed.startsWith('> ')) {
        flushParagraph();
        flushList();
        if (!inBlockquote) {
          html.push('<blockquote style="margin:0.5em 0;padding:4px 12px;border-left:3px solid var(--background-modifier-border);color:var(--text-muted);font-size:0.95em;">');
          inBlockquote = true;
        }
        html.push(`<p style="margin:0.2em 0;">${inline(trimmed.slice(2))}</p>`);
        continue;
      } else if (inBlockquote) {
        flushBlockquote();
      }

      // 列表项 - / * / 数字列表
      const listMatch = trimmed.match(/^[-*]\s+(.+)$/);
      const numListMatch = trimmed.match(/^\d+[.、]\s*(.+)$/);
      if (listMatch || numListMatch) {
        flushParagraph();
        flushBlockquote();
        if (!inList) { html.push('<ul style="margin:0.4em 0;padding-left:1.4em;">'); inList = true; }
        const content = (listMatch ? listMatch[1] : numListMatch![1]);
        html.push(`<li style="margin:0.15em 0;line-height:1.6;">${inline(content)}</li>`);
        continue;
      } else if (inList) {
        flushList();
      }

      // 普通段落文本
      paragraphLines.push(trimmed);
    }

    flushParagraph();
    flushList();
    flushBlockquote();

    return html.join('\n');
  }

  // ─── 保存笔记 ───

  private async saveNote() {
    if (!this.rawMarkdown) return;
    const file = this.plugin.app.workspace.getActiveFile();
    if (!file) { new Notice('请先打开 PDF 文件'); return; }

    // 导出位置跟随设置里的便签文件夹（默认 FleurPDF）；设为根目录时直接落在 vault 根
    const folder = (this.plugin.settings.noteFolder ?? '').trim().replace(/^\/+|\/+$/g, '');
    if (folder && !this.plugin.app.vault.getAbstractFileByPath(folder)) {
      await this.plugin.app.vault.createFolder(folder);
    }

    // 每次保存生成唯一文件名（带时间戳），允许多次保存
    const time = new Date().toLocaleString('zh-CN').replace(/[/: ]/g, '-').replace(/,/g, '');
    const noteName = `${file.basename} AI笔记 ${time}`;
    const notePath = folder ? `${folder}/${noteName}.md` : `${noteName}.md`;

    const noteContent = `> 导出时间：${new Date().toLocaleString('zh-CN')}

**选中文本**：
> ${this.selectedText}

**AI 回答**：

${this.rawMarkdown}
`;

    await this.plugin.app.vault.create(notePath, noteContent);
    new Notice('已保存笔记');
  }
}
