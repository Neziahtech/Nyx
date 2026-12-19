import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KEYSTORE_VERSION, type EncryptedKeystore } from "../lib/wallet/keystore";
import {
  KEYSTORE_STORAGE_KEY,
  KeystoreCorruptedError,
  deleteKeystore,
  inspectStoredWallet,
  loadKeystore,
  saveKeystore,
} from "../lib/wallet/storage";
import {
  FakeStorage,
  installFakeStorage,
  quotaExceededError,
  uninstallFakeStorage,
} from "./fixtures/fake-storage";
import {
  CORRUPTION_FIXTURES,
  FIXTURE_KEYS,
  FIXTURE_PUBLIC_KEY,
  fixtureContainsSecret,
  validKeystoreFixture,
  type ExpectedState,
  type StorageFixture,
} from "./fixtures/storage-fixtures";
import { rehearseMigration, rehearsalV1ToV2 } from "./fixtures/migration-harness";

/**
 * Corrupted and partially-migrated localStorage recovery suite (issue #33).
 * Every fixture in tests/fixtures/storage-fixtures.ts is run through the
 * storage API and asserted to land in one defined state. No fixture may
 * trigger a crash, a silent overwrite, or a destructive delete.
 */

let backend: FakeStorage;

function expectState(
  actual: ReturnType<typeof inspectStoredWallet>,
  expected: ExpectedState
) {
  expect(actual.state).toBe(expected.state);
  if (expected.state === "damaged" && actual.state === "damaged") {
    expect(actual.reason).toBe(expected.reason);
  }
  if (expected.state === "valid" && actual.state === "valid") {
    expect(actual.keystore.publicKey).toBe(FIXTURE_PUBLIC_KEY);
  }
}

function installFixture(fixture: StorageFixture): FakeStorage {
  return installFakeStorage(fixture.entries);
}

describe("fixture hygiene", () => {
  it("contains no real or secret-shaped material", () => {
    expect(CORRUPTION_FIXTURES.length).toBeGreaterThan(20);
    for (const fixture of CORRUPTION_FIXTURES) {
      expect(fixtureContainsSecret(fixture), fixture.id).toBe(false);
    }
    // Fixture IDs are unique so a failing test names one state.
    const ids = CORRUPTION_FIXTURES.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("documents the v1 storage shape: one key, no metadata key", () => {
    expect(KEYSTORE_STORAGE_KEY).toBe(FIXTURE_KEYS.keystore);
    expect(FIXTURE_KEYS.metadata.startsWith("nyx.keystore.")).toBe(true);
    const blob = validKeystoreFixture();
    expect(Object.keys(blob).sort()).toEqual([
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
});

describe("corruption fixture matrix", () => {
  beforeEach(() => {
    installFakeStorage();
  });

  afterEach(() => {
    uninstallFakeStorage();
  });

  it.each(CORRUPTION_FIXTURES.map((fixture) => [fixture.id, fixture] as const))(
    "%s reaches its defined state",
    (_id, fixture) => {
      backend = installFixture(fixture);
      const before = backend.snapshot();

      const inspection = inspectStoredWallet();
      expectState(inspection, fixture.expected);

      // loadKeystore keeps the strict contract the app relies on.
      if (fixture.expected.state === "missing") {
        expect(loadKeystore()).toBeNull();
      } else if (fixture.expected.state === "valid") {
        expect(loadKeystore()).toEqual(
          JSON.parse(fixture.entries[FIXTURE_KEYS.keystore]!)
        );
      } else {
        expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
      }

      // Inspection and load never mutate storage (no silent overwrite/delete).
      expect(backend.snapshot()).toEqual(before);
    }
  );

  it("a damaged keystore still reports presence so the app does not treat it as no wallet", () => {
    for (const fixture of CORRUPTION_FIXTURES) {
      if (fixture.expected.state !== "damaged") continue;
      backend = installFixture(fixture);
      expect(backend.getItem(FIXTURE_KEYS.keystore)).not.toBeNull();
      expect(inspectStoredWallet().state).toBe("damaged");
      // The raw value stays available for recovery/backup.
      expect(backend.snapshot()).toEqual(fixture.entries);
    }
  });

  it("sibling keys from future or partial migrations survive inspection and saves", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.futureKeystore]: JSON.stringify({ version: 2, accounts: [] }),
      [FIXTURE_KEYS.metadata]: JSON.stringify({ version: 1, label: "Primary" }),
      [FIXTURE_KEYS.otherApp]: "keep-me",
    });
    expect(inspectStoredWallet().state).toBe("missing");
    saveKeystore(validKeystoreFixture());
    expect(backend.snapshot()[FIXTURE_KEYS.futureKeystore]).toContain('"version":2');
    expect(backend.snapshot()[FIXTURE_KEYS.metadata]).toContain('"Primary"');
    expect(backend.snapshot()[FIXTURE_KEYS.otherApp]).toBe("keep-me");
    deleteKeystore();
    expect(backend.snapshot()[FIXTURE_KEYS.futureKeystore]).toContain('"version":2');
    expect(backend.snapshot()[FIXTURE_KEYS.metadata]).toContain('"Primary"');
  });

  it("a damaged blob is only replaced by an explicit save, never by inspection", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: "{not json",
    });
    inspectStoredWallet();
    inspectStoredWallet();
    expect(backend.getItem(FIXTURE_KEYS.keystore)).toBe("{not json");
  });
});

describe("storage failure edge cases", () => {
  afterEach(() => {
    uninstallFakeStorage();
  });

  it("storage absent (SSR/private mode) is unavailable, not missing or damaged", () => {
    uninstallFakeStorage();
    expect(inspectStoredWallet()).toEqual({ state: "unavailable" });
    expect(() => inspectStoredWallet()).not.toThrow();
  });

  it("a throwing localStorage (private mode) is unavailable, not a crash", () => {
    backend = installFakeStorage();
    backend.failGetWith = new Error("Access is denied for this document.");
    expect(inspectStoredWallet()).toEqual({ state: "unavailable" });
  });

  it("private-browsing storage that vanishes on close becomes a clean missing state", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture()),
    });
    expect(inspectStoredWallet().state).toBe("valid");
    backend.clear(); // browser closes the private session
    expect(inspectStoredWallet()).toEqual({ state: "missing" });
    expect(loadKeystore()).toBeNull();
  });

  it("quota exceeded during a replacement write keeps the old valid wallet intact", () => {
    const original = validKeystoreFixture();
    backend = installFakeStorage({ [FIXTURE_KEYS.keystore]: JSON.stringify(original) });
    backend.failSetWith = quotaExceededError();
    const replacement = validKeystoreFixture({
      ciphertext: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
      salt: "c2FsdC0y",
    });
    expect(() => saveKeystore(replacement)).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" })
    );
    expect(inspectStoredWallet()).toEqual({ state: "valid", keystore: original });
    expect(backend.snapshot()).toEqual({
      [FIXTURE_KEYS.keystore]: JSON.stringify(original),
    });
  });

  it("quota exceeded on a first save leaves a clean missing state, not a partial blob", () => {
    backend = installFakeStorage();
    backend.quotaChars = 10;
    expect(() => saveKeystore(validKeystoreFixture())).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" })
    );
    expect(inspectStoredWallet()).toEqual({ state: "missing" });
    expect(loadKeystore()).toBeNull();
  });

  it("two tabs writing concurrently finish on one complete valid blob, never a partial write", () => {
    backend = installFakeStorage();
    const tabA = validKeystoreFixture({ ciphertext: "dGFiLUE=" });
    const tabB = validKeystoreFixture({ ciphertext: "dGFiLUI=" });

    // Both tabs load the old value, then race their saves.
    expect(inspectStoredWallet().state).toBe("missing");
    saveKeystore(tabA);
    saveKeystore(tabB);
    expect(inspectStoredWallet()).toEqual({ state: "valid", keystore: tabB });

    // A storage event from the other tab replaces the value wholesale.
    backend.plant(FIXTURE_KEYS.keystore, JSON.stringify(tabA));
    expect(inspectStoredWallet()).toEqual({ state: "valid", keystore: tabA });
  });
});

describe("unknown versions and downgrade safety", () => {
  afterEach(() => {
    uninstallFakeStorage();
  });

  it("a newer schema version read by this build is flagged newer-version and left untouched", () => {
    const future = JSON.stringify({
      ...validKeystoreFixture(),
      version: KEYSTORE_VERSION + 1,
    });
    backend = installFakeStorage({ [FIXTURE_KEYS.keystore]: future });
    expect(inspectStoredWallet()).toEqual({ state: "damaged", reason: "newer-version" });
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
    expect(backend.getItem(FIXTURE_KEYS.keystore)).toBe(future);
  });

  it("an unsupported older/zero version is flagged unsupported-version", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ version: 0 })),
    });
    expect(inspectStoredWallet()).toEqual({
      state: "damaged",
      reason: "unsupported-version",
    });
  });
});

describe("migration rehearsal harness", () => {
  afterEach(() => {
    uninstallFakeStorage();
  });

  it("migrates a v1 fixture to v2 side-by-side without disturbing v1", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture()),
    });
    const run = rehearseMigration(backend, FIXTURE_KEYS.keystore, rehearsalV1ToV2);

    expect(run.targetKey).toBe(FIXTURE_KEYS.futureKeystore);
    expect(run.afterParsed.version).toBe(2);
    expect(Array.isArray(run.afterParsed.accounts)).toBe(true);
    // Current build still sees the intact v1 wallet (safe rollback path).
    expect(inspectStoredWallet().state).toBe("valid");
    expect(backend.getItem(FIXTURE_KEYS.keystore)).toBe(run.beforeRaw);

    run.rollback();
    expect(backend.snapshot()).toEqual({
      [FIXTURE_KEYS.keystore]: run.beforeRaw,
    });
  });

  it("migrates in place: this build fails closed as newer-version and rollback restores v1", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture()),
    });
    const run = rehearseMigration(backend, FIXTURE_KEYS.keystore, rehearsalV1ToV2, {
      inPlace: true,
    });

    expect(inspectStoredWallet()).toEqual({ state: "damaged", reason: "newer-version" });
    expect(() => loadKeystore()).toThrow(KeystoreCorruptedError);
    expect(backend.getItem(FIXTURE_KEYS.keystore)).toBe(run.afterRaw);

    run.rollback();
    expect(inspectStoredWallet()).toEqual({
      state: "valid",
      keystore: validKeystoreFixture(),
    });
    expect(backend.getItem(FIXTURE_KEYS.keystore)).toBe(run.beforeRaw);
  });

  it("refuses to migrate damaged or wrong-version fixtures", () => {
    backend = installFakeStorage({ [FIXTURE_KEYS.keystore]: "{truncated" });
    expect(() =>
      rehearseMigration(backend, FIXTURE_KEYS.keystore, rehearsalV1ToV2)
    ).toThrow(/not valid JSON/);

    backend = installFakeStorage({
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ version: 2 })),
    });
    expect(() =>
      rehearseMigration(backend, FIXTURE_KEYS.keystore, rehearsalV1ToV2)
    ).toThrow(/Expected schema version 1/);
  });

  it("can be reused for the next schema bump with a different migration function", () => {
    backend = installFakeStorage({
      [FIXTURE_KEYS.futureKeystore]: '{"version":2,"accounts":[]}',
    });
    const run = rehearseMigration(backend, FIXTURE_KEYS.futureKeystore, {
      id: "rehearsal-v2-v3",
      fromVersion: 2,
      toVersion: 3,
      migrate: (input) => ({
        ...input,
        version: 3,
        labels: { [FIXTURE_PUBLIC_KEY]: "Primary" },
      }),
    });
    expect(run.targetKey).toBe("nyx.keystore.v3");
    expect(inspectStoredWallet().state).toBe("missing"); // no v1 key was invented
    expect(backend.getItem(run.targetKey)).toContain('"version":3');
    run.rollback();
    expect(backend.getItem(run.targetKey)).toBeNull();
  });
});

describe("fixture encryption envelope stays synthetic", () => {
  it("valid fixture is shape-only, not decryptable with a known password", async () => {
    // The dummy ciphertext is not a real encrypted secret; no password test
    // should ever succeed against it. This keeps fixtures free of secrets.
    const blob: EncryptedKeystore = validKeystoreFixture();
    expect(blob.ciphertext).not.toContain(FIXTURE_PUBLIC_KEY);
    expect(blob.salt.length).toBeGreaterThan(0);
    expect(KEYSTORE_VERSION).toBe(blob.version);
  });
});
