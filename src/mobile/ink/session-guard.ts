// 手写会话与 PDF 视图的生命周期绑定（纯函数模块，不依赖 DOM / obsidian）。
//
// 背景：手写模式的覆盖层监听挂在 document capture 上，body 上还有
// fleur-pdf-ink-active 触控接管类。会话如果不随「离开 PDF / PDF 视图销毁」结束，
// 会留下两类实测问题：
//   ① 切到笔记 / 其他页面后，overlay 仍把那里的手指触摸当成 PDF 滚动手势吞掉，
//      新页面无法滚动；
//   ② 移动端从 PDF 打开 epub（同一窗格内卸载旧 PDF 视图并重建）再切回 PDF 后，
//      overlay 仍挂在已销毁的旧 viewer 上、body 类也没摘：新 PDF 的原生滚动被
//      touch-action:none 禁掉，引擎又找不到新页面的 surface → 手指完全滚不动。
//
// 判定语义（保守，只结束确实已经离开该 PDF 的会话）：
//   · 会话绑定的 viewer 根节点已脱离文档（视图被卸载 / 重建）→ 结束；
//   · file-open 携带的新文件不是会话绑定的那个 PDF → 结束；
//   · 焦点落在侧边栏叶子（批注列表 / 文件列表等）→ 保留（用户只是把焦点挪开）；
//   · 活动主区视图已不是会话绑定的那个 PDF 视图对象 → 结束；
//   · 瞬态取不到活动叶子 → 不据此结束（等下一个事件再判）。

export interface InkSessionGuardInput {
	/** file-open 事件携带的新文件路径（非文件事件传 null）。 */
	nextFilePath?: string | null;
	/** 进入手写时绑定的 PDF 路径。 */
	inkFilePath?: string | null;
	/** 是否拿到了活动叶子（拿不到 = 瞬态，不据此结束）。 */
	activeLeafKnown: boolean;
	/** 活动叶子是否在侧边栏（左右 dock）。 */
	activeIsSidebar: boolean;
	/** 活动叶子的 view 实例。 */
	activeView: unknown;
	/** 进入手写时绑定的 view 实例。 */
	attachedView: unknown;
	/** 进入手写时绑定的 pdf.js viewer（判活：viewer.viewer 根节点 isConnected）。 */
	attachedViewer: unknown;
}

export function shouldEndInkSession(i: InkSessionGuardInput): boolean {
	const root = (i.attachedViewer as { viewer?: { isConnected?: boolean } } | null)?.viewer;
	if (root && root.isConnected === false) return true;
	// 焦点只在侧边栏（批注列表 / 侧栏笔记等）：无论活动文件是什么，都不算离开当前 PDF
	if (i.activeLeafKnown && i.activeIsSidebar) return false;
	if (i.nextFilePath && i.inkFilePath && i.nextFilePath !== i.inkFilePath) return true;
	if (!i.activeLeafKnown) return false;
	return i.activeView !== i.attachedView;
}
