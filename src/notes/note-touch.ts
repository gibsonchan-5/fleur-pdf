// 手写模式下便签的触屏可交互控件判定。
//
// 背景：手写模式（body.fleur-pdf-ink-active）下便签默认对 pen / touch 让位，
// 笔迹与手指滚动可以穿过便签；但便签的「折叠 / 展开」「删除」是显式点击控件，
// 移动端没有鼠标，若也被一律让位，折叠便签就永远展不开。这里把这两颗控件
// 单列为「触屏可点」，由 overlay-engine 跳过滚动手势拦截、note-layer 放行 click；
// 控件以外的便签区域（顶栏拖拽、正文输入、把手缩放）仍按原规则让位给手写。

/** 手写模式下手指仍可点按的便签控件选择器（折叠 / 删除）。 */
export const NOTE_TOUCH_CONTROLS = '.fleur-pdf-note-fold, .fleur-pdf-note-del';

/** 移动端便签编辑面板（body 级固定输入层，见 note-editor.ts）根节点的类名 / 选择器。 */
export const NOTE_EDITOR_CLASS = 'fleur-pdf-note-editor';
export const NOTE_EDITOR_SELECTOR = `.${NOTE_EDITOR_CLASS}`;

/** 事件目标（或其祖先）是否落在移动端便签编辑面板内。 */
export function isNoteEditorTarget(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest(NOTE_EDITOR_SELECTOR) !== null;
}

/** 事件目标（或其祖先）是否落在便签的触屏可点控件上。 */
export function isNoteTouchControl(target: EventTarget | null): boolean {
  const el = target as Element | null;
  if (!el || typeof el.closest !== 'function') return false;
  return el.closest(NOTE_TOUCH_CONTROLS) !== null;
}

/**
 * 便签交互是否应让位给手写引擎。
 *
 * - 非手写模式 / 鼠标：不让位（正常操作）。
 * - 手写模式 + 非鼠标：默认让位；但显式控件（折叠 / 删除）的手指点击必须放行。
 *   click 事件在 iOS 等环境没有 pointerType，因此按事件目标判定，不能靠
 *   pointerType === 'touch' 区分（否则 iOS 上仍点不动）。
 * - 触控笔（pointerType === 'pen'）在控件上也仍让位：笔迹可穿过便签，避免笔尖误触。
 */
export function noteInteractionYieldsToInk(
  inkActive: boolean,
  pointerType: string | undefined,
  target?: EventTarget | null,
): boolean {
  if (!inkActive) return false;
  if (pointerType === 'mouse') return false;
  if (pointerType !== 'pen' && isNoteTouchControl(target ?? null)) return false;
  return true;
}
