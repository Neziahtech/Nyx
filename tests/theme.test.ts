import { describe, expect, it } from "vitest";

import {
  applyThemeToDocument,
  BRAND_ROSE,
  DARK_PAGE_BG,
  parseThemePreference,
  readThemePreference,
  resolveTheme,
  SURFACE_WHITE,
  THEME_INIT_SCRIPT,
  THEME_STORAGE_KEY,
  writeThemePreference,
} from "../lib/theme";

describe("theme preferences", () => {
  it("keeps QR brand constants light-on-white for scannability", () => {
    expect(BRAND_ROSE).toBe("#D9606F");
    expect(SURFACE_WHITE).toBe("#FFFFFF");
    expect(DARK_PAGE_BG).toBe("#161012");
  });

  it("defaults to light when preference is unset or invalid", () => {
    expect(parseThemePreference(null)).toBe("light");
    expect(parseThemePreference(undefined)).toBe("light");
    expect(parseThemePreference("sepia")).toBe("light");
    expect(parseThemePreference("dark")).toBe("dark");
    expect(parseThemePreference("system")).toBe("system");
    expect(parseThemePreference("light")).toBe("light");
  });

  it("resolves light, dark, and system preferences against OS preference", () => {
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("light", false)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
  });

  it("reads and writes localStorage safely even when storage throws", () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };

    expect(readThemePreference(memoryStorage)).toBe("light");
    writeThemePreference("dark", memoryStorage);
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(readThemePreference(memoryStorage)).toBe("dark");

    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    expect(readThemePreference(throwingStorage)).toBe("light");
    expect(() => writeThemePreference("dark", throwingStorage)).not.toThrow();
  });

  it("applies dark class and colorScheme to documentElement", () => {
    const classes = new Set<string>();
    const doc = {
      documentElement: {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
        },
        style: { colorScheme: "" },
      },
    } as unknown as Document;

    applyThemeToDocument("dark", doc);
    expect(classes.has("dark")).toBe(true);
    expect(doc.documentElement.style.colorScheme).toBe("dark");

    applyThemeToDocument("light", doc);
    expect(classes.has("dark")).toBe(false);
    expect(doc.documentElement.style.colorScheme).toBe("light");
  });

  it("pre-paint init script applies stored dark or system preference without throwing", () => {
    const runInit = (stored: string | null, prefersDark: boolean) => {
      const classes = new Set<string>();
      const root = {
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
        },
        style: { colorScheme: "" },
      };
      const fn = new Function(
        "localStorage",
        "window",
        "document",
        THEME_INIT_SCRIPT
      ) as (
        ls: { getItem: (k: string) => string | null },
        win: { matchMedia: () => { matches: boolean } },
        doc: { documentElement: typeof root }
      ) => void;
      fn(
        { getItem: () => stored },
        { matchMedia: () => ({ matches: prefersDark }) },
        { documentElement: root }
      );
      return { isDark: classes.has("dark"), colorScheme: root.style.colorScheme };
    };

    expect(runInit(null, true)).toEqual({ isDark: false, colorScheme: "light" });
    expect(runInit("dark", false)).toEqual({ isDark: true, colorScheme: "dark" });
    expect(runInit("system", true)).toEqual({ isDark: true, colorScheme: "dark" });
    expect(runInit("system", false)).toEqual({ isDark: false, colorScheme: "light" });
  });
});
