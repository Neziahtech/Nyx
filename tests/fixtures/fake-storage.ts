import { KEYSTORE_STORAGE_KEY } from "../../lib/wallet/storage";

/**
 * Reusable in-memory Storage double for recovery fixtures. It supports
 * deterministic failure injection (quota, private-mode denial), seeding raw
 * values, and uninstalling so "storage vanished/blocked" states are testable
 * without a real browser profile.
 */
export class FakeStorage implements Storage {
  readonly map = new Map<string, string>();
  failSetWith: unknown = null;
  failGetWith: unknown = null;
  failRemoveWith: unknown = null;
  quotaChars = Number.POSITIVE_INFINITY;

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    if (this.failGetWith !== null) throw this.failGetWith;
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    if (this.failRemoveWith !== null) throw this.failRemoveWith;
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.failSetWith !== null) throw this.failSetWith;
    const next = new Map(this.map);
    next.set(key, String(value));
    let total = 0;
    for (const [k, v] of next) total += k.length + v.length;
    if (total > this.quotaChars) throw quotaExceededError();
    this.map.set(key, String(value));
  }

  /** Seed a value without invoking failure injection or quota checks. */
  plant(key: string, value: string): void {
    this.map.set(key, value);
  }

  /** Seed a whole fixture's entries. */
  seed(entries: Record<string, string>): void {
    for (const [key, value] of Object.entries(entries)) this.plant(key, value);
  }

  /** Snapshot all entries, for asserting a flow never mutated storage. */
  snapshot(): Record<string, string> {
    return Object.fromEntries(
      [...this.map.entries()].sort(([a], [b]) => a.localeCompare(b))
    );
  }
}

/** The error browsers raise when localStorage is full. */
export function quotaExceededError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The quota has been exceeded.", "QuotaExceededError");
  }
  const error = new Error("The quota has been exceeded.");
  error.name = "QuotaExceededError";
  return error;
}

export function installFakeStorage(entries: Record<string, string> = {}): FakeStorage {
  const backend = new FakeStorage();
  backend.seed(entries);
  Object.defineProperty(globalThis, "localStorage", {
    value: backend,
    configurable: true,
    writable: true,
  });
  if (typeof window !== "undefined") {
    Object.defineProperty(window, "localStorage", {
      value: backend,
      configurable: true,
      writable: true,
    });
  }
  return backend;
}

export function uninstallFakeStorage(): void {
  Reflect.deleteProperty(globalThis, "localStorage");
  if (typeof window !== "undefined") {
    try {
      Reflect.deleteProperty(window, "localStorage");
    } catch {
      // jsdom's window.localStorage may be non-configurable in some setups.
    }
  }
}

/** The single documented keystore key, re-exported for fixture readability. */
export const KEYSTORE_KEY = KEYSTORE_STORAGE_KEY;
