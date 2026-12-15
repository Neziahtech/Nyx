# ADR 0001 — Self-custody keys instead of a browser extension

- **Status:** accepted (0.2.0)
- **Date:** 2026-10-23

## Context

The 0.1.0 wallet delegated signing to Freighter. That kept Nyx away from key
material, but it also meant the wallet did not work without an extension,
could not be demoed on mobile browsers, and had a hard dependency on a
third-party API surface (`@stellar/freighter-api`) that changed independently
of Nyx. For a testnet wallet whose purpose is to be looked at and contributed
to, "install an extension first" is a large adoption cost.

## Decision

Nyx generates or imports the keypair itself and stores it only as an encrypted
blob in `localStorage`:

- AES-256-GCM, key derived with PBKDF2-SHA256 at 600,000 iterations, random
  16-byte salt and 12-byte IV per encryption (`lib/wallet/keystore.ts`).
- The decrypted key lives in a module variable only, is cleared on **Lock**,
  after 5 minutes of inactivity, on tab close, and on **Log out**
  (`lib/wallet/session.ts`).
- The secret key is shown exactly once at creation for backup; there is no
  recovery path other than that backup.
- Signing re-parses the XDR against the configured network passphrase, so a
  transaction built for another network cannot be signed.

Freighter support was removed entirely rather than kept as a second path —
two signing paths doubles the review surface and the number of ways a user can
be confused about which key is in use.

## Consequences

**Good:** no extension requirement; signing is testable in unit tests; the
threat model is explicit and documented; the app stays backend-free.

**Bad:** Nyx is now responsible for key protection, which it cannot fully
carry without a professional review. A weak password plus a stolen blob is
equivalent to a stolen key, and there is no password reset. This is why the
project is testnet-only until an audit exists, and why `lib/wallet/**` is
maintainer-only in `MAINTAINERS.md`.

**Deferred:** password change / re-encryption, WebAuthn wrapping, multi-account
support, and hardware signers. Each is additive to this design and should not
require a rewrite.
