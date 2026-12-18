import { describe, expect, it } from "vitest";

import {
  HISTORY_NOTES_BACKUP_STORAGE_KEY,
  HISTORY_NOTES_SCHEMA_VERSION,
  HISTORY_NOTES_STORAGE_KEY,
  HistoryNoteError,
  MAX_NOTE_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TAGS,
  createHistoryNotesStore,
  type HistoryNotesStorage,
} from "../lib/history-notes";

const ACCOUNT_A = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
const ACCOUNT_B = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
const HASH_1 = "a1".repeat(32);
const HASH_2 = "b2".repeat(32);

function memoryStorage(): HistoryNotesStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function makeStore(storage: HistoryNotesStorage = memoryStorage()) {
  return createHistoryNotesStore(storage, {
    now: () => new Date("2026-12-18T00:00:00.000Z"),
  });
}

describe("history notes store", () => {
  it("adds, edits, deletes, and survives a reload (new store instance)", () => {
    const storage = memoryStorage();
    const scope = { account: ACCOUNT_A, network: "testnet", hash: HASH_1 };
    const store = makeStore(storage);

    expect(store.get(scope)).toBeNull();
    store.save(scope, { note: "rent test", tags: ["rent", "test"] });
    expect(store.get(scope)).toMatchObject({
      note: "rent test",
      tags: ["rent", "test"],
    });

    // Reload: a fresh store over the same storage still sees the note.
    expect(makeStore(storage).get(scope)?.note).toBe("rent test");

    store.save(scope, { note: "rent paid", tags: ["rent"] });
    expect(makeStore(storage).get(scope)).toMatchObject({
      note: "rent paid",
      tags: ["rent"],
    });

    store.remove(scope);
    expect(store.get(scope)).toBeNull();
    expect(makeStore(storage).get(scope)).toBeNull();
  });

  it("keys notes by network, account, and hash", () => {
    const storage = memoryStorage();
    const store = makeStore(storage);
    const base = { account: ACCOUNT_A, network: "testnet", hash: HASH_1 };

    store.save(base, { note: "mine", tags: [] });
    store.save({ ...base, hash: HASH_2 }, { note: "other tx", tags: [] });
    store.save({ ...base, network: "mainnet" }, { note: "mainnet note", tags: [] });
    store.save({ ...base, account: ACCOUNT_B }, { note: "other account", tags: [] });

    expect(store.get(base)?.note).toBe("mine");
    expect(store.get({ ...base, hash: HASH_2 })?.note).toBe("other tx");
    expect(store.get({ ...base, network: "mainnet" })?.note).toBe("mainnet note");
    expect(store.get({ ...base, account: ACCOUNT_B })?.note).toBe("other account");

    const testnetA = store.list(ACCOUNT_A, "testnet");
    expect(Object.keys(testnetA).sort()).toEqual([HASH_1, HASH_2].sort());
    expect(store.list(ACCOUNT_B, "testnet")).toEqual({
      [HASH_1]: expect.objectContaining({ note: "other account" }),
    });
    expect(store.list(ACCOUNT_A, "mainnet")).toEqual({
      [HASH_1]: expect.objectContaining({ note: "mainnet note" }),
    });
    expect(store.list(ACCOUNT_B, "mainnet")).toEqual({});
  });

  it("enforces note and tag limits with clear errors", () => {
    const store = makeStore();
    const scope = { account: ACCOUNT_A, network: "testnet", hash: HASH_1 };

    try {
      store.save(scope, { note: "x".repeat(MAX_NOTE_LENGTH + 1), tags: [] });
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(HistoryNoteError);
      expect((e as HistoryNoteError).code).toBe("note-too-long");
      expect((e as HistoryNoteError).message).toMatch(/at most 280/);
    }

    expect(() =>
      store.save(scope, {
        note: "ok",
        tags: Array.from({ length: MAX_TAGS + 1 }, (_, i) => `t${i}`),
      })
    ).toThrowError(new RegExp(`at most ${MAX_TAGS} tags`));

    expect(() =>
      store.save(scope, { note: "ok", tags: ["x".repeat(MAX_TAG_LENGTH + 1)] })
    ).toThrowError(new RegExp(`at most ${MAX_TAG_LENGTH} characters`));

    expect(() => store.save(scope, { note: "   ", tags: [] })).toThrowError(
      /Add a note or at least one tag/
    );

    // Nothing invalid was written.
    expect(store.get(scope)).toBeNull();

    // At the limit is fine; tags are de-duplicated case-insensitively and
    // leading '#' and surrounding space are cleaned.
    const saved = store.save(scope, {
      note: "x".repeat(MAX_NOTE_LENGTH),
      tags: ["#Rent", " rent ", "test", "", "TEST"],
    });
    expect(saved.tags).toEqual(["Rent", "test"]);
    expect(saved.note).toHaveLength(MAX_NOTE_LENGTH);
  });

  it("stores versioned JSON under the notes key only", () => {
    const storage = memoryStorage();
    storage.setItem("nyx.keystore.v1", "keystore-sentinel");
    const store = makeStore(storage);
    store.save(
      { account: ACCOUNT_A, network: "testnet", hash: HASH_1 },
      { note: "hello", tags: [] }
    );

    const raw = storage.data.get(HISTORY_NOTES_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.version).toBe(HISTORY_NOTES_SCHEMA_VERSION);
    expect(Object.keys(parsed.notes)).toHaveLength(1);
    // Only the notes key and the pre-existing keystore key exist.
    expect(storage.data.get("nyx.keystore.v1")).toBe("keystore-sentinel");
    expect([...storage.data.keys()].sort()).toEqual(
      ["nyx.keystore.v1", HISTORY_NOTES_STORAGE_KEY].sort()
    );
  });

  it("degrades to no notes on corrupt or unknown-version data without crashing", () => {
    for (const bad of [
      "{not json",
      "null",
      JSON.stringify({ version: 99, notes: {} }),
      JSON.stringify({ version: 1, notes: [] }),
      JSON.stringify({ version: 1 }),
    ]) {
      const storage = memoryStorage();
      storage.setItem(HISTORY_NOTES_STORAGE_KEY, bad);
      const store = makeStore(storage);
      expect(store.status()).toBe("unreadable");
      expect(store.list(ACCOUNT_A, "testnet")).toEqual({});
      expect(() =>
        store.get({ account: ACCOUNT_A, network: "testnet", hash: HASH_1 })
      ).not.toThrow();
      // A later valid save backs up the bad value and then replaces it.
      store.save(
        { account: ACCOUNT_A, network: "testnet", hash: HASH_1 },
        { note: "fresh", tags: [] }
      );
      expect(storage.data.get(HISTORY_NOTES_BACKUP_STORAGE_KEY)).toBe(bad);
      expect(store.status()).toBe("ok");
      expect(store.list(ACCOUNT_A, "testnet")[HASH_1].note).toBe("fresh");
    }
  });

  it("refuses to overwrite an unreadable book when the backup cannot be saved", () => {
    const data = new Map<string, string>();
    data.set(HISTORY_NOTES_STORAGE_KEY, "{broken");
    const failingBackup: HistoryNotesStorage = {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => {
        if (k === HISTORY_NOTES_BACKUP_STORAGE_KEY) throw new Error("quota");
        data.set(k, v);
      },
      removeItem: (k) => void data.delete(k),
    };
    const store = createHistoryNotesStore(failingBackup);
    try {
      store.save(
        { account: ACCOUNT_A, network: "testnet", hash: HASH_1 },
        { note: "fresh", tags: [] }
      );
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(HistoryNoteError);
      expect((e as HistoryNoteError).code).toBe("backup-failed");
    }
    expect(data.get(HISTORY_NOTES_STORAGE_KEY)).toBe("{broken");
  });

  it("hasAny sees notes from other accounts and networks", () => {
    const storage = memoryStorage();
    const store = makeStore(storage);
    expect(store.hasAny()).toBe(false);
    expect(store.status()).toBe("empty");
    store.save(
      { account: ACCOUNT_B, network: "mainnet", hash: HASH_1 },
      { note: "elsewhere", tags: [] }
    );
    expect(store.hasAny()).toBe(true);
    expect(store.status()).toBe("ok");
    expect(store.list(ACCOUNT_A, "testnet")).toEqual({});
    store.clearAll();
    expect(store.hasAny()).toBe(false);
  });

  it("drops invalid rows on load and keeps the valid ones", () => {
    const storage = memoryStorage();
    const good = { note: "keep", tags: ["a"], updatedAt: "t" };
    const tooLong = { note: "x".repeat(MAX_NOTE_LENGTH + 1), tags: [], updatedAt: "t" };
    storage.setItem(
      HISTORY_NOTES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        notes: {
          [`testnet:${ACCOUNT_A}:${HASH_1}`]: good,
          [`testnet:${ACCOUNT_A}:${HASH_2}`]: tooLong,
          [`testnet:${ACCOUNT_A}:bad`]: { note: 5, tags: [] },
        },
      })
    );
    const store = makeStore(storage);
    expect(store.list(ACCOUNT_A, "testnet")).toEqual({ [HASH_1]: good });
  });

  it("reports storage-full instead of pretending the save worked", () => {
    const full: HistoryNotesStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    const store = makeStore(full);
    try {
      store.save(
        { account: ACCOUNT_A, network: "testnet", hash: HASH_1 },
        { note: "hello", tags: [] }
      );
      throw new Error("expected throw");
    } catch (e) {
      expect(e).toBeInstanceOf(HistoryNoteError);
      expect((e as HistoryNoteError).code).toBe("storage-full");
      expect((e as HistoryNoteError).message).toMatch(/could not be saved/);
    }
    // Reads also survive a throwing storage.
    expect(store.list(ACCOUNT_A, "testnet")).toEqual({});
  });

  it("clearAll removes only the notes key and never the keystore", () => {
    const storage = memoryStorage();
    storage.setItem("nyx.keystore.v1", "keystore-sentinel");
    const store = makeStore(storage);
    store.save(
      { account: ACCOUNT_A, network: "testnet", hash: HASH_1 },
      { note: "one", tags: [] }
    );
    store.save(
      { account: ACCOUNT_A, network: "testnet", hash: HASH_2 },
      { note: "two", tags: [] }
    );

    store.clearAll();

    expect(storage.data.has(HISTORY_NOTES_STORAGE_KEY)).toBe(false);
    expect(storage.data.get("nyx.keystore.v1")).toBe("keystore-sentinel");
    expect(store.list(ACCOUNT_A, "testnet")).toEqual({});
  });
});
