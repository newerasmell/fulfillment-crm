// Per-browser appearance, chosen in the profile menu: colour theme and (while the redesign is tried out)
// the new or the previous look. Cookies only; nothing is stored on the server.
export const THEME_COOKIE = "ui-theme";
export const UI_COOKIE = "ui-style";

export const THEMES = ["light", "dark", "system"] as const;
export type Theme = (typeof THEMES)[number];
export const UI_STYLES = ["new", "classic"] as const;
export type UiStyle = (typeof UI_STYLES)[number];

export const isTheme = (v: unknown): v is Theme =>
  typeof v === "string" && (THEMES as readonly string[]).includes(v);
export const isUiStyle = (v: unknown): v is UiStyle =>
  typeof v === "string" && (UI_STYLES as readonly string[]).includes(v);

/** Values for <html data-theme data-ui>: light theme and the new look unless the browser chose otherwise. */
export function appearanceFromCookies(theme: string | undefined, ui: string | undefined) {
  return { theme: isTheme(theme) ? theme : "light", ui: isUiStyle(ui) ? ui : "new" } as const;
}
