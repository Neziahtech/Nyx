# ADR 0004 — Encrypted backup export/import file format design

**Status:** proposed  
**Date:** 2026-12-18

## Context

Nyx currently stores the encrypted wallet blob in `localStorage` under the key
`nyx.keystore.v1`. There is no way to export this blob and import it on another
device or browser. A portable encrypted backup file would let users move Nyx
between browsers/devices without ever handling a plaintext secret. However, a
badly designed format (weak KDF, no versioning, ambiguous errors, metadata
leakage) is worse than none.

This ADR designs the format and UX contract for maintainer implementation.

## Format design

The backup file is a JSON envelope with the following shape:

```json
{
  "version": 1,
  "kdf": "PBKDF2-SHA256",
  "cipher": "AES-GCM",
  "iterations": 600000,
  "salt": "<base64>",
  "iv": "<base64>",
  "ciphertext": "<base64>",
  "authTag": "<base64>",
  "publicKey": "<base64 G-address>",
  "network": "testnet",
  "format": "nyx-backup-v1"
}
```

### Envelope versioning

- `version` is a positive integer bumped for incompatible format changes.
- The initial value is `1`. Future bump to `2` requires a new ADR.
- `format` is a free-form human-readable identifier (`nyx-backup-v1`) that
  allows detection of format mismatches without parsing the inner fields.

### KDF/cipher choices

- Consistent with the existing keystore: `PBKDF2-SHA256` + `AES-256-GCM`.
- `iterations` defaults to `600_000` (the existing `DEFAULT_ITERATIONS`).
- The maintainer may adjust the default; each blob stores its own count.
- No other KDF or cipher is accepted — the format explicitly enumerates the
  allowed values to prevent downgrade.

### Integrity and authentication

- AES-256-GCM provides both confidentiality and authentication.
- The GCM auth tag (16 bytes) is stored alongside the ciphertext.
- Tampering with any byte (ciphertext or authTag) causes decryption to fail,
  which is indistinguishable from a wrong password — deliberately, per the
  existing threat model.
- No separate checksum or MAC is needed; GCM auth covers it.

### Metadata: what is included, what is deliberately excluded

**Included:**

- `version`, `kdf`, `cipher`, `iterations` — for format awareness and KDF
  configuration.
- `salt`, `iv`, `ciphertext`, `authTag` — required for decryption.
- `publicKey` — the account's G-address. Stored in the clear so the import UI
  can identify the wallet before asking for a password. It is not secret but
  is deliberately included to prevent importing a backup into the wrong
  account by mistake.
- `network` — `"testnet"` or `"mainnet"`. Importing a testnet backup into a
  mainnet wallet (or vice versa) should be rejected before any secret is used.
- `format` — format identifier for future compatibility.

**Deliberately excluded:**

- `secretKey` or seed — never written to the file. The ciphertext is the only
  secret carrier.
- `label`, `description`, `note` — free-form text is a vector for social
  engineering and steganography. The format has no field for them.
- `createDate`, `lastModified` — metadata that can aid fingerprinting. If
  needed later, they can be added in a new versioned format.
- Any user-controlled fields that are not cryptographically essential.

### Threat analysis

| Threat                                         | Analysis                                                                                                                                                                                    | Mitigation                                                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Stolen backup file + offline password guessing | The file is AES-256-GCM encrypted with a PBKDF2-derived key. Offline guessing requires 600,000 SHA-256 derivations per guess. Weak passwords remain the practical risk.                     | Enforce minimum password strength (see UX contract). Include `iterations` in the file so future increases are visible.                          |
| Tampered file                                  | GCM auth tag mismatch causes decryption to fail identically to wrong password. No oracle distinguishes "correct blob, wrong password" from "damaged data".                                  | No separate integrity check; GCM handles it. Error message is generic.                                                                          |
| Downgrade attack                               | `version` and `format` fields are read before any decryption. A lower version can be refused or handled with a migration path.                                                              | The import UI checks `version` and `format` first. A future `version 2` can reject `version 1` without attempting decryption if policy changes. |
| Backup for wrong network/account               | `network` and `publicKey` are read before decryption. Mismatch causes immediate rejection with a clear message.                                                                             | Import UI validates `network` matches the target and `publicKey` matches the existing account (or prompts for overwrite).                       |
| Filename/metadata leakage                      | The file format itself contains no identifying metadata beyond `publicKey` and `network`, which are necessary for account identification. Filenames are user-controlled outside the format. | The format stores only `publicKey` and `network`. No account IDs, names, or URLs beyond what is needed.                                         |

### UX contract

#### Export warnings

When the user chooses **Export backup**:

1. Show a warning that the backup file is the _only_ way to recover the wallet
   if the device is lost.
2. Explain that the file is encrypted with a password and cannot be opened
   without it.
3. Offer two password options:
   - **Reuse wallet password** — the same password that unlocks the in-app
     wallet. Rationale: simpler UX, no additional secret to remember. The
     backup password _is_ the wallet password.
   - **Separate backup password** — a distinct password for the backup file
     only. Rationale: if the user reuses the wallet password elsewhere, a
     breach of one does not automatically compromise the other. This is the
     recommended option for threat models where the backup might be stored in
     an untrusted location (e.g., cloud drive).
4. After the user chooses a password and the blob is generated, show the
   filename prompt. Remind the user that the filename is _not_ part of the
   cryptographic envelope — do not store secrets in the filename.

#### Import error taxonomy

Import errors must never reveal whether a password guess was 'close' or whether
an account exists. The error taxonomy is:

| Error type            | Condition                                                                                           | User-visible message                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `INVALID_FORMAT`      | The file is not valid JSON, or missing required fields, or `format` does not match `nyx-backup-v1`. | "The backup file is not a valid Nyx backup."                                                        |
| `UNSUPPORTED_VERSION` | `version` is not `1` and the import UI does not support migration.                                  | "This backup format is not supported. Please create a new backup with the current version of Nyx."  |
| `WRONG_NETWORK`       | `network` does not match the target wallet's network.                                               | "This backup is for a different network. Please ensure Nyx and the backup are on the same network." |
| `WRONG_ACCOUNT`       | `publicKey` does not match the existing wallet's account.                                           | "This backup is for a different account. Please ensure you are importing the correct wallet."       |
| `PASSWORD_INCORRECT`  | Decryption fails (wrong password or tampered file).                                                 | "Could not decrypt the backup with that password. Please check the password and try again."         |
| `STORAGE_UNAVAILABLE` | localStorage is full or unavailable.                                                                | "Could not save the wallet. Please free space and try again."                                       |

All password-related errors use the **same** message (`PASSWORD_INCORRECT`) whether
the password is wrong or the file is tampered — this is by design, per the
existing threat model.

#### Duplicate/overwrite handling

Importing a backup over an existing wallet:

1. If the backup's `publicKey` matches the existing wallet's account:
   - Ask the user: "This backup contains the same wallet already stored. Overwrite?"
   - If yes, replace the stored keystore with the decrypted backup.
   - If no, abort and keep the existing wallet.
2. If the backup's `publicKey` does **not** match:
   - Ask the user: "This backup is for account {publicKey}. Replace the current wallet {existingPublicKey}?"
   - This prevents accidental import of a different wallet.
   - If yes, replace. If no, abort.

#### Password choice: reuse vs separate — rationale

- **Reuse wallet password** is the default and simplest path. The user already
  knows this password; no new secret is introduced. The backup blob is encrypted
  with the same KDF parameters as the in-app keystore.
- **Separate backup password** is recommended when the backup will be stored in
  an untrusted location (e.g., synced to a cloud drive). It reduces the impact
  if the password database is compromised independently of the wallet.
- The choice is recorded in the blob's `iterations` field: if the user selects
  a separate password, the maintainer may choose to use a higher iteration
  count for the backup alone, but this is an implementation decision.

### Interoperability stance

- **Nyx-only format**. The format is designed for Nyx export/import. It is not
  intended as a SEP (Stellar Enhancement Pro) or cross-wallet standard.
- **Explicit non-goals**:
  - Interoperability with other wallets (e.g., Voyager, Trust Wallet).
  - Migration from old format blobs stored in `localStorage` (those use the
    same AES-256-GCM/PBKDF2 pattern but may have different field ordering; a
    separate migration script is outside this ADR).
  - Human-readable decryption without the Nyx app.
- **SEP-style standards** are out of scope. If the maintainer later wishes to
  publish a SEP, this ADR can be referenced as the Nyx-specific foundation.
- **Test vectors** for valid, tampered, wrong-password, and future-version
  files should be specified in a follow-up implementation task. The ADR defines
  the expected shapes so test vectors can be generated programmatically.

## Implementation notes for the maintainer

1. The format JSON can be serialized/deserialized with `JSON.parse` /
   `JSON.stringify`. No binary escaping is needed beyond the base64 fields.
2. The import flow should read the envelope fields _before_ attempting
   decryption. This enables the error taxonomy above without exposing secret
   material.
3. The export flow reuses the existing `encryptSecretKey` / `decryptSecretKey`
   functions from `lib/wallet/keystore.ts` with the same parameters.
4. The `iterations` field in the blob should be checked against a minimum
   acceptable value (the current `MIN_ITERATIONS` constant, defaulting to
   `600_000`). If the blob has fewer iterations, the import UI may warn the
   user that the KDF is弱化 but still attempt decryption — the user chose the
   original password with those parameters.
5. No new dependencies are needed. The existing `crypto.subtle` API provides
   AES-GCM and PBKDF2.

## Acceptance criteria

- [ ] Format is versioned and authenticated; tampering is detectable before any
      secret is used (GCM auth tag covers ciphertext).
- [ ] Offline-guessing resistance is analysed honestly against password strength
      (600,000 PBKDF2 iterations per guess; weak passwords are the practical risk).
- [ ] No plaintext secret or seed appears in the file, filename, or metadata.
- [ ] Import errors never reveal whether a password guess was 'close' or leak
      account existence (single generic `PASSWORD_INCORRECT` message for all
      decryption failures).
- [ ] Specified test vectors cover valid, tampered, wrong-password, and
      future-version files (defined in a follow-up implementation task).

## Unresolved questions for maintainer review

1. **Password policy**: Should the backup password have the same minimum length
   (12 characters) as the wallet password, or a different requirement? If
   different, what is the rationale?
2. **KDF parameter adjustments**: If a separate backup password is used, should
   the iteration count be higher than the wallet default? Who decides the
   new default?
3. **Cloud drive UX**: Should the export flow include a warning if the user
   chooses to save the backup to a cloud-synced directory? What text?
