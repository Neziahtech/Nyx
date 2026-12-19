# ADR 0003 — Multi-account model: labels, switching, and per-account isolation

- **Status:** proposed — awaiting maintainer sign-off
- **Date:** 2026-12-19
- **Supersedes:** none. Extends [ADR 0001](0001-self-custody-keys.md) (self-custody
  keys), whose "Deferred" note already lists multi-account support.
- **Implementation:** design only. Keystore/session/storage migration code is
  maintainer-only per [docs/wave.md](../wave.md); this ADR defines the model
  and the follow-up split.

## Summary

Nyx currently has exactly one account per stored wallet. Multi-account support
should be a **single encrypted vault unlocked by one password**, containing
one or more account entries keyed by their public key. User labels are
display metadata only: the full public key is the identity, and every
send/trustline confirmation shows both label and fingerprint. Switching
accounts is explicit in the Header, blocked while a transaction is under
review, and clears an unsent draft only after confirmation. Locking clears
every account key at once. Storage schema v2 wraps the existing v1 blob in a
per-account vault with a side-by-side, fail-closed migration and a documented
rollback story.

## 1. Single-account assumption inventory

Every place found that assumes one wallet/account. Line numbers move; symbols
are the stable reference.

### Wallet core (read-only reference for maintainers)

| File                     | Assumption                                                                                                                                                                                                                                                      |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib/wallet/storage.ts`  | One fixed key `nyx.keystore.v1`; one `EncryptedKeystore` value per origin; `saveKeystore` overwrites the one blob; `deleteKeystore` deletes the only wallet; `loadKeystore`/`inspectStoredWallet` return one state; no account list or active-account metadata. |
| `lib/wallet/keystore.ts` | `EncryptedKeystore` carries one `publicKey`; `encryptSecretKey`/`decryptSecretKey` handle one secret; `KEYSTORE_VERSION = 1`; no per-account envelope or watch-only entry. Maintainer-only.                                                                     |
| `lib/wallet/wallet.ts`   | `finalizeWallet` saves one blob and replaces any existing wallet; `unlockWithPassword` decrypts one secret into the session; `storedPublicKey` returns one G-address; `logoutWallet` deletes the only stored wallet.                                            |
| `lib/wallet/session.ts`  | Module singleton holds one `keypair`; `getPublicKey()` returns one address; `unlockSession` accepts one secret; `lockSession` clears one key; no active-account concept. Maintainer-only.                                                                       |

### Provider, gate, and routes

| File                            | Assumption                                                                                                                                                                                                                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components/WalletProvider.tsx` | Context exposes one `publicKey`, one `account`, one `balances`, one `reserve`, one `notFunded`, one `fetchedAt`, one `error`; `refresh(key?)` loads one address; `signAndSubmit` signs via the single session key; `lock`/`logout` act on one wallet. No `activeAccountId` or account list. |
| `components/WalletGate.tsx`     | Routes only on wallet presence/lock/damage; no per-account route guard or per-account lock state.                                                                                                                                                                                           |
| `app/page.tsx`                  | Dashboard renders one `BalanceList` and one `HistoryList` from the single wallet context.                                                                                                                                                                                                   |
| `app/send/page.tsx`             | Renders one `SendForm`; no account banner or switch guard around the form.                                                                                                                                                                                                                  |
| `app/receive/page.tsx`          | Renders one `ReceiveCard` for the single `publicKey`.                                                                                                                                                                                                                                       |
| `app/trustlines/page.tsx`       | Renders one `TrustlineManager` for the single account.                                                                                                                                                                                                                                      |
| `app/unlock/page.tsx`           | `inspectStoredWallet` yields one `publicKey`; shows one short stored address and one password box; no account grouping or watch-only distinction.                                                                                                                                           |
| `app/create/page.tsx`           | `replacing` is a boolean for one stored wallet; creates/imports one secret key; no "add another account" flow.                                                                                                                                                                              |
| `app/status/page.tsx`           | Exports a summary for one `publicKey` and one balance set; export is disabled unless that single account is unlocked and loaded.                                                                                                                                                            |
| `app/streams/page.tsx`          | Stream readiness checks `connectedAccount` = single `publicKey`.                                                                                                                                                                                                                            |
| `app/anchors/page.tsx`          | Anchor deposit/withdraw flows use the single `publicKey` and its balances/trustlines.                                                                                                                                                                                                       |
| `app/contracts/page.tsx`        | Contract form is bound to the single `publicKey`.                                                                                                                                                                                                                                           |
| `app/market/page.tsx`           | Orderbook derives pairs from the single `balances` set.                                                                                                                                                                                                                                     |
| `app/swap/page.tsx`             | Swap quotes derive held assets from the single `balances` set.                                                                                                                                                                                                                              |

### Components listed in the issue (and other wallet consumers)

| File                                             | Assumption                                                                                                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `components/Header.tsx`                          | Shows one truncated `publicKey`; one **Lock** and one **Log out**; logout dialog names one account; no account switcher or active-label indicator.                                                                           |
| `components/BalanceList.tsx`                     | Renders one `balances` array and one reserve; Friendbot funding posts the single `publicKey`; no account label or "unfunded account in a funded vault" state.                                                                |
| `components/HistoryList.tsx`                     | Fetches history for one `publicKey`; one `entries`/`cursor` stream; resets on `publicKey` change; no per-account cache or label in rows.                                                                                     |
| `components/SendForm.tsx`                        | Reads one `publicKey`, `account.sequence`, and `balances`; builds/signs as the single account; review has no "From" row; no switch guard while review/sending is open; sequence-conflict refresh reloads the single account. |
| `components/ReceiveCard.tsx`                     | Shows one `publicKey` QR/copy/explorer link; no account label or "switch account" indication.                                                                                                                                |
| `components/TrustlineManager.tsx`                | Operates on one `publicKey`/`account`/`balances`; remove-confirmation keyed by issuer only; `AssetSearch` trusted issuers come from the single account; limits dashboard receives one account.                               |
| `components/TrustlineLimitsDashboard.tsx`        | Takes one `account`/`balances` snapshot and one `fetchedAt`.                                                                                                                                                                 |
| `components/AnchorFlow.tsx`                      | Uses one `publicKey`, `balances`, `notFunded`; anchor transactions are bound to that account.                                                                                                                                |
| `components/StreamViewer.tsx`                    | Readiness uses one `connectedAccount` and its `balances`.                                                                                                                                                                    |
| `components/ContractInvokeForm.tsx`              | Invokes with one `publicKey`.                                                                                                                                                                                                |
| `components/OrderbookViewer.tsx`                 | Derives held/trusted pairs from one `balances` array.                                                                                                                                                                        |
| `components/SwapQuoteExplorer.tsx`               | Derives source assets from one `balances` array.                                                                                                                                                                             |
| `components/AddressBook.tsx` / `lib/contacts.ts` | Contacts are stored globally per origin (`nyx.contacts`), not scoped to an account. Multi-account can keep sharing them, but the UI must not imply a saved nickname is verified for a specific account.                      |

### Other assumptions worth noting

- `tests/fixtures/storage-fixtures.ts` and `tests/components/*` fixtures model
  one `FIXTURE_PUBLIC_KEY` per blob; v2 fixtures will hold an `accounts` array.
- `e2e/helpers/wallet.ts` seeds one `nyx.keystore.v1` blob and expects one
  header address.
- `docs/testing-checklist.md`, `docs/security.md`, `README.md` describe
  "the wallet"/"the account" in the singular.
- Horizon calls in `lib/stellar/account.ts` (`loadAccount(address)`) and
  `lib/stellar/payments.ts` (`fetchHistoryPage(publicKey, cursor)`) are
  already address-parameterized, so they need no multi-account API change —
  the UI/provider just needs to pass the active account and reset per-account
  state on switch.

## 2. Decisions

### 2.1 One password unlocks all accounts

**Decision:** One vault password encrypts one v2 envelope containing every
account entry. Unlocking derives the key once (PBKDF2-SHA256, 600,000
iterations, one random salt and IV per vault write) and decrypts the whole
payload into memory. There is no per-account password and no partially
unlocked vault.

**Why:** A single derivation keeps unlock time predictable, makes "locked"
unambiguous (nothing decrypted for any account), and avoids N password-entry
prompts or per-account recovery confusion. The existing user promise — "your
password protects the wallet stored in this browser" — stays true.

**Alternatives rejected:**

- _Per-account passwords._ N derivations, partial unlock states ("savings is
  unlocked but spending is locked"), a larger phishing surface (multiple
  password prompts), and deletion/change-password flows that can strand
  accounts. Also complicates issue #19's single locked-reason model.
- _One keypair plus derived paths/sub-accounts._ Not requested; Stellar
  accounts are separate keypairs with separate on-chain state. Out of scope.

**Tradeoff:** One compromised password exposes all accounts in the vault, just
as one password currently protects the single key. Mitigations stay the same
(strong password, 5-minute auto-lock, explicit confirmation); each account
still has its own secret-key backup and can be moved to a separate browser
profile/vault if stronger separation is needed. Password change/re-encryption
would re-encrypt the whole vault (maintainer feature, not in this ADR).

### 2.2 Account identity and label rules

**Decision:** The full 56-character G-address is the immutable account ID.
Labels are mutable display metadata stored inside the encrypted payload.
Every account surface shows `label` **and** a fingerprint; no signing or
transfer decision is ever bound to a label alone.

Label rules (enforced on create, rename, import, and migration):

1. **Normalize and trim:** Unicode NFC, trim leading/trailing whitespace.
   The stored label is the normalized value.
2. **Length:** 1–32 Unicode code points (not bytes, not grapheme-only).
   Reject empty, whitespace-only, and >32 with a specific inline error.
3. **Allowed characters:** letters, digits, spaces, `-`, `_`, and `.`.
   Reject control characters, format/zero-width/bidi-override characters
   (Unicode `Cc`, `Cf`, `Cs`, `Co`, `Cn`, line/paragraph separators), emoji
   and symbols.
4. **Single script:** all letters in a label must belong to one Unicode
   script (Latin, Cyrillic, Greek, …). Mixed-script labels are rejected
   (`"Nух"` with Cyrillic `у` cannot impersonate "Nyx"). Digits, spaces, and
   the punctuation above are allowed in any script.
5. **No address or secret lookalikes:** reject a label that is (or is only
   punctuation around) a `G…`, `S…`, or `M…` StrKey shape, or starts with
   `S` followed by 20+ base32 characters. A pasted secret key in the label
   field is rejected without echoing it, mirroring asset-search handling.
6. **No reserved/system role names:** case-insensitively reject labels whose
   normalized form is `Nyx`, starts with `Nyx `, or equals/contains a
   reserved role word (`support`, `official`, `admin`, `verified`,
   `system`, `wallet`) as the whole label. These are common impersonation
   labels; users can still choose `My savings`, `Project`, etc.
7. **Uniqueness with confusables:** labels must be unique across the vault
   after NFKC, case-folding, diacritic removal, and a small in-repo
   Latin/Greek/Cyrillic confusable map (e.g. Cyrillic `а`→`a`, `е`→`e`,
   `о`→`o`, `р`→`p`, `с`→`c`, `х`→`x`, `і`→`i`). Duplicate labels and
   homoglyph duplicates are rejected with: "That label is already used.
   Choose a different label so you can tell accounts apart." Rule 4 already
   blocks mixed scripts; the map catches single-script Greek/Cyrillic labels
   that fold onto Latin ones.
8. **Defaults:** a migrated v1 account is labelled `Primary` (or `Account 1`
   if maintainers prefer; pick one and use it consistently). New accounts
   default to `Account N` where `N` is the next unused number, never derived
   from the key prefix (which could be mistaken for an address).
9. **Legacy/duplicate labels on load:** if a stored vault contains duplicate
   or rule-violating labels (older build, tampering, migration bug), the UI
   appends the short fingerprint to every duplicate/violating label
   (`Savings (GABCDE…WXYZ)`), flags it for rename, and never uses the bare
   label in review/confirm. Loading is not blocked; signing still requires
   the explicit fingerprint display.

### 2.3 Default account and switching behaviour

- **Active account:** persisted as non-secret `activePublicKey` in the v2
  envelope (and kept in provider memory). On unlock, it must match an
  account in the decrypted payload; if missing or mismatched, fall back to
  the first valid account and show a one-time notice. Never trust the
  plaintext value for signing — it selects a row whose secret comes from the
  verified payload.
- **Switcher location:** Header always shows `label` + fingerprint
  (`GABCDE…WXYZ`) on every unlocked screen and opens a labelled account
  menu. On `/unlock` the locked screen keeps existing behaviour: only the
  active account's short address is shown; no account count or other labels
  are revealed while locked.
- **Switching is immediate only for read-only views** (Dashboard, Receive,
  History, Market, Swap, Streams, Status). Draft form state and per-account
  caches are reset; the new active account's data loads.
- **Switching mid-send:** `SendForm` snapshots the active account ID when
  entering review and while `stage === "review" | "sending"`. The switcher
  is disabled during review/sending with an explanation ("Finish or go back
  from this payment before switching accounts"). On the form stage with
  unsaved input (destination, amount, memo, asset, federation confirmation,
  or address-book selection), switching opens a confirmation dialog: "Switch
  to <label>? This unsent form will be cleared." Cancel keeps the current
  account; Confirm clears the form (no draft is carried across accounts and
  nothing is persisted). A half-filled form is never migrated to another
  account. If the session locks, existing non-persistence applies: no
  amount or secret is stored to restore the form (issue #19).
- **Switching mid-trustline:** `TrustlineManager` resets inline
  remove-confirmation and any error/result state when the active account
  changes; while a submit is pending the switcher is disabled, and the
  transaction is built from the account ID captured at click time. If the
  captured ID is no longer active when the promise settles, the result is
  shown with the old label/fingerprint and the form stays on the new account.
- **Receive:** shows active label, full address, QR, copy, and explorer link.
  Switching updates all four; copy copies the full address shown.
- **Confirmation identity:** every signing confirmation (send, trustline
  add/remove, contract invoke, anchor flow) includes a **From** row with
  label + short fingerprint and the full address in monospace. Send review
  already shows the full destination; From is added at the top. Labels are
  auxiliary; the address is the checkable value.

### 2.4 Lock, unlock, logout, and deletion semantics

| Event                         | Semantics with multiple accounts                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unlock                        | One password decrypts the whole v2 payload. On success, all account secrets are in memory; active account selects the default view. No account can be individually unlocked.                                                                                                                                                                                                     |
| Lock (manual/idle/tab close)  | Clears all decrypted secrets for all accounts at once. Labels and account list disappear from memory. Only the active account's short address may display on `/unlock` (same as today). No per-account lock indicators.                                                                                                                                                          |
| Wrong password / damaged blob | Fails for the whole vault. There is no partial unlock; a damaged v2 blob is `damaged` per issue #33. Restore individual accounts from their secret-key backups (creating/importing a new wallet replaces the damaged vault only after explicit confirmation).                                                                                                                    |
| Watch-only account            | Stored in the vault as `{ publicKey, label, watchOnly: true }` with no secret. It unlocks with the vault; Receive/History/Balances work; Send, Trustlines add/remove, Contract invoke, and Anchor flows are disabled with "Watch-only account — switch to an account you hold the key for." It never prompts for a secret key.                                                   |
| Rename                        | Requires unlocked vault; validates label rules; updates encrypted payload (re-encrypts vault with a fresh salt/IV); active key and secrets unchanged. Renaming the active account updates the Header immediately.                                                                                                                                                                |
| Delete inactive account       | Requires unlocked vault + explicit confirmation naming label and fingerprint. Removes that entry from the vault; active account unaffected. If it had a secret, remind user the backup is required to restore; no backup prompt is required because other accounts stay.                                                                                                         |
| Delete active account         | Requires explicit confirmation naming label + fingerprint. Removes it, then selects the next default (most recently active remaining account, else first). If accounts remain, route stays and a notice names the new active account. If none remain, the vault is empty: confirm with the logout-level warning (backup required), delete the vault key, and route to `/create`. |
| Logout                        | Deletes the whole vault (all accounts) after the existing acknowledgement dialog, updated to name the active account and count ("This deletes 3 accounts stored in this browser"). One acknowledgement covers all; the dialog lists labels + fingerprints read-only before confirming.                                                                                           |
| Add account                   | From the account switcher: "Import secret key" or "Create new account". Both require the vault unlocked (already have password) and validate/derive; creating a new keypair shows the one-time secret backup before adding. The vault re-encrypts and saves atomically; failure keeps the old vault intact.                                                                      |
| Add watch-only account        | From the switcher: enter a G-address; validate checksum; label rules apply; stored without secret.                                                                                                                                                                                                                                                                               |

**Deleting the currently selected account** never leaves the UI pointing at
a stale address: selection moves to a defined fallback or to `/create` when
the vault becomes empty.

### 2.5 Wrong-account send prevention (designed in, not bolted on)

1. **Persistent indicator:** Header switcher on every unlocked screen and
   "Sending from" row at the top of the send form showing label + fingerprint.
2. **Review/confirm shows From + To:** both full addresses (To already full;
   From full + short fingerprint) and the active account label. Confirm
   button text includes the network and the From label where space allows:
   `Confirm and send from <label> on <network>`; the label is also repeated
   in the review card.
3. **Snapshot at review:** the account ID/sequence used for the transaction
   is captured when entering review; if the active account changes before
   confirm (e.g. another tab/extension or programmatic change), confirm
   blocks with "The active account changed. Review the payment again." and
   returns to the form without signing.
4. **No cross-account draft carry:** switching clears unsent send form input
   only after confirmation (section 2.3); the new form always starts empty.
5. **Watch-only active:** send button disabled with an inline explanation;
   review cannot be reached.
6. **Trustline/contract/anchor confirmations** show the same From identity;
   remove confirmation resets on switch; contract/anchor actions are disabled
   for watch-only.
7. **Unfunded vs funded:** each account has its own `notFunded`, reserve, and
   balance state. Switching to an unfunded account shows the unfunded empty
   state with Friendbot (testnet) and does not reuse the previous account's
   balance. Switching while the previous fetch is in flight uses a request
   token so stale responses are discarded (same pattern as HistoryList).

## 3. Storage and schema migration proposal (maintainer-only implementation)

This is a proposal for `lib/wallet/keystore.ts`, `session.ts`, and
`storage.ts`. Nothing here is implemented by this docs PR.

### 3.1 Proposed v2 envelope

```json
{
  "version": 2,
  "kdf": "PBKDF2-SHA256",
  "cipher": "AES-GCM",
  "iterations": 600000,
  "salt": "<base64 vault salt>",
  "iv": "<base64 vault IV>",
  "ciphertext": "<base64 AES-GCM of VaultPayload JSON>",
  "activePublicKey": "G..."
}
```

Encrypted `VaultPayload` (inside `ciphertext`):

```ts
interface VaultPayloadV2 {
  accounts: Array<{
    publicKey: string; // G-address, immutable ID
    label: string; // validated user label
    secretKey?: string; // absent when watchOnly
    watchOnly: boolean;
    addedAt: string; // ISO timestamp, display only
  }>;
}
```

- One PBKDF2 derivation per unlock; one AES-GCM encryption/decryption per
  vault read/write. Each save uses a fresh salt and IV (existing keystore
  hygiene) and re-encrypts the whole payload.
- `activePublicKey` is the only plaintext added; it is non-secret and is
  verified against the decrypted payload on unlock. Labels, other account
  public keys, and watch-only flags stay encrypted so a locked observer
  learns no account inventory beyond the existing short-address display.
- Labels inside the payload are validated on read; duplicates/violations are
  displayed with fingerprint suffixes (section 2.2 rule 9) rather than
  blocking unlock.
- `KEYSTORE_VERSION` becomes `2`. Unknown newer versions continue to map to
  `damaged`/`newer-version` (issue #33) and are never overwritten.

### 3.2 Migration from v1 (on unlock)

Migration cannot happen before the password is known because v2 requires
encrypting the payload under the password-derived key. Proposed flow:

1. Build detects `nyx.keystore.v1` valid and no valid `nyx.keystore.v2`.
2. On successful v1 password unlock, decrypt the v1 secret and build a v1
   vault payload with one account: `label: "Primary"` (or `"Account 1"`),
   `activePublicKey = v1 publicKey`.
3. Encrypt to a v2 blob and write it to `nyx.keystore.v2` while **keeping
   `nyx.keystore.v1` untouched**.
4. Read back and decrypt `nyx.keystore.v2` with the same in-memory password
   to verify byte-for-byte payload integrity.
5. Only after verification, delete `nyx.keystore.v1` and continue the session
   with the v2 payload.
6. If step 3/4 fails (quota, storage denied, verification mismatch): delete
   any partial v2 key if present, keep v1 untouched, continue the unlocked
   session from v1, and show a non-blocking notice ("This browser could not
   upgrade the wallet format; your wallet is unchanged"). Retry on next
   unlock. No account data is lost.

If both v1 and v2 exist (crash between step 3 and 5, or a stale tab): the new
build prefers a valid v2, verifies it, then deletes v1 only while v1 matches
the single-account migration source or after safe verification; old builds
still reading v1 must be considered during rollout (see rollback). If v2 is
present but damaged, fail closed as `damaged` rather than falling back to v1
silently (v1 could be stale); the damaged screen guides restore/backup.

### 3.3 Rollback and downgrade

- **Failure before swap:** v1 remains authoritative; rollback is automatic
  (delete failed v2, keep v1).
- **Crash with both keys:** v2 is checked first; if valid and verified,
  complete the swap; if invalid, treat as damaged, never delete v1
  automatically.
- **Downgrade to an older v1 build after swap:** v1 build sees no v1 key (or
  only v2 key) and reports `missing`/`newer-version` depending on keys present;
  with the issue #33 state model it must show recovery/damaged guidance and
  never overwrite v2. Because knobs cannot be recovered without a backup, the
  release plan must either (a) keep the migration behind a release where
  rollback is build-level and documented as "restore secret keys", or (b)
  provide a maintainer-reviewed v2→v1 export for single-account vaults. An
  automatic downgrade is **not** safe once more than one account exists (v1
  can hold only one key), so rollback for multi-account vaults is: restore
  each account from its secret-key backup. This is stated honestly in release
  notes and the damaged-state UX.
- **Pre-migration backup recommendation:** before enabling v2 writes in a
  release, extend the issue #33 encrypted-backup evaluation so users can
  download their encrypted v1 blob; the blob is already encrypted and safe to
  store offline, but still requires the password.

### 3.4 Storage layout and issue #33 harness reuse

- v2 continues the `nyx.keystore.v<N>` prefix (`nyx.keystore.v2`), keeping
  sibling keys (`v1`, `v3`, `meta`) untouched on save/delete.
- `inspectStoredWallet()` gains a `valid-v2` shape (or a versioned valid
  result) while keeping the same `missing`/`damaged` (`invalid-json`,
  `invalid-shape`, `unsupported-version`, `newer-version`)/`unavailable`
  outcomes; v1 blobs remain migratable.
- `tests/fixtures/storage-fixtures.ts` and
  `tests/fixtures/migration-harness.ts` (issue #33) are reused:
  - Add v2 valid fixtures (single account, multiple accounts, watch-only,
    duplicate labels, activePublicKey missing/mismatched, malformed inner
    payload).
  - The real v1→v2 migration function is passed to `rehearseMigration` in
    side-by-side and in-place modes; assertions must prove old-build
    `newer-version` fail-closed, verification failure preserves v1, crash
    between writes completes on next unlock, and rollback restores v1
    byte-for-byte.
  - Fixture hygiene stays: no real secrets; synthetic keys only.

## 4. Threat and UX analysis

| Risk                                            | Mitigation in this model                                                                                                                                                                                                                |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrong-account send                              | Persistent Header indicator + From row on form/review/confirm; switcher disabled during review/sending; snapshot account ID at review and block if active changed; form cleared on switch after confirmation; watch-only send disabled. |
| Label impersonation / lookalike Unicode         | Full public key always shown with label; single-script rule, NFKC + confusable-fold duplicate check, reserved role names, address/secret-shaped labels rejected, duplicate legacy labels get fingerprint suffixes.                      |
| Duplicate labels                                | Rejected at input after case/confusable folding; loaded duplicates flagged and fingerprinted; never used as sole confirmation identity.                                                                                                 |
| Locked-state account inventory leak             | Only `activePublicKey` plaintext; locked `/unlock` keeps showing only that short address; labels and account list stay encrypted; `/status` help stays public but shows no account data.                                                |
| Partial unlock confusion / lock-state ambiguity | One password/one vault; lock clears all keys; no per-account unlock state; one lock reason (issue #19).                                                                                                                                 |
| Watch-only confusion                            | Distinct `watchOnly` flag; signing actions disabled with clear copy; receive works; no secret key requested; still counts as an account for labels/switching/deletion warnings.                                                         |
| Deleting active/last account                    | Confirmation names label + fingerprint; active selection moves to defined fallback or `/create` when empty; deleting last account uses logout-level warning before vault deletion.                                                      |
| Unfunded vs funded accounts                     | Per-account `notFunded`/balances/reserve; no reuse of previous account state; request tokens discard stale fetches after switch.                                                                                                        |
| Migration failure/crash/quota                   | Side-by-side v1/v2, verify-before-delete, v1 preserved on any failure, partial v2 removed on failure, damaged v2 fails closed, rollback documented as restore-from-backup for multi-account; fixtures + harness cover all paths.        |
| One password compromise exposes all accounts    | Accepted tradeoff of 2.1; strong-password UX, auto-lock, explicit confirmations, per-account backups remain; users wanting isolation can keep separate vaults/browsers.                                                                 |
| Address book sharing across accounts            | Contacts remain origin-scoped (not account-scoped); review always shows full destination and warns nicknames are labels, not verified identities; no change to federation's full-address confirmation.                                  |

## 5. Edge-case decisions (explicit)

- **Switching account with a half-filled send form:** confirmation dialog;
  Confirm clears the form and switches; Cancel stays; review/sending blocks
  switching; nothing persisted.
- **Two accounts with identical labels:** prevented by label rules
  (case/confusable-insensitive uniqueness). If encountered in stored data,
  both get fingerprint suffixes and a rename prompt; signing still shows
  full address.
- **Deleting the currently selected account:** delete confirmation names
  label + fingerprint; after deletion select fallback (most recently active
  remaining, else first); if none remain, logout-level confirmation and
  `/create`.
- **One account unfunded while another funded:** independent states; Header
  indicator shows active account; dashboard shows unfunded Friendbot flow
  only for the unfunded active account; no balance from the funded account
  is ever displayed under the unfunded label.
- **Watch-only active account:** receive allowed; send/trustline/contract/
  anchor disabled with explanation; switch to a signing account.
- **Locked screen:** still shows only the active account's short address;
  no list of accounts, labels, count, or other addresses.

## 6. Proposed follow-up implementation issues

Split so maintainer-only key/session work stays separate from UI work.
Complexity uses the Wave scale (Trivial 100 · Medium 150 · High 200).

### Maintainer-only (keystore/session/storage)

| #   | Proposed issue                                                                                                   | Complexity | Files (maintainer)                                                |
| --- | ---------------------------------------------------------------------------------------------------------------- | ---------- | ----------------------------------------------------------------- |
| M1  | feat(wallet): v2 encrypted vault envelope (PBKDF2 + AES-GCM multi-account payload)                               | High       | `lib/wallet/keystore.ts`, tests                                   |
| M2  | feat(wallet): session returns all account keys, active selection, lock clears all, sign by account ID            | High       | `lib/wallet/session.ts`, `tests/session.test.ts`                  |
| M3  | feat(wallet): v1→v2 migration with verify-before-delete, failure preservation, and rollback runbook              | High       | `lib/wallet/storage.ts`, `lib/wallet/wallet.ts`, fixtures/harness |
| M4  | test(wallet): v2 corruption/migration fixtures via issue #33 harness (watch-only, duplicate labels, mixed v1/v2) | Medium     | `tests/fixtures/*`, `tests/recovery.test.ts`                      |

### UI (can follow the interfaces in sections 2–3; mock active-account context until M2 lands)

| #   | Proposed issue                                                                                                                         | Complexity |
| --- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| U1  | feat(ui): Header account switcher with persistent label + fingerprint indicator and active account context                             | Medium     |
| U2  | feat(ui): SendForm From identity, switch guards (clear draft with confirm; block during review/sending), active-account snapshot check | High       |
| U3  | feat(ui): ReceiveCard account label + fingerprint and copy/QR per active account                                                       | Trivial    |
| U4  | feat(ui): TrustlineManager account context, reset confirm on switch, labels in remove/add confirmations                                | Medium     |
| U5  | feat(ui): WalletProvider active account state, per-account cache reset + request tokens, Header logout count                           | High       |
| U6  | feat(ui): label validation module (NFC, script, confusables, reserved names, length) + unit/component tests                            | Medium     |
| U7  | feat(ui): add/rename/delete account dialogs, watch-only read-only states, last-account warning                                         | Medium     |
| U8  | docs(ui): manual testnet walkthrough for multi-account switching, deletion, watch-only, and E2E coverage                               | Trivial    |

Dependencies: U1–U2/U5 depend on M2's session/context interface; U6 can be
built first as a pure `lib/account-label.ts` module; U3/U4/U7 can develop
against a mock context. Each UI issue must include tests and no keystore/
session internals.

## 7. Design review walkthrough (docs-only PR)

Review these flows per account state before implementation starts:

1. **Fresh vault → add second account:** create v1 wallet (existing flow),
   add account, switch, check Header indicator and dashboard reset.
2. **Send flow per account state:** funded active, unfunded active, watch-only
   active, half-filled form then switch (confirm clears), review then switch
   (disabled), lock mid-form (cleared, no persistence).
3. **Receive:** active label + full address + QR updates on switch; copy
   matches displayed address.
4. **Trustline:** add/remove confirmation shows From identity; remove
   confirmation resets on switch; pending submit blocks switch.
5. **Delete:** inactive delete, active delete with fallback, last account
   delete → logout-level warning → `/create`.
6. **Locked-state privacy:** only active short address on `/unlock`; no
   account count/labels/other addresses; `/status` shows no account data.
7. **Migration rehearsal:** v1 fixture → v2 side-by-side; failure keeps v1;
   in-place newer build shows `newer-version` on old build; rollback restores.

## 8. Maintainer sign-off

| Role        | Name                     | Decision | Date       |
| ----------- | ------------------------ | -------- | ---------- |
| Contributor | Daveeee-tech             | Prepared | 2026-12-19 |
| Maintainer  | NoctraHQ Nyx maintainers | Pending  | —          |

Sign-off confirms: one password for all accounts (2.1), label rules (2.2),
switch/mid-flow guards (2.3), lock/delete semantics (2.4), wrong-account send
mitigations (2.5), and the v2 migration/rollback plan (3). Sign-off is
recorded here after maintainer review; this PR does not implement keystore,
session, or migration code.
