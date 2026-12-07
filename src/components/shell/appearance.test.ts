import { describe, expect, it } from "vitest";
import { appearanceFromCookies, isTheme, isUiStyle } from "./appearance";

describe("appearance cookies", () => {
  it("defaults to the light theme and the new look", () => {
    expect(appearanceFromCookies(undefined, undefined)).toEqual({ theme: "light", ui: "new" });
  });
  it("keeps valid choices", () => {
    expect(appearanceFromCookies("dark", "classic")).toEqual({ theme: "dark", ui: "classic" });
    expect(appearanceFromCookies("system", "new")).toEqual({ theme: "system", ui: "new" });
  });
  it("ignores anything else (the cookie is user-controlled)", () => {
    expect(appearanceFromCookies('dark" onload="x', "old")).toEqual({ theme: "light", ui: "new" });
    expect(isTheme("DARK")).toBe(false);
    expect(isUiStyle(1)).toBe(false);
  });
});
