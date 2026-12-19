# Wallet storage states and recovery UX

Status: proposed for maintainer approval (issue #33). This document maps every
localStorage state Nyx can encounter, defines what the user sees for each one,
and records the safety decisions behind repair and overwrite actions.

## Storage inventory (v1)

Nyx v1 stores exactly one key:

| Key                         | Value shape                                                                                                                                | Secret?                                                                                                 |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `nyx.keystore.v1`           | JSON `EncryptedKeystore`: `version`, `kdf`, `cipher`, `iterations`, `salt`, `iv`, `ciphertext`, `publicKey` (see `lib/wallet/keystore.ts`) | No plaintext secret. `publicKey` is public; `ciphertext` is AES-GCM encrypted with the user's password. |
| `nyx.keystore.*` (siblings) | None are written by v1. Future migrations or partial writes may leave `nyx.keystore.v2`, `nyx.keystore.meta`, etc.                         | Treated as unknown data: read-only and never deleted by v1.                                             |

There is no separate metadata key in v1. "Keystore present, metadata missing"
is therefore a normal locked wallet; "metadata present, keystore missing" is a
partial migration and is treated as **no v1 wallet** while the sibling data is
kept intact. Other application keys (`nyx.*` or unrelated) are untouched.

## App state model

`inspectStoredWallet()` in `lib/wallet/storage.ts` classifies storage without
throwing or mutating anything. `WalletProvider` maps that to `walletStatus`:

| Storage state                                                     | `walletStatus` | Route                | User sees                                                                                  |
| ----------------------------------------------------------------- | -------------- | -------------------- | ------------------------------------------------------------------------------------------ |
| No `nyx.keystore.v1` (fresh profile, or only sibling/future keys) | `none`         | `/create`            | Clean setup screen. Creating a wallet writes only `nyx.keystore.v1`; sibling keys survive. |
| Valid v1 blob, session locked (page load)                         | `locked`       | `/unlock`            | Unlock form with short stored account and password field.                                  |
| Present key, invalid JSON / shape / unknown version (see below)   | `damaged`      | `/unlock` (recovery) | "Wallet data is damaged" card with state-specific guidance. No password field.             |
| Browser exposes no usable localStorage or throws on access        | `unavailable`  | `/unlock`            | "Wallet storage is unavailable" card; distinct from no wallet and damaged.                 |

### Damaged sub-reasons and copy

| Reason                | Example input                                                     | Copy shown                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-json`        | truncated partial write, empty string, garbage                    | "The stored wallet data is damaged and cannot be decrypted. This is not an empty browser profile — Nyx has not deleted anything."               |
| `invalid-shape`       | wrong types, missing field, bad public key checksum, unknown tags | Same damage message; envelope is not usable wallet data.                                                                                        |
| `unsupported-version` | `version: 0` or negative                                          | "This browser holds wallet data in a schema version this build does not support. It cannot be unlocked here."                                   |
| `newer-version`       | `version: 2` on this v1 build (downgrade)                         | "This browser holds a wallet saved by a newer version of Nyx. This build cannot read it. Open the same site with the newer build to unlock it." |

All damaged screens tell the user:

1. Funds stay on-chain and are not affected by local storage damage.
2. Nyx cannot decrypt damaged data or recover the password.
3. **If they saved the secret key:** import it into a new wallet, which
   replaces the damaged data in this browser.
4. **If they did not save the secret key:** do not erase the browser profile;
   keep it and ask for recovery help first.

## Repair UX rules

- **Never silently overwrite.** Inspecting, routing to `/unlock`, or opening a
  recovery screen never writes or deletes storage. Creating or importing a
  wallet while any existing data is present (locked, unlocked, or damaged)
  requires ticking an explicit acknowledgement on `/create`; the
  create/import buttons stay disabled until then. The damaged screen adds its
  own acknowledgement before navigating to `/create`.
- **No wallet, locked wallet, and damaged wallet look different.** The error
  surfaces use distinct headings and copy. A damaged blob is never presented
  as "no wallet", and `/unlock` never redirects a damaged profile to `/create`
  automatically.
- **Never crash or blank-screen.** Storage access is wrapped in
  `inspectStoredWallet()`; `WalletProvider` falls back to `unavailable`. A
  fixture with a 1 MB corrupt payload or missing localStorage reaches a
  defined card, not the error boundary or an empty page.
- **Honest answer is restore-from-backup** whenever the blob cannot be
  decrypted or parsed. There is no password reset and no server-side copy.
  Nyx offers "import your secret key" (which replaces local data) and
  "keep the profile" — never a fake repair promise.
- **Restore-from-backup flow:** open `/unlock` → read the recovery card →
  tick "I understand..." → `/create` → **Import an existing secret key** →
  enter backup + new password. This re-encrypts and replaces the damaged blob
  with a fresh one for the same account.

### Raw backup export (evaluated, not shipped)

The issue asks whether users should be able to export the raw stored blob
from the damaged screen. Evaluation:

- **Encrypted blob only is safe to export.** The v1 blob already contains only
  the public key and password-encrypted ciphertext; exporting it adds no
  plaintext exposure. It can let a user keep a copy before replacing the
  profile or hand it to a future repair tool.
- **Never export a decrypted key or password**, and never offer an export
  that tries the password to "repair" a blob.
- **Only structurally recognizable encrypted envelopes should be offered for
  export.** For `invalid-json` or wrong-shape data there is no verifiable
  encrypted envelope; exporting arbitrary localStorage text can mislead users
  into thinking it is a recoverable backup. For those states, "keep the
  browser profile" is the honest instruction.
- **Recommendation for maintainer review:** add a "Download encrypted backup"
  button only on `invalid-shape`/`newer-version`/`unsupported-version` states
  where the JSON parses and contains the v1 envelope fields; label it
  "Encrypted backup — still requires your password", and keep it off by
  default until reviewed. This PR documents the decision and does not ship the
  button, because it is a new download surface and the security review bar for
  `lib/wallet/` applies.

## Edge cases covered by fixtures

| Edge case                                 | Behaviour                                                                                                                                      | Fixture / test                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Quota exceeded during write               | `saveKeystore` throws; first save leaves `missing`, replacement keeps the previous valid blob loadable. No partial blob is planted.            | `tests/recovery.test.ts` quota cases                                        |
| Two tabs writing concurrently             | Writes are whole-string replacements; the last complete save wins and is valid. A storage event simply replaces the read value; no half state. | `tests/recovery.test.ts` concurrent tab case                                |
| Downgrade (newer schema in old build)     | Classified `damaged` with `reason: "newer-version"`; copy tells the user to open the newer build; nothing is deleted or overwritten.           | `version-newer`, `version-partially-migrated`, migration in-place rehearsal |
| Private-browsing storage vanishes/blocked | Vanished storage becomes `missing` (clean `/create`); throwing storage becomes `unavailable` (storage card). No crash.                         | `tests/recovery.test.ts` and `tests/components/recovery-ui.test.tsx`        |
| Keystore present, metadata missing        | Normal v1 locked wallet (`valid`).                                                                                                             | `valid-keystore-metadata-missing`                                           |
| Metadata present, keystore missing        | `missing` for v1; metadata key preserved.                                                                                                      | `metadata-only-no-keystore`                                                 |
| Future key present, v1 key missing        | `missing` for this build; future key preserved if a v1 wallet is later saved or deleted.                                                       | `future-key-only`                                                           |

## Migration rehearsal

`tests/fixtures/migration-harness.ts` provides `rehearseMigration(storage,
sourceKey, migration, { inPlace })` and a simulated `rehearsalV1ToV2` bump.
The harness:

- refuses non-JSON, non-object, or wrong-version sources;
- writes either in place (models a build that migrates under the same key) or
  side-by-side to `nyx.keystore.v<N>` (keeps rollback possible);
- returns a `run.rollback()` that restores the source and removes/restores the
  target.

Rehearsal tests in `tests/recovery.test.ts` prove that an in-place v2 blob is
read by this v1 build as `damaged`/`newer-version` (fails closed, never
misread), that the side-by-side strategy leaves the v1 wallet loadable, and
that rollback restores the original blob byte-for-byte. The next schema
migration should pass its real migration function and fixture set to the same
harness.

## Known gaps and maintainer proposals

Found while mapping states; none is a crash after this PR, but each is filed
as a follow-up for maintainer review with fixtures attached:

1. **Raw `QuotaExceededError` / private-mode exceptions** propagate from
   `saveKeystore`/`deleteKeystore`/`loadKeystore` as raw DOMExceptions rather
   than typed `StorageUnavailableError` (pinned by `KNOWN GAP` tests in
   `tests/storage.test.ts`). `inspectStoredWallet()` was added alongside them
   so the UI does not crash; wrapping the existing functions would be a small
   `lib/wallet/storage.ts` change with maintainer review.
2. **No cross-tab storage listener.** Another tab's save or logout is picked
   up on the next inspection/navigation, not live. Concurrent writes stay
   whole-blob safe (fixture-tested), but a user with two tabs open could act
   on stale account state. Proposed: listen for `storage` events in
   `WalletProvider` and route stale tabs to `/unlock`.
3. **No dedicated repair route or encrypted-backup download.** Damaged
   recovery lives on `/unlock`; raw export is specified above but not shipped.
4. **Future schema migration is maintainer-only.** This PR supplies fixtures
   and the rehearsal harness, not production migration code.

## Manual verification notes

Worst three states to check in a real browser profile (`npm run dev`, DevTools
→ Application → localStorage → edit `nyx.keystore.v1`):

1. **Truncated JSON** (`{"version":1,"kdf":"PBKDF2`): load `/unlock` → damaged
   card, replace button disabled until checkbox, blob still unchanged in
   DevTools after page load.
2. **Newer schema** (`{"version":2,...}`): load `/unlock` → newer-version
   copy, no password field, no auto-redirect; `/create` shows the damaged
   warning and blocks create/import until acknowledged.
3. **Blocked storage** (DevTools → Application → clear site data, or load in
   private mode with storage blocked): `/unlock` shows "Wallet storage is
   unavailable", not "no wallet" and not damaged.

Record the profile, browser version, observed screens, and screenshots in the
PR. These manual notes are not a substitute for the automated fixture suite.
