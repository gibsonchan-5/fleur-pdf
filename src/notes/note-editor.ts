// 移动端便签正文编辑面板：挂在 document.body 的固定底部输入层。
//
// 为什么不再让页内 textarea 直接打字：
//   Android WebView 真机平板实测：嵌在 pdf.js 页面 DOM 里的便签 textarea
//   输入正常，但软键盘退格删除明显发粘 / 漏删；同机型上 body 级弹窗里的
//   批注输入框（.fleur-comment-dialog-textarea）输入却完全顺畅。1.9.17 已试过
//   页内加固（关过渡 / 关拼写检查 / contain 隔离）仍无改善，说明问题出在
//   「输入框位于 PDF 页面子树内」本身。
//   于是移动端把正文编辑挪到 body 级面板：页内 textarea 只读展示，点按即
//   打开面板输入；内容实时回写便签数据并镜像回页内显示，关闭 / 点外部时落盘。
//   桌面端不经过本模块，页内直接编辑的行为保持不变。
//
// 这里用标准 DOM API（不依赖 Obsidian 的 createDiv 等原型扩展），便于无头
// 测试用最小 DOM 夹具驱动（scripts/test-note-editor.mjs）。

import { NOTE_EDITOR_CLASS, NOTE_EDITOR_SELECTOR } from './note-touch';

export interface NoteEditorCallbacks {
  /** 正文变化：调用方写回便签数据并镜像页内只读展示（不落盘）。 */
  onChange(noteId: string, value: string): void;
  /** 结束对某张便签的编辑（关闭 / 切换 / 退后台）：调用方落盘并处理延迟合并。 */
  onFlush(noteId: string): void;
  /** 键盘接管状态变化：true 接管左右键，false 归还（Obsidian PDF 视图漏判 TEXTAREA）。 */
  onKeyGuard(active: boolean): void;
}

const HIDDEN_CLS = 'is-hidden';
const TEXT_CLS = 'fleur-pdf-note-editor-text';

export class NoteEditorSheet {
  private root: HTMLDivElement | null = null;
  private ta: HTMLTextAreaElement | null = null;
  private noteId: string | null = null;
  private opened = false;

  constructor(private cb: NoteEditorCallbacks) {}

  /** 面板是否处于打开状态。 */
  get active(): boolean {
    return this.opened;
  }

  /** 正在编辑的便签 id（未打开为 null）。 */
  get editingNoteId(): string | null {
    return this.opened ? this.noteId : null;
  }

  /** 打开（或切换到）某张便签；同一张已打开时只重新聚焦。 */
  open(noteId: string, text: string): void {
    this.ensureDom();
    const ta = this.ta!;
    if (this.opened && this.noteId === noteId) {
      this.focusTextarea();
      this.cb.onKeyGuard(true);
      return;
    }
    if (this.opened && this.noteId) {
      // 切到另一张便签：先把上一张收尾（调用方按脏标记落盘），避免改动丢失
      const prev = this.noteId;
      this.noteId = null;
      this.cb.onKeyGuard(false);
      this.cb.onFlush(prev);
    }
    this.noteId = noteId;
    if (ta.value !== text) ta.value = text;
    if (!this.opened) {
      this.opened = true;
      this.root!.classList.remove(HIDDEN_CLS);
      document.addEventListener('pointerdown', this.onDocPointerDown, true);
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.focusTextarea();
    this.cb.onKeyGuard(true);
  }

  /** 关闭面板；flush=false 用于便签被删除（丢弃未落盘的改动）。 */
  close(flush = true): void {
    if (!this.opened) return;
    const id = this.noteId;
    this.opened = false;
    this.noteId = null;
    this.root?.classList.add(HIDDEN_CLS);
    document.removeEventListener('pointerdown', this.onDocPointerDown, true);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    try {
      this.ta?.blur();
    } catch {
      /* 测试夹具 / 已卸载节点忽略 */
    }
    this.cb.onKeyGuard(false);
    if (flush && id) this.cb.onFlush(id);
  }

  /** 插件卸载：收尾并把面板 DOM 从 body 摘掉。 */
  destroy(): void {
    this.close(true);
    try {
      this.root?.remove();
    } catch {
      this.root?.parentNode?.removeChild(this.root);
    }
    this.root = null;
    this.ta = null;
  }

  /* ------------------------------ 内部 ------------------------------ */

  private ensureDom(): void {
    if (this.root) return;
    const root = document.createElement('div');
    root.className = `${NOTE_EDITOR_CLASS} ${HIDDEN_CLS}`;

    const head = document.createElement('div');
    head.className = 'fleur-pdf-note-editor-head';
    const title = document.createElement('div');
    title.className = 'fleur-pdf-note-editor-title';
    title.textContent = '编辑便签';
    const done = document.createElement('div');
    done.className = 'fleur-pdf-note-editor-done';
    done.textContent = '完成';
    done.setAttribute('role', 'button');
    done.setAttribute('tabindex', '0');
    const onDone = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      this.close(true);
    };
    done.addEventListener('click', onDone);
    done.addEventListener('keydown', (e) => {
      const key = (e as KeyboardEvent).key;
      if (key === 'Enter' || key === ' ') onDone(e);
    });
    head.appendChild(title);
    head.appendChild(done);

    const ta = document.createElement('textarea');
    ta.className = TEXT_CLS;
    ta.placeholder = '写点什么…';
    ta.setAttribute('spellcheck', 'false');
    ta.setAttribute('autocapitalize', 'off');
    ta.setAttribute('autocorrect', 'off');
    ta.setAttribute('enterkeyhint', 'enter');
    ta.setAttribute('rows', '4');
    ta.addEventListener('input', () => {
      if (!this.opened || !this.noteId) return;
      this.cb.onChange(this.noteId, ta.value);
    });
    ta.addEventListener('keydown', (e) => {
      const key = (e as KeyboardEvent).key;
      if (key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      }
    });
    // 面板内指针事件不再冒泡给 Obsidian / pdf.js（document 捕获层的监听另由
    // overlay-engine 用 isNoteEditorTarget 放行）
    for (const type of ['pointerdown', 'mousedown', 'touchstart']) {
      root.addEventListener(type, (e) => e.stopPropagation());
    }

    root.appendChild(head);
    root.appendChild(ta);
    document.body.appendChild(root);
    this.root = root;
    this.ta = ta;
  }

  private focusTextarea(): void {
    const ta = this.ta;
    if (!ta) return;
    try {
      ta.focus({ preventScroll: true });
    } catch {
      ta.focus();
    }
  }

  /** 点面板外关闭（页内便签正文除外：交给它的 focus / click 切到对应便签，避免先关再开）。 */
  private onDocPointerDown = (e: PointerEvent): void => {
    if (!this.opened) return;
    const t = e.target as Element | null;
    if (!t || typeof t.closest !== 'function') return;
    if (t.closest(NOTE_EDITOR_SELECTOR)) return;
    if (t.closest('.fleur-pdf-note-text')) return;
    this.close(true);
  };

  /** 应用退后台：先把改动落盘（面板保持打开，回来可继续输入）。 */
  private onVisibilityChange = (): void => {
    if (document.hidden && this.opened && this.noteId) this.cb.onFlush(this.noteId);
  };
}
