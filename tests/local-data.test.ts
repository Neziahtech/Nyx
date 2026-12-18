import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  KEYSTORE_KEY,
  KNOWN_ENTRIES,
  byteSize,
  clearAllNonSecretData,
  clearEntry,
  formatSize,
  isClearable,
  listStorageEntries,
} from "../lib/data/local-data";

// ---------------------------------------------------------------------------
// Fake in-memory Storage (same pattern as storage.test.ts)
// ---------------------------------------------------------------------------

class FakeStorage {
  readonly map = new Map<string, string>();
  failWith: unknown = null;

  get length(): number {
    return this.map.size;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  getItem(k: string): string | null {
    if (this.failWith !== null) throw this.failWith;
    return this.map.has(k) ? this.map.get(k)! : null;
  }

  setItem(k: string, v: string): void {
    if (this.failWith !== null) throw this.failWith;
    this.map.set(k, String(v));
  }

  removeItem(k: string): void {
    if (this.failWith !== null) throw this.failWith;
    this.map.delete(k);
  }

  clear(): void {
    this.map.clear();
  }
}

let store: FakeStorage;

beforeEach(() => {
  store = new FakeStorage();
});

afterEach(() => {
  store = new FakeStorage();
});

// ---------------------------------------------------------------------------
// isClearable
// ---------------------------------------------------------------------------

describe("isClearable", () => {
  it("returns false for the keystore key", () => {
    expect(isClearable(KEYSTORE_KEY)).toBe(false);
  });

  it("returns true for every other known key", () => {
    for (const entry of KNOWN_ENTRIES) {
      if (entry.key === KEYSTORE_KEY) continue;
      expect(isClearable(entry.key)).toBe(true);
    }
  });

  it("returns true for an unknown key", () => {
    expect(isClearable("some.unknown.key")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// byteSize / formatSize
// ---------------------------------------------------------------------------

describe("byteSize", () => {
  it("counts UTF-16 code units (2 bytes each)", () => {
    expect(byteSize("hello")).toBe(10); // 5 chars × 2
    expect(byteSize("")).toBe(0);
  });

  it("handles a large string without overflowing", () => {
    const big = "x".repeat(500_000);
    expect(byteSize(big)).toBe(1_000_000);
  });
});

describe("formatSize", () => {
  it("shows bytes below 1 KB", () => {
    expect(formatSize(0)).toBe("0 B");
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1023)).toBe("1023 B");
  });

  it("shows KB between 1 KB and 1 MB", () => {
    expect(formatSize(1024)).toBe("1.0 KB");
    expect(formatSize(1536)).toBe("1.5 KB");
  });

  it("shows MB at 1 MB and above", () => {
    expect(formatSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});

// ---------------------------------------------------------------------------
// listStorageEntries
// ---------------------------------------------------------------------------

describe("listStorageEntries", () => {
  it("returns null when storage is unavailable", () => {
    expect(listStorageEntries(null)).toBeNull();
  });

  it("returns an empty array when nothing is stored", () => {
    expect(listStorageEntries(store)).toEqual([]);
  });

  it("lists the keystore as present with isKeystore=true and clearable=false", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    const entries = listStorageEntries(store)!;
    const ks = entries.find((e) => e.key === KEYSTORE_KEY);
    expect(ks).toBeDefined();
    expect(ks!.isKeystore).toBe(true);
    expect(ks!.clearable).toBe(false);
    expect(ks!.purpose).toMatch(/encrypted wallet/i);
  });

  it("omits the keystore from the list when it is not stored", () => {
    store.map.set("nyx.contracts.recent.v1", "[]");
    const entries = listStorageEntries(store)!;
    expect(entries.find((e) => e.key === KEYSTORE_KEY)).toBeUndefined();
  });

  it("lists known non-secret entries with purpose and clearable=true", () => {
    store.map.set("nyx.contracts.recent.v1", JSON.stringify([{ c: 1 }]));
    const entries = listStorageEntries(store)!;
    const e = entries.find((e) => e.key === "nyx.contracts.recent.v1");
    expect(e).toBeDefined();
    expect(e!.clearable).toBe(true);
    expect(typeof e!.purpose).toBe("string");
    expect(e!.purpose!.length).toBeGreaterThan(0);
  });

  it("lists an unknown key by name/size only (no purpose)", () => {
    store.map.set("some.third-party.key", "value");
    const entries = listStorageEntries(store)!;
    const e = entries.find((e) => e.key === "some.third-party.key");
    expect(e).toBeDefined();
    expect(e!.purpose).toBeUndefined();
    expect(e!.clearable).toBe(true);
  });

  it("computes size from key + value length without reading the value semantically", () => {
    const key = "nyx.contracts.recent.v1";
    const value = "[]";
    store.map.set(key, value);
    const entries = listStorageEntries(store)!;
    const e = entries.find((en) => en.key === key)!;
    const expected = byteSize(key) + byteSize(value);
    expect(e.bytes).toBe(expected);
  });

  it("never exposes stored values in any entry field", () => {
    const secret = "SECRETVALUE_SHOULD_NOT_APPEAR";
    store.map.set("nyx.contracts.recent.v1", secret);
    const entries = listStorageEntries(store)!;
    const json = JSON.stringify(entries);
    expect(json).not.toContain(secret);
  });

  it("handles very large stored values without crashing", () => {
    const big = "x".repeat(500_000);
    store.map.set("nyx.contracts.recent.v1", big);
    const entries = listStorageEntries(store)!;
    const e = entries.find((en) => en.key === "nyx.contracts.recent.v1")!;
    expect(e.bytes).toBeGreaterThan(0);
  });

  it("known entries appear before unknown entries", () => {
    store.map.set("zzz.unknown", "1");
    store.map.set(KEYSTORE_KEY, "{}");
    store.map.set("nyx.contracts.recent.v1", "[]");
    const entries = listStorageEntries(store)!;
    const knownKeys = KNOWN_ENTRIES.map((en) => en.key);
    const knownInResult = entries.filter((e) => knownKeys.includes(e.key));
    expect(knownInResult.length).toBeGreaterThan(0);
    // All known entries appear before the unknown one.
    const unknownIdx = entries.findIndex((e) => e.key === "zzz.unknown");
    const lastKnownIdx = Math.max(
      ...entries.map((e, i) => (knownKeys.includes(e.key) ? i : -1))
    );
    expect(unknownIdx).toBeGreaterThan(lastKnownIdx);
  });
});

// ---------------------------------------------------------------------------
// clearEntry
// ---------------------------------------------------------------------------

describe("clearEntry", () => {
  it("refuses to clear the keystore and returns false", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    const result = clearEntry(KEYSTORE_KEY, store);
    expect(result).toBe(false);
    expect(store.map.has(KEYSTORE_KEY)).toBe(true);
  });

  it("clears a known non-secret key and returns true", () => {
    store.map.set("nyx.contracts.recent.v1", "[]");
    const result = clearEntry("nyx.contracts.recent.v1", store);
    expect(result).toBe(true);
    expect(store.map.has("nyx.contracts.recent.v1")).toBe(false);
  });

  it("clears an unknown key and returns true", () => {
    store.map.set("custom.key", "data");
    const result = clearEntry("custom.key", store);
    expect(result).toBe(true);
    expect(store.map.has("custom.key")).toBe(false);
  });

  it("returns false when storage is null", () => {
    expect(clearEntry("nyx.contracts.recent.v1", null)).toBe(false);
  });

  it("does not disturb the keystore when clearing another key", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    store.map.set("nyx.contracts.recent.v1", "[]");
    clearEntry("nyx.contracts.recent.v1", store);
    expect(store.map.has(KEYSTORE_KEY)).toBe(true);
  });

  it("returns false (does not throw) when removeItem throws", () => {
    store.map.set("nyx.contracts.recent.v1", "[]");
    store.failWith = new Error("storage denied");
    expect(() => clearEntry("nyx.contracts.recent.v1", store)).not.toThrow();
    expect(clearEntry("nyx.contracts.recent.v1", store)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// clearAllNonSecretData
// ---------------------------------------------------------------------------

describe("clearAllNonSecretData", () => {
  it("returns an empty array when storage is null", () => {
    expect(clearAllNonSecretData(null)).toEqual([]);
  });

  it("removes all non-keystore keys and returns their names", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    store.map.set("nyx.contracts.recent.v1", "[]");
    store.map.set("nyx:anchors:sep24:pending:v1", "{}");
    store.map.set("custom.extra", "hi");

    const removed = clearAllNonSecretData(store);

    expect(removed.sort()).toEqual(
      ["nyx.contracts.recent.v1", "nyx:anchors:sep24:pending:v1", "custom.extra"].sort()
    );
    expect(store.map.has(KEYSTORE_KEY)).toBe(true);
    expect(store.map.has("nyx.contracts.recent.v1")).toBe(false);
    expect(store.map.has("nyx:anchors:sep24:pending:v1")).toBe(false);
    expect(store.map.has("custom.extra")).toBe(false);
  });

  it("never removes the keystore key", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    clearAllNonSecretData(store);
    expect(store.map.has(KEYSTORE_KEY)).toBe(true);
  });

  it("is a safe no-op when only the keystore is stored", () => {
    store.map.set(KEYSTORE_KEY, '{"version":1}');
    const removed = clearAllNonSecretData(store);
    expect(removed).toEqual([]);
    expect(store.map.has(KEYSTORE_KEY)).toBe(true);
  });

  it("is a safe no-op when nothing is stored", () => {
    expect(clearAllNonSecretData(store)).toEqual([]);
  });

  it("does not throw when storage is empty", () => {
    expect(() => clearAllNonSecretData(store)).not.toThrow();
  });

  it("wallet remains in its current lock state after clearing", () => {
    // Simulate a locked wallet (keystore present) + non-secret data.
    store.map.set(KEYSTORE_KEY, '{"version":1,"locked":true}');
    store.map.set("nyx.contracts.recent.v1", "[]");
    clearAllNonSecretData(store);
    // Keystore blob unchanged.
    expect(store.map.get(KEYSTORE_KEY)).toBe('{"version":1,"locked":true}');
  });
});

// ---------------------------------------------------------------------------
// Keystore protection — cross-cutting invariant
// ---------------------------------------------------------------------------

describe("keystore protection invariant", () => {
  it("none of the clear operations ever touch nyx.keystore.v1", () => {
    store.map.set(KEYSTORE_KEY, "encrypted");
    store.map.set("nyx.contracts.recent.v1", "data");

    clearEntry("nyx.contracts.recent.v1", store);
    expect(store.map.get(KEYSTORE_KEY)).toBe("encrypted");

    store.map.set("nyx.contracts.recent.v1", "data");
    clearAllNonSecretData(store);
    expect(store.map.get(KEYSTORE_KEY)).toBe("encrypted");
  });

  it("clearEntry with the keystore key is always a no-op regardless of what is stored", () => {
    for (const value of ["v1", "{}", "garbage", ""]) {
      store.map.set(KEYSTORE_KEY, value);
      clearEntry(KEYSTORE_KEY, store);
      expect(store.map.get(KEYSTORE_KEY)).toBe(value);
    }
  });
});
