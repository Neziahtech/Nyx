import { describe, expect, it } from "vitest";

import {
  applyDisplayPreferences,
  clearDisplayPreferences,
  DEFAULT_DISPLAY_PREFERENCES,
  DISPLAY_PREFERENCES_SCRIPT,
  DISPLAY_PREFERENCES_STORAGE_KEY,
  loadDisplayPreferences,
  parseDisplayPreferences,
  saveDisplayPreferences,
  serializeDisplayPreferences,
  type PreferenceStorage,
} from "../lib/display-preferences";

function mapStorage(initial: Record<string, string> = {}): PreferenceStorage {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

describe("parseDisplayPreferences", () => {
  it("returns defaults when nothing is stored", () => {
    expect(parseDisplayPreferences(null)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    expect(parseDisplayPreferences("")).toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it("round-trips a saved choice", () => {
    const prefs = { textSize: "large", density: "compact" } as const;
    expect(parseDisplayPreferences(serializeDisplayPreferences(prefs))).toEqual(prefs);
  });

  it("falls back to defaults on corrupt JSON", () => {
    expect(parseDisplayPreferences("{not json")).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    expect(parseDisplayPreferences('"large"')).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    expect(parseDisplayPreferences("42")).toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it("falls back to defaults on an unknown version", () => {
    const raw = JSON.stringify({ version: 99, textSize: "large", density: "compact" });
    expect(parseDisplayPreferences(raw)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it("defaults only the bad field in a known version", () => {
    const raw = JSON.stringify({ version: 1, textSize: "huge", density: "compact" });
    expect(parseDisplayPreferences(raw)).toEqual({
      textSize: "default",
      density: "compact",
    });
  });
});

describe("storage", () => {
  it("persists under the versioned non-secret key", () => {
    const storage = mapStorage();
    saveDisplayPreferences(storage, { textSize: "large", density: "comfortable" });
    expect(loadDisplayPreferences(storage)).toEqual({
      textSize: "large",
      density: "comfortable",
    });
    const raw = storage.getItem(DISPLAY_PREFERENCES_STORAGE_KEY);
    expect(raw).toContain('"version":1');
    expect(raw).not.toMatch(/secret|keystore|password/i);
  });

  it("clearing local data resets cleanly to defaults", () => {
    const storage = mapStorage();
    saveDisplayPreferences(storage, { textSize: "large", density: "compact" });
    clearDisplayPreferences(storage);
    expect(loadDisplayPreferences(storage)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it("tolerates missing or throwing storage", () => {
    expect(loadDisplayPreferences(null)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    const throwing: PreferenceStorage = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(loadDisplayPreferences(throwing)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
    expect(() =>
      saveDisplayPreferences(throwing, { textSize: "large", density: "compact" })
    ).not.toThrow();
    expect(() => clearDisplayPreferences(throwing)).not.toThrow();
  });
});

describe("applyDisplayPreferences", () => {
  it("sets both root data attributes", () => {
    const root = { dataset: {} as Record<string, string | undefined> };
    applyDisplayPreferences({ textSize: "large", density: "compact" }, root);
    expect(root.dataset.textSize).toBe("large");
    expect(root.dataset.density).toBe("compact");
  });
});

describe("pre-paint script", () => {
  it("reads the same key and version and sets defaults on failure", () => {
    expect(DISPLAY_PREFERENCES_SCRIPT).toContain(DISPLAY_PREFERENCES_STORAGE_KEY);
    expect(DISPLAY_PREFERENCES_SCRIPT).toContain("parsed.version===1");
    expect(DISPLAY_PREFERENCES_SCRIPT).toContain('dataset.textSize="default"');
    expect(DISPLAY_PREFERENCES_SCRIPT).toContain('dataset.density="comfortable"');
  });
});
