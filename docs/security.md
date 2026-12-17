# Security

This is the developer-facing security document. The user/reporting-facing
version is [SECURITY.md](../SECURITY.md).

> Status: Nyx holds user keys (encrypted) and has **not** had a professional
> security review. It is testnet-only until one has happened.

## Key handling

- Nyx is **self-custody**: the keypair is generated in the user's browser
  (`Keypair.random()`) or imported from a secret key the user pastes, and is
  encrypted before it ever touches storage. All key material is confined to
  `lib/wallet/` — `keystore.ts` (crypto), `storage.ts` (encrypted blob only),
  `session.ts` (in-memory unlocked key), and `wallet.ts` (lifecycle). No
  other module accepts, stores, or transmits a secret key.
- **Encryption:** AES-256-GCM with a key derived from the user's password via
  PBKDF2-SHA256 at 600,000 iterations, a random 16-byte salt and random
  12-byte IV per encryption. The stored blob (`nyx.keystore.v1` in
  localStorage) contains version, KDF/cipher names, iteration count, salt,
  IV, ciphertext, and the public key (non-secret, so the unlock screen can
  identify the wallet). The plaintext key is never persisted anywhere, never
  logged, never placed in a URL, and never sent to any server — the app has
  no backend and Horizon never sees the key, only the signed transaction.
- **GCM authentication** means a wrong password and a tampered blob fail
  identically, and the UI deliberately shows one generic message; there is
  no oracle distinguishing "correct blob, wrong password" from "damaged
  data".
- **Session:** after unlock, the keypair lives only in a module variable. It
  is cleared on **Lock**, by the 5-minute inactivity auto-lock, on tab close
  (memory disappears; a `beforeunload` hook clears it eagerly), and on
  **Log out**, which additionally deletes the stored blob.
- **One-time exposure by design:** the create screen displays the secret key
  exactly once for backup, held only in component state, and requires an
  explicit "I've saved my secret key" confirmation before the password step.
- No secret keys, passphrases, or tokens belong in `.env` — the only
  required variable (`NEXT_PUBLIC_STELLAR_NETWORK`) is public and inlined
  at build time.

## Trust model

| Component                  | Trust assumption                                                                                                                                            |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The user's device          | Trusted for OS/browser integrity. A compromised device (keylogger, malicious extension, XSS) can capture the password or an unlocked session                |
| The user's password        | The sole secret protecting the stored key; there is no recovery path other than the secret key backup                                                       |
| Horizon (SDF public nodes) | Trusted for reads; transaction outcomes are verifiable via explorer links                                                                                   |
| Network passphrase         | Bound at build time in `config.ts`; `signTransactionXdr` parses the XDR under that passphrase, so a transaction built for another network cannot be signed  |
| Assets the user trusts     | The user chooses; UI surfaces the issuer address for every non-native asset so a fake asset with a copied code is visible                                   |
| Federation domains         | Whoever controls a domain's stellar.toml/federation server controls where its names resolve; Nyx binds answers to the typed domain and demands confirmation |

## Threat review

**1. Transaction tampering between build and sign.**
The unsigned XDR is opaque and complete: operations, destination, amount,
memo, sequence, fee, and time bounds are all fixed before signing. Nyx shows
those same values on the review screen and signs only after the user
confirms. The 30-second timeout (`setTimeout(30)`) bounds replay of a stale
build.

**2. Wrong-network signing.** The transaction is parsed from XDR against
`stellarConfig.networkPassphrase` inside `signTransactionXdr` before the key
signs it, so a blob built for another network fails there rather than being
signed.

**3. Stolen stored blob.** The localStorage blob is AES-GCM-encrypted with a
PBKDF2-hardened password; offline cracking requires 600,000 SHA-256
derivations per guess. Weak passwords remain the practical risk — the UI
requires ≥12 characters and shows a strength meter. A leaked blob plus a
weak password is equivalent to a leaked key.

**4. Live-session abuse.** While unlocked, any script running in the page or
anyone at the screen can sign. Mitigations: the short inactivity lock,
signing only behind an explicit confirmation step, and CSP (see **7**).
Locking eagerly on tab close bounds drive-by timing.

**5. Overspend / float rounding.** Amount checks use exact integer
(stroop-scale `BigInt`) comparisons in `validation.ts`; spendable balance
is `total − reserve`, never the raw balance.

**6. Memo smuggling.** Memos are validated to ≤28 UTF-8 bytes both in the
UI and again inside `buildSendTransaction`.

**7. XSS.** Next.js escapes rendered content; no `dangerouslySetInnerHTML`
anywhere. A strict Content-Security-Policy ships in production
(`next.config.mjs`): `default-src 'self'`, no remote or eval scripts, no
frames, no foreign form targets, and `connect-src` limited to same-origin,
the Horizon/Friendbot hosts, and HTTPS generally — the last because
SEP-0002 federation must reach arbitrary user-entered domains (see **10**);
`script-src` stays locked to `'self'`, so the widened connect-src only
matters after an XSS that CSP already failed to stop. XSS remains the main
theoretical path to session abuse and is the highest-priority item for
external review.
`script-src` still allows `'unsafe-inline'`: removing it needs a per-request
nonce, and a nonce is only safe once routes are dynamically rendered — a
build-time nonce baked into prerendered HTML will not match the per-request
header and blocks the whole bundle. That upgrade is tracked, not skipped.
HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` and
COOP ship alongside the CSP; `docs/release.md` requires checking them on the
deployed document, because a header that is configured but not served is
invisible in the UI.

**9. Transient Horizon failures.** Public Horizon rate-limits and returns
5xx under load. Reads retry with bounded exponential backoff on 429/5xx and
connection resets (`lib/stellar/retry.ts`); timeouts are not retried, because
the timeout is our own budget and retrying would leave the UI waiting longer.
Submissions are **never** retried: repeating a signed payment can double-spend
it, so a rejected submission goes back to the review screen instead.

**8. Supply chain.** Exact-pinned dependencies, lockfile committed,
`npm audit --audit-level=high` in CI, Dependabot weekly PRs. Review tiers,
the lockfile-diff reading guide, and the compromised-package runbook live
in [supply-chain.md](supply-chain.md).

**10. Federation spoofing (SEP-0002).** A `name*domain` destination trusts
whoever controls that domain: a compromised or lookalike domain resolves
to an attacker's account, and no cryptography in the protocol prevents it.
Mitigations in `lib/stellar/federation.ts` and the send form:

- **Domain policy:** plain DNS hostnames only. Non-ASCII (homograph)
  domains are rejected outright rather than warned about — the punycode
  (`xn--…`) form of a genuine international domain still works, and the
  confirmation panel shows the exact domain. Embedded credentials, ports,
  IP literals, and underscores are rejected.
- **Domain binding:** `stellar.toml` is fetched over HTTPS from the exact
  domain typed. Redirects are followed manually and every hop is
  re-validated — an intermediate hop to plain HTTP or a different host is
  rejected even if it redirects back, and a redirect the browser hides
  behind an opaque response is rejected as unverifiable (so a same-host
  redirecting endpoint fails closed in the browser). A non-HTTPS
  federation endpoint, or one pointing at localhost/an IP literal, is
  likewise rejected. When the server echoes `stellar_address`, it must
  match the queried name and domain. Each request has one deadline
  covering all hops and reading the body, so a slow-drip response times
  out as a typed error instead of hanging the lookup.
- **Strict answer validation:** account id StrKey checksum, memo
  type/value. Muxed (M…) accounts are rejected, never truncated to the
  base account. ID/hash memos are rejected because the send builder only
  attaches text memos — sending without a required memo can lose funds at
  exchanges/anchors, so a required text memo is applied and locked in the
  UI while the federated destination stands.
- **No general TOML parser on remote input:** only the single top-level
  `FEDERATION_SERVER` key is extracted with a strict line parser
  (duplicates/malformed values rejected), so the SDK's transitive `toml`
  advisory stays off the used path. Response bodies are size-capped and
  every request times out.
- **Confirmation + freshness:** the UI shows the full resolved account id,
  domain, and required memo, and requires explicit confirmation.
  Resolutions cache for 60 seconds with explicit expiry; entering review
  re-resolves, and a changed account/memo blocks submission until the user
  re-confirms. Failures map to specific messages and never fall back to
  treating the input as a raw address.
- **CSP tradeoff:** federation needs `connect-src https:` (arbitrary
  domains by design). `script-src` remains `'self'`-only; the widened
  connect-src is an exfiltration channel only in a post-XSS world.

## If the user's device is compromised

Advise users (and remember when testing):

1. **From another clean device**, create a fresh wallet and send all assets
   to it immediately — assume the exposed password or unlocked session can
   move funds at any time.
2. Treat the old secret key as burned even after a password change; the
   password only protects the stored blob, it does not rotate the key.
3. Do not log out on the compromised device first if that would hide
   activity; recovering funds takes priority.
4. After moving funds, use **Log out** (which deletes the blob) only on
   devices you control.

## Logging discipline

User-facing errors are plain language, and **raw errors are never rendered
or logged**: Horizon/SDK errors can embed request payloads, so every
error surface — DOM and `console.error` alike (ESLint enforces `no-console`
with an `error` exception) — goes through `friendlyErrorMessage` in
`lib/errors.ts`, which maps known Horizon shapes to plain language, masks
secret-shaped strings (secret keys, signed XDR, password-like fields) via
`redactSensitive`, and degrades unknowns to a generic message. Public keys
and transaction hashes stay readable for support. No key material ever
exists in logs by design: `lib/wallet/` never logs secrets, and screens
scrub the plaintext key and password from component state as soon as
encryption completes.

## Out of scope for this phase

- Server-side components (there are none).
- KYC/anchor interactions — planned for phase 3 (`lib/anchors/` is a stub).
- Soroban smart-contract flows and claimable balances.
- Automation of mainnet operations; Nyx defaults to testnet.
- Hardware-signer and multisetup support; the encrypted blob is the only
  key-protection primitive.

## Reviewed advisories (re-checked 2026-10-23 after the vitest 3 upgrade)

`npm audit` reports advisories that cannot be fixed without majors beyond
the approved dependency set (Next 16 for the `next`/`postcss` chain,
Next 15 for the `glob` chain, vitest 5 for `@vitest/mocker` — and those
majors also require ESLint 9, which `eslint-config-next` for Next 14 does
not accept). Each was reviewed rather than ignored:

| Advisory (pkg)                                                                       | Severity | Assessment                                                                                                                                               |
| ------------------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Image Optimizer / Server Components DoS, RCEs, cache issues (`next` 14.2.35)         | critical | Not applicable — Nyx configures no `remotePatterns` and no rewrites; fixes land only with Next 16                                                        |
| `toml` prototype pollution / recursion (transitive via `@stellar/stellar-sdk`)       | high     | Not applicable on used paths — federation extracts one key with a strict line parser, never the SDK's toml/federation parsing (see threat **10**)        |
| `@vitest/mocker` path traversal / manual-mock injection (vitest 3.2.7)               | moderate | Dev-only and unused — Nyx never uses `vi.mock` redirect/mocker APIs; CI only runs `vitest run`; the fix requires vitest 5 (Node ≥22)                     |
| `glob` CLI command injection (via `eslint-config-next` → `@next/eslint-plugin-next`) | high     | Not applicable — the advisory is in the glob **CLI** entry point (`-c/--cmd`); no glob CLI is invoked; pinned to eslint 8 / Next 14, clears with Next 15 |
| PostCSS stringify XSS                                                                | high     | Dev-only build dependency; no untrusted CSS is processed; clears only with Next 16                                                                       |

CI runs `npm audit --audit-level=high` as a **non-blocking advisory** step
until the Next 15/16 major lands, per the decision recorded in CHANGELOG.
The gate should be re-locked after each upgrade chain completes.

## Open considerations (good contributions)

- A transaction preview hash so users can cross-check what they sign.
- Address-book / memo protection against look-alike strkeys.
- A professional review of `lib/wallet/` before any mainnet use.
- Optional WebAuthn/passkey wrapping of the keystore password.

## Asset search and anchors (2026-12)

Asset identity is code+issuer. Search queries go only to the configured
Horizon `/assets` endpoint; secret-shaped input is rejected locally and never
sent. Ranking puts exact code and user-pinned issuers first and flags same-code
copycats; no issuer is labelled official. Selecting a result requires
confirming the full issuer.

SEP-24 anchors come only from a reviewed in-repo allowlist (empty by default).
Interactive URLs must match the allowlisted transfer-server origin, callbacks
must match both origin and the opened window, and SEP-10 challenges are fully
validated before the existing session signer signs. Anchor text is shown as
plain, capped text only.
