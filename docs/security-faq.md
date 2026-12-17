# Nyx security FAQ

Plain-language answers about what Nyx does, what it does not do, and what remains your responsibility. Nyx is experimental software, not a professionally reviewed wallet. **Use testnet only.**

## Who controls my wallet?

You do. Nyx is self-custody: the keypair is generated in your browser or imported from a secret key you provide. Nyx has no account backend and cannot access or recover your secret key. See [Key handling](security.md#key-handling) and `lib/wallet/keystore.ts`.

## Can Nyx reset my password?

No. There is no password-reset or account-recovery service. If you forget the password, the only recovery path is to import the secret-key backup you saved when creating the wallet. If you lose both the password and that backup, Nyx cannot recover the wallet. See [the recovery limits](security.md#recovery-and-loss).

## Where is my secret key stored?

The secret key is encrypted in your browser before it is persisted. Nyx uses AES-256-GCM, with a key derived from your password using PBKDF2-SHA256 (600,000 iterations), a random salt, and a random IV. Only the encrypted keystore blob is stored in this origin's `localStorage`; the decrypted key is held in memory while unlocked. See `lib/wallet/keystore.ts`, `lib/wallet/storage.ts`, and [Key handling](security.md#key-handling).

This does not protect a wallet from a compromised device, malicious browser extension, or malicious code executing in the page. Keep your device and browser updated and protect your secret-key backup.

## When does Nyx lock?

The in-memory key is cleared after **5 minutes of inactivity**, when you choose **Lock**, and when the tab closes. Logging out also deletes the encrypted wallet stored in this browser. See `lib/wallet/session.ts` and `lib/wallet/wallet.ts`.

## Will I see my secret key again after creating a wallet?

No. The create flow displays the secret key once so you can back it up. It is not stored in plaintext for later display. If you did not save it, do not log out or replace the wallet until you have confirmed you can still unlock it and have a safe backup. See `app/create/page.tsx`.

## Is Nyx safe for mainnet?

Nyx is currently documented and released as **experimental and testnet-only**. It has **not** had a professional security review. Do not treat a build configured for mainnet as evidence that the application has been reviewed or is safe for real funds. Network selection is configurable at build time, but that is not a security approval. See [the security status](security.md#security-status) and `lib/stellar/config.ts`.

## What can Stellar Horizon see?

Nyx has no Nyx-operated backend. It sends public Stellar network requests to the configured Horizon service. Horizon necessarily receives the request details, including public account/asset/transaction data needed for those requests, and the network connection exposes ordinary connection metadata such as your IP address to the service. When you submit a transaction, Horizon receives the signed transaction. Your plaintext secret key and password are not sent to Horizon. Asset-search queries are also sent to the configured Horizon `/assets` endpoint. See [Network requests](security.md#network-requests) and `lib/stellar/client.ts`.

## How do I report a vulnerability?

Please **do not open a public issue** for a security vulnerability. Use GitHub's **private vulnerability reporting** (repository → Security tab → "Report a vulnerability"), which reaches the maintainers privately and keeps the report attached to the code it affects. If that is unavailable, contact a maintainer listed in [MAINTAINERS.md](../MAINTAINERS.md) directly.

Include a description of the issue and affected version/commit, steps or proof-of-concept code to reproduce it, and potential impact. Do not include secret keys, passwords, recovery phrases, or other wallet secrets in the report. The project aims to acknowledge private reports within **72 hours** and will work with you on disclosure timing. Fixed reports may be credited in CHANGELOG.md unless you ask not to be. These instructions mirror [SECURITY.md](../SECURITY.md).

## Suggested in-app link

**Proposed location:** the existing `/status` page, immediately after the network/build details and before the Horizon reachability card.

**Exact link copy:** “Read the Nyx security FAQ”

This is a proposal for the UI; this documentation change does not add an in-app control or imply a security review.
