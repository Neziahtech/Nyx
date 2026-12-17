import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  KEYSTORE_VERSION,
  encryptSecretKey,
  generateKeyPair,
  type EncryptedKeystore,
} from "../lib/wallet/keystore";
import {
  KEYSTORE_STORAGE_KEY,
  KeystoreCorruptedError,
  StorageUnavailableError,
  deleteKeystore,
  hasKeystore,
  loadKeystore,
  saveKeystore,
} from "../lib/wallet/storage";

// Low iteration count keeps the suite fast; the iteration count is stored in
// the blob, so this exercises the same code path production uses.
const FAST = { iterations: 1_000 };
const PASSWORD = "correct horse battery staple";

const { publicKey, secretKey } = generateKeyPair();

/**
 * A fake in-memory Storage backend with failure injection, so every storage
 * failure mode a user can hit (corruption, quota, private mode) is
 * deterministic and offline. The project deliberately avoids a jsdom
 * dependency, so tests install this as the global `localStorage`.
 */
class FakeStorage {
  readonly map = new Map<string, string>();
  /** When set, setItem throws this instead of writing (quota, private mode). */
  failSetWith: unknown = null;
  /** When set, getItem throws this instead of reading (private mode). */
  failGetWith: unknown = null;
  /** When set, removeItem throws this instead of deleting. */
  failRemoveWith: unknown = null;
  /** Total stored characters allowed; writes past it throw QuotaExceededError. */
  quotaChars = Number.POSITIVE_INFINITY;

  get length(): number {
    return this.map.size;
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    if (this.failGetWith !== null) throw this.failGetWith;
    return this.map.has(key) ? this.map.get(key)! : null;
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

  removeItem(key: string): void {
    if (this.failRemoveWith !== null) throw this.failRemoveWith;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

/** The error browsers raise when localStorage is full. */
function quotaExceededError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The quota has been exceeded.", "QuotaExceededError");
  }
  const error = new Error("The quota has been exceeded.");
  error.name = "QuotaExceededError";
  return error;
}

let backend: FakeStorage;

function installBackend(): void {
  backend = new FakeStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: backend,
    configurable: true,
    writable: true,
  });
}

function uninstallBackend(): void {
  Reflect.deleteProperty(globalThis, "localStorage");
}

/** A structurally valid blob, without paying for real encryption. */
function validBlob(overrides: Partial<EncryptedKeystore> = {}): EncryptedKeystore {
  return {
    version: KEYSTORE_VERSION,
    kdf: "PBKDF2-SHA256",
    cipher: "AES-GCM",
    iterations: 1_000,
    salt: "c2FsdA==",
    iv: "aXZpdmk=",
    ciphertext: "ZGF0YQ==",
    publicKey,
    ...overrides,
  };
}

/** Plant a raw value under the wallet key, as a damaged profile would hold. */
function plantRaw(value: string): void {
  backend.map.set(KEYSTORE_STORAGE_KEY, value);
}

beforeEach(() => {
  installBackend();
});

afterEach(() => {
  uninstallBackend();
});

describe("save / load round-trip", () => {
  it("round-trips a real encrypted blob byte-for-byte in meaning", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    expect(loadKeystore()).toEqual(keystore);
  });

  it("persists under exactly one key, the documented storage key", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    expect([...backend.map.keys()]).toEqual([KEYSTORE_STORAGE_KEY]);
    expect(backend.map.get(KEYSTORE_STORAGE_KEY)).toBe(JSON.stringify(keystore));
  });

  it("never persists the plaintext secret or the password", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    const raw = backend.map.get(KEYSTORE_STORAGE_KEY) ?? "";
    expect(raw).not.toContain(secretKey);
    expect(raw).not.toContain(PASSWORD);
    // Only the encrypted envelope's fields are stored — nothing extra rides along.
    expect(Object.keys(JSON.parse(raw)).sort()).toEqual([
      "cipher",
      "ciphertext",
      "iterations",
      "iv",
      "kdf",
      "publicKey",
      "salt",
      "version",
    ]);
  });

  it("replaces the previously stored wallet on re-save", async () => {
    const first = await encryptSecretKey(secretKey, PASSWORD, FAST);
    const second = await encryptSecretKey(generateKeyPair().secretKey, PASSWORD, FAST);
    saveKeystore(first);
    saveKeystore(second);
    expect(loadKeystore()).toEqual(second);
    expect(backend.length).toBe(1);
  });

  it("round-trips an extremely large ciphertext payload", () => {
    const blob = validBlob({ ciphertext: "QQ==".repeat(250_000) }); // ~1 MB
    saveKeystore(blob);
    expect(loadKeystore()).toEqual(blob);
  });
});

describe("missing wallet", () => {
  it("loadKeystore returns null (does not throw) when nothing is stored", () => {
    expect(loadKeystore()).toBeNull();
  });

  it("hasKeystore is false when nothing is stored", () => {
    expect(hasKeystore()).toBe(false);
  });

  it("deleteKeystore is a safe no-op when nothing is stored", () => {
    expect(() => deleteKeystore()).not.toThrow();
    expect(hasKeystore()).toBe(false);
  });
});

describe("corrupted stored data", () => {
  it.each([
    ["not JSON at all", "{not json"],
    ["truncated JSON (partial write)", '{"version":1,"kdf":"PBKDF2-SHA256","ciph'],
    ["empty string", ""],
    ["whitespace only", "   "],
    ["JSON null", "null"],
    ["JSON array", "[]"],
    ["JSON string", '"wallet"'],
    ["JSON number", "42"],
    ["JSON boolean", "true"],
    ["wrong-shape object", JSON.stringify({ hello: "world" })],
  ])("loadKeystore throws KeystoreCorruptedError for %s", (_label, raw) => {
    plantRaw(raw);
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });

  it("a truncated (partial-write) blob is reported, never silently misread", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    const raw = JSON.stringify(keystore);
    plantRaw(raw.slice(0, Math.floor(raw.length / 2)));
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
    // Presence is still reported so the UI can offer restore, not "create new".
    expect(hasKeystore()).toBe(true);
  });

  it("hasKeystore reports presence even when the blob is corrupted", () => {
    plantRaw("garbage");
    expect(hasKeystore()).toBe(true);
  });

  it("deleteKeystore still removes a corrupted blob (recovery path)", () => {
    plantRaw("garbage");
    deleteKeystore();
    expect(hasKeystore()).toBe(false);
    expect(loadKeystore()).toBeNull();
  });

  it.each([
    ["missing ciphertext", { ciphertext: undefined }],
    ["missing salt", { salt: undefined }],
    ["missing iv", { iv: undefined }],
    ["missing publicKey", { publicKey: undefined }],
    ["empty salt", { salt: "" }],
    ["empty iv", { iv: "" }],
    ["empty ciphertext", { ciphertext: "" }],
    ["numeric salt", { salt: 123 }],
    ["null ciphertext", { ciphertext: null }],
    ["zero iterations", { iterations: 0 }],
    ["negative iterations", { iterations: -1 }],
    ["fractional iterations", { iterations: 1.5 }],
    ["string iterations", { iterations: "1000" }],
    ["wrong kdf tag", { kdf: "scrypt" }],
    ["wrong cipher tag", { cipher: "AES-CBC" }],
    ["publicKey without G prefix", { publicKey: "not-a-key" }],
    ["G-prefixed junk publicKey", { publicKey: "Ginvalid" }],
    ["secret key in the publicKey field", { publicKey: secretKey }],
  ])("loadKeystore rejects a blob with %s", (_label, overrides) => {
    plantRaw(JSON.stringify({ ...validBlob(), ...overrides }));
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });

  it("a checksum-corrupted publicKey is rejected, not trusted", () => {
    const corrupted = `${publicKey.slice(0, -1)}${publicKey.endsWith("A") ? "B" : "A"}`;
    plantRaw(JSON.stringify(validBlob({ publicKey: corrupted })));
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });

  it("an extremely large corrupted payload fails as corrupted, not a crash", () => {
    plantRaw("x".repeat(1_000_000));
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });

  it("duplicate JSON keys resolve last-wins and are still shape-checked", () => {
    const blob = validBlob();
    const fields = Object.entries(blob)
      .filter(([k]) => k !== "version")
      .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
      .join(",");
    // Last "version" wins per JSON.parse: a valid tail loads...
    plantRaw(`{"version":99,${fields},"version":${KEYSTORE_VERSION}}`);
    expect(loadKeystore()).toEqual(blob);
    // ...and an invalid tail is rejected rather than silently accepted.
    plantRaw(`{"version":${KEYSTORE_VERSION},${fields},"version":99}`);
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });
});

describe("version / migration safety", () => {
  it.each([
    ["future version", KEYSTORE_VERSION + 1],
    ["far-future version", 99],
    ["version zero", 0],
    ["negative version", -1],
    ["string version", String(KEYSTORE_VERSION)],
    ["missing version", undefined],
  ])("loadKeystore fails explicitly on %s, never misreads it as valid", (_l, version) => {
    plantRaw(JSON.stringify({ ...validBlob(), version }));
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
  });

  it("saveKeystore refuses to persist an unknown-version blob", () => {
    expect(() => saveKeystore(validBlob({ version: 99 }))).toThrow(
      KeystoreCorruptedError
    );
    expect(hasKeystore()).toBe(false);
  });
});

describe("save-side validation", () => {
  it.each([
    ["malformed publicKey", validBlob({ publicKey: "Ginvalid" })],
    ["empty ciphertext", validBlob({ ciphertext: "" })],
    ["zero iterations", validBlob({ iterations: 0 })],
    ["wrong cipher tag", validBlob({ cipher: "AES-CBC" as EncryptedKeystore["cipher"] })],
    ["null blob", null as unknown as EncryptedKeystore],
    ["undefined blob", undefined as unknown as EncryptedKeystore],
    ["string blob", "wallet" as unknown as EncryptedKeystore],
  ])("saveKeystore refuses %s and writes nothing", (_label, blob) => {
    expect(() => saveKeystore(blob)).toThrow(KeystoreCorruptedError);
    expect(backend.length).toBe(0);
  });

  it("a refused save leaves the previously stored wallet intact", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    expect(() => saveKeystore(validBlob({ publicKey: "Ginvalid" }))).toThrow(
      KeystoreCorruptedError
    );
    expect(loadKeystore()).toEqual(keystore);
  });
});

describe("quota exceeded", () => {
  it("a quota failure on save surfaces (throws) instead of silently losing the wallet", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    backend.quotaChars = 10; // far smaller than any real blob
    expect(() => saveKeystore(keystore)).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" })
    );
    expect(hasKeystore()).toBe(false);
  });

  it("a quota failure while replacing keeps the old wallet loadable", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    backend.failSetWith = quotaExceededError();
    const replacement = await encryptSecretKey(
      generateKeyPair().secretKey,
      PASSWORD,
      FAST
    );
    expect(() => saveKeystore(replacement)).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" })
    );
    backend.failSetWith = null;
    expect(loadKeystore()).toEqual(keystore);
  });

  // Known gap, pinned for the maintainer (issue #85: tests only, report bugs
  // with reproductions). Acceptance asks quota errors to surface as
  // typed/actionable errors; today the raw DOMException propagates unwrapped,
  // unlike the typed StorageUnavailableError. If storage.ts starts wrapping
  // it, this test should be updated to expect the typed error.
  it("KNOWN GAP: quota error propagates raw, not as a typed storage error", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    backend.failSetWith = quotaExceededError();
    let caught: unknown;
    try {
      saveKeystore(keystore);
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ name: "QuotaExceededError" });
    expect(caught).not.toBeInstanceOf(StorageUnavailableError);
    expect(caught).not.toBeInstanceOf(KeystoreCorruptedError);
  });
});

describe("storage unavailable", () => {
  it("every operation throws StorageUnavailableError when localStorage is absent (SSR)", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    uninstallBackend();
    expect(() => saveKeystore(keystore)).toThrow(StorageUnavailableError);
    expect(() => loadKeystore()).toThrow(StorageUnavailableError);
    expect(() => hasKeystore()).toThrow(StorageUnavailableError);
    expect(() => deleteKeystore()).toThrow(StorageUnavailableError);
  });

  // Known gap, pinned for the maintainer: in private mode some browsers expose
  // localStorage but throw on access. Only the *absent* case is converted to
  // StorageUnavailableError today; a throwing backend propagates raw.
  it("KNOWN GAP: a throwing getItem (private mode) propagates raw on load/has", () => {
    const denied = new Error("Access is denied for this document.");
    backend.failGetWith = denied;
    expect(() => loadKeystore()).toThrow(denied);
    expect(() => hasKeystore()).toThrow(denied);
  });

  it("KNOWN GAP: a throwing setItem (private mode) propagates raw on save", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    const denied = new Error("Access is denied for this document.");
    backend.failSetWith = denied;
    expect(() => saveKeystore(keystore)).toThrow(denied);
    expect(backend.length).toBe(0);
  });

  it("KNOWN GAP: a throwing removeItem propagates raw on delete, blob remains", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    saveKeystore(keystore);
    const denied = new Error("Access is denied for this document.");
    backend.failRemoveWith = denied;
    expect(() => deleteKeystore()).toThrow(denied);
    backend.failRemoveWith = null;
    expect(loadKeystore()).toEqual(keystore);
  });
});

describe("clear / remove semantics", () => {
  it("deleteKeystore removes the wallet and leaves unrelated keys untouched", async () => {
    const keystore = await encryptSecretKey(secretKey, PASSWORD, FAST);
    backend.map.set("nyx.preferences", '{"theme":"dark"}');
    backend.map.set("other-app.setting", "keep-me");
    saveKeystore(keystore);
    deleteKeystore();
    expect(hasKeystore()).toBe(false);
    expect(loadKeystore()).toBeNull();
    expect(backend.map.get("nyx.preferences")).toBe('{"theme":"dark"}');
    expect(backend.map.get("other-app.setting")).toBe("keep-me");
  });

  it("save does not disturb unrelated keys either", async () => {
    backend.map.set("nyx.preferences", '{"theme":"dark"}');
    saveKeystore(await encryptSecretKey(secretKey, PASSWORD, FAST));
    expect(backend.map.get("nyx.preferences")).toBe('{"theme":"dark"}');
  });

  it("interleaved save/clear sequences end in the last operation's state", async () => {
    const first = await encryptSecretKey(secretKey, PASSWORD, FAST);
    const second = await encryptSecretKey(generateKeyPair().secretKey, PASSWORD, FAST);
    saveKeystore(first);
    deleteKeystore();
    saveKeystore(second);
    expect(loadKeystore()).toEqual(second);
    deleteKeystore();
    deleteKeystore();
    expect(loadKeystore()).toBeNull();
    saveKeystore(first);
    expect(loadKeystore()).toEqual(first);
  });
});

describe("error distinctness", () => {
  it("missing, corrupted, and unavailable are three distinct outcomes", async () => {
    // Missing: null, no throw.
    expect(loadKeystore()).toBeNull();
    // Corrupted: typed corruption error.
    plantRaw("garbage");
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
    expect(() => loadKeystore()).not.toThrow(StorageUnavailableError);
    // Unavailable: typed availability error, distinct class/name/message.
    uninstallBackend();
    expect(() => loadKeystore()).toThrow(StorageUnavailableError);
    expect(() => loadKeystore()).not.toThrow(KeystoreCorruptedError);
    expect(new KeystoreCorruptedError().name).toBe("KeystoreCorruptedError");
    expect(new StorageUnavailableError().name).toBe("StorageUnavailableError");
    expect(new KeystoreCorruptedError().message).not.toBe(
      new StorageUnavailableError().message
    );
  });
});
