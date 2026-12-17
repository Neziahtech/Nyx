import { describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  contactFingerprint,
  createContactStore,
  ContactError,
  MAX_IMPORT_BYTES,
  type ContactStorage,
} from "../lib/contacts";

const addr = (seed: number) =>
  StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(seed));
const A = addr(1);
const B = addr(2);
const C = addr(3);

function memoryStorage(): ContactStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

function makeStore(storage: ContactStorage = memoryStorage()) {
  let n = 0;
  return createContactStore(storage, {
    now: () => new Date("2026-12-17T00:00:00.000Z"),
    makeId: () => `id-${++n}`,
  });
}

describe("contact store", () => {
  it("adds, lists sorted, and persists across store instances", () => {
    const storage = memoryStorage();
    const store = makeStore(storage);
    store.add("Sister", A);
    store.add(" landlord ", B);
    expect(store.list().map((c) => c.nickname)).toEqual(["landlord", "Sister"]);
    expect(makeStore(storage).list()).toHaveLength(2);
  });

  it("rejects invalid address and empty or address-like nicknames", () => {
    const store = makeStore();
    expect(() => store.add("Sister", "G123")).toThrowError(/valid Stellar/);
    expect(() => store.add("  ", A)).toThrowError(/nickname/);
    expect(() => store.add(A, B)).toThrowError(/looks like a Stellar address/);
    try {
      store.add("Sister", "nope");
    } catch (e) {
      expect(e).toBeInstanceOf(ContactError);
      expect((e as ContactError).code).toBe("invalid-address");
    }
  });

  it("strips bidi and control characters from nicknames", () => {
    const store = makeStore();
    const added = store.add("Sis\u202Eter\u0007 \u2066Land\u200Flord\u001B", A);
    expect(added.nickname).toBe("Sister Landlord");
    expect(store.list()[0].nickname).toBe("Sister Landlord");
    // The stripped name is what duplicate checks see.
    expect(() => store.add("Sister\u202A Landlord", B)).toThrowError(/already exists/);
    // A nickname made only of stripped characters is empty, so refused.
    expect(() => store.add("\u202E\u0000\u2069", B)).toThrowError(/nickname/);
    const updated = store.update(added.id, "\u061CMum\u009F", A);
    expect(updated.nickname).toBe("Mum");
  });

  it("strips bidi and control characters on import and load", () => {
    const store = makeStore();
    const file = JSON.stringify({
      version: 1,
      contacts: [
        {
          id: "x",
          nickname: "Land\u202Elord\u0007",
          address: A,
          createdAt: "t",
          updatedAt: "t",
        },
      ],
    });
    expect(store.importJson(file).added[0].nickname).toBe("Landlord");

    const storage = memoryStorage();
    storage.setItem(
      "nyx.contacts.v1",
      JSON.stringify({
        version: 1,
        contacts: [
          {
            id: "1",
            nickname: "Sis\u2067ter\u001F",
            address: B,
            createdAt: "x",
            updatedAt: "x",
          },
        ],
      })
    );
    expect(makeStore(storage).list()[0].nickname).toBe("Sister");
  });

  it("refuses duplicate nickname (any case) and duplicate address", () => {
    const store = makeStore();
    store.add("Sister", A);
    expect(() => store.add("sister", B)).toThrowError(/already exists/);
    expect(() => store.add("Other", A)).toThrowError(/already saved as "Sister"/);
  });

  it("updates and removes, checking duplicates against other rows", () => {
    const store = makeStore();
    const one = store.add("Sister", A);
    store.add("Landlord", B);
    expect(() => store.update(one.id, "landlord", A)).toThrowError(/already exists/);
    const moved = store.update(one.id, "Sister", C);
    expect(moved.address).toBe(C);
    store.remove(one.id);
    expect(store.list().map((c) => c.nickname)).toEqual(["Landlord"]);
    expect(() => store.remove(one.id)).toThrowError(/no longer exists/);
  });

  it("searches by nickname and address", () => {
    const store = makeStore();
    store.add("Sister", A);
    store.add("Landlord", B);
    expect(store.search("sis")).toHaveLength(1);
    expect(store.search(B.slice(0, 8))).toHaveLength(1);
    expect(store.search("")).toHaveLength(2);
  });

  it("loads empty on corrupt storage and parks the bad value aside", () => {
    const storage = memoryStorage();
    storage.setItem("nyx.contacts.v1", "{not json");
    const store = makeStore(storage);
    expect(store.list()).toEqual([]);
    expect(storage.data.get("nyx.contacts.v1.corrupt")).toBe("{not json");
    store.add("Sister", A);
    expect(store.list()).toHaveLength(1);
  });

  it("drops invalid and duplicate rows on load instead of failing", () => {
    const storage = memoryStorage();
    storage.setItem(
      "nyx.contacts.v1",
      JSON.stringify({
        version: 1,
        contacts: [
          { id: "1", nickname: "Sister", address: A, createdAt: "x", updatedAt: "x" },
          { id: "2", nickname: "Bad", address: "G123", createdAt: "x", updatedAt: "x" },
          { id: "3", nickname: "Copy", address: A, createdAt: "x", updatedAt: "x" },
        ],
      })
    );
    expect(
      makeStore(storage)
        .list()
        .map((c) => c.nickname)
    ).toEqual(["Sister"]);
  });

  it("reports storage-full instead of pretending the save worked", () => {
    const full: ContactStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    expect(() => makeStore(full).add("Sister", A)).toThrowError(/could not be saved/);
  });
});

describe("export and import", () => {
  it("round-trips losslessly into an empty book", () => {
    const from = makeStore();
    from.add("Sister", A);
    from.add("Landlord", B);
    const to = makeStore();
    const report = to.importJson(from.exportJson());
    expect(report.needsConsent).toBe(false);
    expect(report.added).toHaveLength(2);
    expect(to.list().map(({ nickname, address }) => ({ nickname, address }))).toEqual(
      from.list().map(({ nickname, address }) => ({ nickname, address }))
    );
  });

  it("never overwrites on conflict and imports nothing without consent", () => {
    const store = makeStore();
    store.add("Sister", A);
    const file = JSON.stringify({
      version: 1,
      contacts: [
        { id: "x", nickname: "Sister", address: B, createdAt: "t", updatedAt: "t" },
        { id: "y", nickname: "Landlord", address: C, createdAt: "t", updatedAt: "t" },
      ],
    });
    const first = store.importJson(file);
    expect(first.needsConsent).toBe(true);
    expect(first.added).toEqual([]);
    expect(first.skipped).toHaveLength(1);
    expect(store.list()).toHaveLength(1);

    const second = store.importJson(file, { confirmPartial: true });
    expect(second.added.map((c) => c.nickname)).toEqual(["Landlord"]);
    expect(second.skipped).toHaveLength(1);
    // Original Sister row untouched, address still A.
    expect(store.list().find((c) => c.nickname === "Sister")?.address).toBe(A);
  });

  it("skips invalid rows in the summary, valid rows wait for consent", () => {
    const store = makeStore();
    const file = JSON.stringify({
      version: 1,
      contacts: [
        { id: "x", nickname: "Bad", address: "G123", createdAt: "t", updatedAt: "t" },
        { id: "y", nickname: "Good", address: A, createdAt: "t", updatedAt: "t" },
      ],
    });
    const report = store.importJson(file);
    expect(report.needsConsent).toBe(true);
    expect(report.skipped[0].nickname).toBe("Bad");
    expect(store.list()).toEqual([]);
  });

  it("fails closed on oversized, non-JSON, and wrong-schema files", () => {
    const store = makeStore();
    expect(() => store.importJson("x".repeat(MAX_IMPORT_BYTES + 1))).toThrowError(
      /too large/
    );
    expect(() => store.importJson("not json")).toThrowError(/not valid JSON/);
    expect(() =>
      store.importJson(JSON.stringify({ version: 99, contacts: [] }))
    ).toThrowError(/does not match/);
    expect(store.list()).toEqual([]);
  });

  it("does not trust ids from the file", () => {
    const store = makeStore();
    const existing = store.add("Sister", A);
    const file = JSON.stringify({
      version: 1,
      contacts: [
        {
          id: existing.id,
          nickname: "Landlord",
          address: B,
          createdAt: "t",
          updatedAt: "t",
        },
      ],
    });
    const report = store.importJson(file);
    expect(report.added[0].id).not.toBe(existing.id);
    expect(store.list()).toHaveLength(2);
  });
});

describe("contactFingerprint", () => {
  it("shows first and last six characters", () => {
    expect(contactFingerprint(A)).toBe(`${A.slice(0, 6)}…${A.slice(-6)}`);
  });
});
