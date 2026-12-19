import { KEYSTORE_VERSION, type EncryptedKeystore } from "../../lib/wallet/keystore";
import {
  KEYSTORE_STORAGE_KEY,
  KEYSTORE_STORAGE_PREFIX,
  type DamagedKeystoreReason,
} from "../../lib/wallet/storage";

/**
 * Storage corruption fixtures for issue #33.
 *
 * Nyx v1 writes exactly one localStorage key, `nyx.keystore.v1`, holding the
 * encrypted blob shape from `lib/wallet/keystore.ts`. There is no separate
 * metadata key in v1. These fixtures also cover sibling keys a future
 * migration might leave behind (`nyx.keystore.v2`, `nyx.keystore.meta`) and
 * the states described in docs/recovery.md.
 *
 * No real secrets: the public key is a fixed testnet-format address, and the
 * ciphertext is a short dummy byte sequence, never an encrypted real key.
 */

export const FIXTURE_PUBLIC_KEY =
  "GCDNJUBQSX7AJWLJACMJ7I4BC3Z47BQUTMHEICZLE6MU4KQBRYG5JY6B";

/** Sibling keys used only to prove old/partial data is never overwritten. */
export const FIXTURE_KEYS = {
  keystore: KEYSTORE_STORAGE_KEY,
  futureKeystore: `${KEYSTORE_STORAGE_PREFIX}v2`,
  metadata: `${KEYSTORE_STORAGE_PREFIX}meta`,
  otherApp: "other-app.setting",
} as const;

export function validKeystoreFixture(
  overrides: Partial<Record<keyof EncryptedKeystore, unknown>> = {}
): EncryptedKeystore {
  return {
    version: KEYSTORE_VERSION,
    kdf: "PBKDF2-SHA256",
    cipher: "AES-GCM",
    iterations: 1_000,
    salt: "c2FsdA==",
    iv: "aXZpdmk=",
    ciphertext: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=",
    publicKey: FIXTURE_PUBLIC_KEY,
    ...overrides,
  } as EncryptedKeystore;
}

export type ExpectedState =
  | { state: "missing" }
  | { state: "valid" }
  | { state: "damaged"; reason: DamagedKeystoreReason };

export interface StorageFixture {
  id: string;
  description: string;
  entries: Record<string, string>;
  expected: ExpectedState;
}

const validRaw = JSON.stringify(validKeystoreFixture());
const truncatedRaw = validRaw.slice(0, Math.floor(validRaw.length / 2));

export const CORRUPTION_FIXTURES: StorageFixture[] = [
  {
    id: "empty-profile",
    description: "fresh browser profile with no wallet key",
    entries: {},
    expected: { state: "missing" },
  },
  {
    id: "valid-keystore",
    description: "well-formed encrypted v1 keystore (locked wallet)",
    entries: { [FIXTURE_KEYS.keystore]: validRaw },
    expected: { state: "valid" },
  },
  {
    id: "valid-keystore-metadata-missing",
    description: "v1 keystore present, expected metadata key absent (v1 has none)",
    entries: { [FIXTURE_KEYS.keystore]: validRaw },
    expected: { state: "valid" },
  },
  {
    id: "valid-keystore-malformed-metadata",
    description: "valid keystore with malformed sibling metadata ignored safely",
    entries: {
      [FIXTURE_KEYS.keystore]: validRaw,
      [FIXTURE_KEYS.metadata]: "{not json",
    },
    expected: { state: "valid" },
  },
  {
    id: "metadata-only-no-keystore",
    description: "metadata present but keystore missing (partial migration)",
    entries: {
      [FIXTURE_KEYS.metadata]: JSON.stringify({ version: 1, label: "Primary" }),
    },
    expected: { state: "missing" },
  },
  {
    id: "future-key-only",
    description: "only a future-version keystore key exists; v1 key is missing",
    entries: {
      [FIXTURE_KEYS.futureKeystore]: JSON.stringify({
        version: 2,
        accounts: [{ publicKey: FIXTURE_PUBLIC_KEY, label: "Primary" }],
      }),
    },
    expected: { state: "missing" },
  },
  {
    id: "truncated-json",
    description: "interrupted write left half a JSON blob",
    entries: { [FIXTURE_KEYS.keystore]: truncatedRaw },
    expected: { state: "damaged", reason: "invalid-json" },
  },
  {
    id: "truncated-valid-prefix",
    description: "valid fields cut off mid-object (partial write)",
    entries: {
      [FIXTURE_KEYS.keystore]: '{"version":1,"kdf":"PBKDF2-SHA256","ciph',
    },
    expected: { state: "damaged", reason: "invalid-json" },
  },
  {
    id: "not-json-garbage",
    description: "non-JSON garbage under the keystore key",
    entries: { [FIXTURE_KEYS.keystore]: "garbage" },
    expected: { state: "damaged", reason: "invalid-json" },
  },
  {
    id: "empty-string",
    description: "empty string stored under the keystore key",
    entries: { [FIXTURE_KEYS.keystore]: "" },
    expected: { state: "damaged", reason: "invalid-json" },
  },
  {
    id: "whitespace-only",
    description: "whitespace stored under the keystore key",
    entries: { [FIXTURE_KEYS.keystore]: "   " },
    expected: { state: "damaged", reason: "invalid-json" },
  },
  {
    id: "json-null",
    description: "JSON null instead of an object",
    entries: { [FIXTURE_KEYS.keystore]: "null" },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "json-array",
    description: "JSON array instead of an object",
    entries: { [FIXTURE_KEYS.keystore]: "[]" },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "json-string",
    description: "JSON string instead of an object",
    entries: { [FIXTURE_KEYS.keystore]: '"wallet"' },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "json-number",
    description: "JSON number instead of an object",
    entries: { [FIXTURE_KEYS.keystore]: "42" },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "json-boolean",
    description: "JSON boolean instead of an object",
    entries: { [FIXTURE_KEYS.keystore]: "true" },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-shape-object",
    description: "object with unrelated keys",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify({ hello: "world" }),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-type-iterations-string",
    description: "iterations stored as a string",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ iterations: "1000" })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-type-iterations-zero",
    description: "iterations zero (invalid KDF cost)",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ iterations: 0 })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-type-salt-number",
    description: "salt stored as a number",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ salt: 123 })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-type-ciphertext-null",
    description: "ciphertext stored as null",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ ciphertext: null })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-type-publicKey-number",
    description: "publicKey stored as a number",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ publicKey: 42 })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "missing-ciphertext",
    description: "keystore envelope missing ciphertext",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ ciphertext: undefined })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "missing-salt",
    description: "keystore envelope missing salt",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ salt: undefined })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "missing-iv",
    description: "keystore envelope missing IV",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ iv: undefined })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "missing-publicKey",
    description: "keystore envelope missing publicKey",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ publicKey: undefined })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-kdf",
    description: "unknown KDF tag",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ kdf: "scrypt" })),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "wrong-cipher",
    description: "unknown cipher tag",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ cipher: "AES-CBC" })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "bad-publicKey-checksum",
    description: "publicKey with a corrupted checksum",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({
          publicKey: `${FIXTURE_PUBLIC_KEY.slice(0, -1)}${
            FIXTURE_PUBLIC_KEY.endsWith("A") ? "B" : "A"
          }`,
        })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "version-string",
    description: "schema version stored as a string",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ version: String(KEYSTORE_VERSION) })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "version-missing",
    description: "schema version missing",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ version: undefined })
      ),
    },
    expected: { state: "damaged", reason: "invalid-shape" },
  },
  {
    id: "version-zero",
    description: "unknown schema version zero",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ version: 0 })),
    },
    expected: { state: "damaged", reason: "unsupported-version" },
  },
  {
    id: "version-negative",
    description: "negative schema version",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ version: -1 })),
    },
    expected: { state: "damaged", reason: "unsupported-version" },
  },
  {
    id: "version-newer",
    description: "downgrade: newer schema version read by this build",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(
        validKeystoreFixture({ version: KEYSTORE_VERSION + 1 })
      ),
    },
    expected: { state: "damaged", reason: "newer-version" },
  },
  {
    id: "version-partially-migrated",
    description: "partially migrated envelope tagged as future version",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify({
        ...validKeystoreFixture(),
        version: KEYSTORE_VERSION + 1,
        accounts: [],
      }),
    },
    expected: { state: "damaged", reason: "newer-version" },
  },
  {
    id: "version-far-future",
    description: "far-future schema version (99)",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify(validKeystoreFixture({ version: 99 })),
    },
    expected: { state: "damaged", reason: "newer-version" },
  },
  {
    id: "extra-unknown-fields-valid",
    description: "valid envelope with extra unknown fields (forward-compatible read)",
    entries: {
      [FIXTURE_KEYS.keystore]: JSON.stringify({
        ...validKeystoreFixture(),
        note: "harmless",
      }),
    },
    expected: { state: "valid" },
  },
];

/** No fixture may contain anything that looks like a Stellar secret key. */
export function fixtureContainsSecret(fixture: StorageFixture): boolean {
  const secretShaped = /\bS[A-Z2-7]{20,}\b/;
  return Object.values(fixture.entries).some((value) => secretShaped.test(value));
}
