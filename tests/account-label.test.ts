import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  ACCOUNT_LABEL_STORAGE_KEY,
  clearAccountLabel,
  loadAccountLabel,
  saveAccountLabel,
  validateAccountLabel,
  type StorageLike,
} from "../lib/account-label";

class MemoryStorage implements StorageLike {
  values = new Map<string, string>();

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }
}

const KEY_A = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const KEY_B = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("account label validation", () => {
  it("trims surrounding whitespace and preserves Unicode and emoji", () => {
    expect(validateAccountLabel("  Travel 🪐  ")).toBe("Travel 🪐");
  });

  it("rejects empty, oversized, control, and bidi override labels", () => {
    expect(validateAccountLabel("   ")).toBeNull();
    expect(validateAccountLabel("x".repeat(33))).toBeNull();
    expect(validateAccountLabel("wallet\nname")).toBeNull();
    expect(validateAccountLabel("safe\u202ename")).toBeNull();
  });

  it("rejects values that resemble Stellar public keys", () => {
    expect(validateAccountLabel("G" + "A".repeat(55))).toBeNull();
  });
});

describe("device-local account label storage", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  afterEach(() => {
    storage.values.clear();
  });

  it("saves and reloads a trimmed label for its public key", () => {
    expect(saveAccountLabel(KEY_A, "  Savings  ", storage)).toBe("Savings");
    expect(loadAccountLabel(KEY_A, storage)).toBe("Savings");
    expect(storage.values.has(ACCOUNT_LABEL_STORAGE_KEY)).toBe(true);
  });

  it("does not transfer a label to a replacement wallet", () => {
    saveAccountLabel(KEY_A, "Old wallet", storage);
    expect(loadAccountLabel(KEY_B, storage)).toBeNull();
  });

  it("returns no label for corrupted or oversized stored values", () => {
    storage.setItem(ACCOUNT_LABEL_STORAGE_KEY, "{bad json");
    expect(loadAccountLabel(KEY_A, storage)).toBeNull();

    storage.setItem(ACCOUNT_LABEL_STORAGE_KEY, "x".repeat(4097));
    expect(loadAccountLabel(KEY_A, storage)).toBeNull();
  });

  it("clears only the nickname record", () => {
    saveAccountLabel(KEY_A, "Personal", storage);
    clearAccountLabel(storage);
    expect(loadAccountLabel(KEY_A, storage)).toBeNull();
  });
});
