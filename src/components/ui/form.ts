// Shared control classes (style B, docs/DESIGN.md). Touch size on phones (44px), compact from md up (36px).
export const inputCls =
  "min-h-11 md:min-h-9 rounded-ctl border border-line bg-surface px-3 outline-none focus:border-accent focus:ring-2 focus:ring-accent/15 disabled:bg-surface-2 disabled:text-muted";
export const buttonCls =
  "min-h-11 md:min-h-9 rounded-ctl bg-accent px-3.5 font-semibold text-white hover:bg-accent-strong disabled:bg-line disabled:text-muted";
export const ghostButtonCls =
  "min-h-11 md:min-h-9 rounded-ctl border border-line bg-surface px-3 hover:border-line-strong hover:bg-hover disabled:bg-surface-2 disabled:text-muted";
export const labelCls = "flex flex-col gap-1 text-[13px] font-medium";
export const thCls =
  "border-b border-line bg-surface px-2.5 py-2 text-left text-[12px] font-semibold text-label";
export const tdCls = "border-b border-line-soft px-2.5 py-1.5 align-middle";
