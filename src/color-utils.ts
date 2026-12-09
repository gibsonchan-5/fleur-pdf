/**
 * 颜色工具：把设置里的十六进制色按不透明度百分比合成 CSS 颜色。
 *
 * 高亮 / 便签的色板仍是原来的 6 位十六进制（存储格式不变、历史数据不用迁移），
 * 透明度单独存一个百分比，渲染时再合成，所以调滑块不会改写任何已落盘的标注。
 */

/** 把 `#RRGGBB` 与不透明度百分比（0–100）合成 `rgba()`；不透明时原样返回色值 */
export function withAlpha(color: string, percent: number): string {
  const raw = (color || '').trim();
  const pct = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 100;
  if (pct >= 100) return raw;
  const m = /^#?([0-9a-fA-F]{6})$/.exec(raw);
  if (!m) return raw;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${(pct / 100).toFixed(2)})`;
}
