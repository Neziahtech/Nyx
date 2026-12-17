# Manual testing checklist (testnet)

A walkthrough to run against Stellar testnet before each release. You need a
browser with the Nyx dev server running (`npm run dev`) — no extensions.
Nyx is self-custody: it creates its own keys, encrypts them with a password
you choose, and signs locally.

## 1. Create a wallet and fund it

- [ ] Open the dashboard with no wallet stored → you are redirected to
      **/create**.
- [ ] **Create a new wallet** → the screen shows the public key and the
      secret key exactly once, with the backup warning.
- [ ] The **Continue** button stays disabled until "I've saved my secret
      key" is ticked. Save the key somewhere safe for step 9.
- [ ] Choose a password: short (<12 char) input is rejected; the strength
      meter responds; mismatched confirmation blocks the button.
- [ ] **Create wallet** shows "Encrypting your wallet…" for a second or
      two, then lands on the dashboard with the address in the header.
- [ ] The dashboard shows the unfunded empty state with a
      **Fund this account with Friendbot** link; after clicking it and
      refreshing, the balance appears (~10,000 XLM).
- [ ] Check DevTools → Application → localStorage: only `nyx.keystore.v1`
      exists, and its JSON contains no `S…` secret key.

## 2. Lock and unlock

- [ ] Click **Lock** → immediately routed to **/unlock**, which shows the
      stored account's short address.
- [ ] Wrong password → generic "Could not unlock this wallet with that
      password." message; no detail about why.
- [ ] Correct password → back on the dashboard, balances reload.
- [ ] Reload the page (F5) → routed to /unlock again (the key is
      memory-only).
- [ ] Leave the tab idle for 5+ minutes → auto-lock routes to /unlock.

## 3. Send XLM between two accounts

- [ ] Open a second browser profile (or log out and import a second key —
      see step 9) and fund it too.
- [ ] In Nyx: Send → destination = account 2's `G…` address, asset = XLM,
      amount = `25`, memo = `hello nyx` → **Review payment**.
- [ ] Confirm the review screen shows the right destination, amount, memo,
      and a fee of ~0.0000100 XLM. Nothing is signed until you confirm.
- [ ] **Confirm and send** → success screen shows a tx hash and a working
      explorer link.
- [ ] Dashboard activity lists the sent payment in deep neutral with the
      memo; account 2 shows it received in muted green.
- [ ] Available XLM reflects the reserve note (1 XLM base + 0.5 per
      trustline).

## 4. Negative send checks

- [ ] Destination `g…lowercase` or wrong length → inline validation error,
      button blocked.
- [ ] Amount `1.12345678` (8 decimals) or `0` or `-3` → inline error.
- [ ] Amount above spendable balance → error names the spendable amount.
- [ ] Memo of 29+ characters → byte-length error.
- [ ] Lock the wallet (5-minute idle) while the send form is open → routed
      to /unlock; after unlocking, nothing was signed and the form is
      intact.

## 5. Add a trustline and a custom asset

- [ ] Trustlines page → add a code like `TEST` with an issuer you control
      (create a throwaway asset account with Nyx in another profile +
      Friendbot and issue to it, or use a known test asset issuer).
- [ ] Confirm the trustline appears in the list with balance 0 and a
      working **Remove** (zero balance) flow.
- [ ] From the issuer account, send some `TEST` to your main account.
- [ ] Back in Nyx: balance row for `TEST` appears after refresh; Send's
      asset dropdown now offers it, with the issuer shown.
- [ ] Send `TEST` to account 2 **before** it trusts the asset → the network
      rejects; Nyx shows the specific "recipient must add a trustline
      first" message (not a raw XDR error).
- [ ] Account 2 adds the trustline, receive works, history updates.

## 6. Receive

- [ ] Receive page: public key matches the header and the one shown at
      creation; copy button gives "Copied!"; QR scans into a Stellar app as
      the same key.
- [ ] Send to that address from account 2 → arrives, activity shows the
      received row in green.

## 7. History and pagination

- [ ] With >20 payments, **Load more** appends older rows without
      duplicates and eventually stops.
- [ ] Each row links to the right transaction in the explorer.

## 8. Log out and import (backup round-trip)

- [ ] Click **Log out** → confirmation dialog warns the wallet will be
      deleted; the danger button stays disabled until "I have saved my
      secret key" is ticked.
- [ ] Confirm → routed to /create and localStorage no longer has
      `nyx.keystore.v1`.
- [ ] **Import an existing secret key** with the key saved in step 1 and a
      new password → the same address reappears with its balances intact.
- [ ] Import with a malformed key (wrong prefix/length) → inline error,
      nothing stored.

## 9. Environment guard

- [ ] Set `NEXT_PUBLIC_STELLAR_NETWORK=devnet` in `.env.local`, restart →
      app fails immediately with the "Supported networks: testnet, mainnet"
      message.

## 10. Mainnet switch (config only)

- [ ] Set `NEXT_PUBLIC_STELLAR_NETWORK=mainnet`, rebuild; Horizon URL,
      passphrase, and explorer links all follow (no Friendbot link on
      mainnet). The stored keystore blob is network-independent — the same
      wallet unlocks on either network.

## 11. Content Security Policy

- [ ] With a production build (`npm run build && npm start`), check
      DevTools → Network → document response headers: the
      `Content-Security-Policy` header is present and the app works with it
      (no console CSP violations on any page).

## 12. Property / fuzz validation suite (automated)

`tests/validation.fuzz.test.ts` asserts invariants over ~20k seeded,
generated inputs (no fuzzing dependency; a mulberry32 PRNG drives the
corpora). CI runs the fixed default seed; the seed is printed on every run
and any failure replays exactly with
`NYX_FUZZ_SEED=<n> npm test -- tests/validation.fuzz.test.ts`.
Runtime budget: the fuzz file itself stays under ~2s (measured ~1.2s);
if a new invariant pushes it past that, cut case counts, not coverage.
No test builds or submits a real transaction.

Invariants under test:

- **Amounts** round-trip exactly at 7-decimal precision
  (`stroopsToAmount` ∘ `toStroops` is the identity up to int64-max
  stroops, `922337203685.4775807`); zero is representable but not a valid
  payment amount.
- **Malformed amounts are rejected, never coerced**: negative, plus sign,
  exponent notation, thousand separators, excess precision, Unicode/fullwidth
  digits, and generated junk mutations of valid amounts.
- **Exact arithmetic**: `compareAmounts` is antisymmetric and agrees with
  stroop order; `subtractAmounts` floors at zero; `isAmountWithinBalance`
  never allows more than the spendable balance.
- **Addresses** validate checksum and format: random ed25519 keys pass,
  flipped-checksum, secret (`S…`), muxed (`M…`), and lowercase strkeys fail.
  Validation checks format only — a valid-but-unfunded destination is an
  existence question for Horizon, not the validator.
- **Memos** are limited in UTF-8 bytes (28), not characters, including
  multibyte, null-byte, and RTL-override input.
- **Trustline asset codes** validate iff 1–12 ASCII alphanumerics;
  lowercase is a distinct asset, never normalised.

Known gap pinned by the suite: `isValidAmount` has no upper bound, so
amounts above int64-max stroops pass validation and only fail inside the
SDK operation builder. Proposed for maintainer review.

## 13. StreamPay companion (read-only stream viewer)

Requires a deployment configured with `NEXT_PUBLIC_STREAMPAY_CONTRACT_ID`
(and optionally `NEXT_PUBLIC_STREAMPAY_APP_URL`) on testnet, plus a known
testnet StreamPay stream paying the Nyx account. Record the stream id,
contract id, and ledger time used when this walkthrough is run.

- [ ] Streams tab → panel is labelled **Read-only**; no button implies a
      claim can be submitted from Nyx.
- [ ] Enter the known stream id → sender, recipient, asset code with the
      issuer in full, total, streamed-so-far, already claimed,
      claimable-now, start/end, and phase all render; amounts show exactly
      7 decimal places and an "as of ledger time" line is stated.
- [ ] Wait a minute without touching anything → figures do not tick.
      **Refresh** re-reads and the as-of ledger time advances.
- [ ] Claim-readiness checklist: recipient, trustline, and claimable each
      show pass/blocked accurately for the connected account.
- [ ] Look up a stream paying a **different** recipient → recipient check
      blocks and nothing suggests the connected account can claim it.
- [ ] Stream in an asset with no trustline → trustline check blocks and
      links to the trustlines page; same code from a different issuer
      still blocks, with both issuers shown in full.
- [ ] Malformed id (`abc`, `4.2`, empty) → inline error, no lookup.
      Unknown numeric id → "no stream exists" error, not zeroes.
- [ ] Claim deep-link (when `NEXT_PUBLIC_STREAMPAY_APP_URL` is set) opens
      the stream in StreamPay; Nyx itself signs and submits nothing.
- [ ] With the contract id unset, the panel explains it is not configured;
      on a mainnet build it explains the companion is testnet-only.

## 14. Federated addresses (SEP-0002)

Automated coverage is `tests/federation.test.ts` (mocked fetch/toml
fixtures: success, cache expiry, and every rejection class — wrong-domain
toml, bad checksum, oversized memo, redirect to http, homograph domain,
muxed account, id/hash memo). The resolver was also smoke-tested live
against real domains during development: a name the domain does not know
maps to the "doesn't know the name" message, a domain with no federation
endpoint maps to the "doesn't offer federation lookups" message, and a
homograph domain is rejected before any fetch. A known-account resolution
plus testnet payment still needs the manual run below — it requires a real
federated account whose owner can confirm receipt and memo.

- [ ] Send → destination = a known testnet federated address
      (`name*domain`) → after a short pause the confirmation panel shows
      the full resolved `G…` account, the domain, and any required memo.
- [ ] **Review payment** stays blocked until the confirmation checkbox is
      ticked; editing the destination clears the confirmation.
- [ ] If the federation answer carries a memo, the memo field shows it
      locked with the explanation, and the review screen repeats it as
      required/locked. The payment lands with that memo attached.
- [ ] Destination with a lookalike domain (non-ASCII letter) → rejected
      with the lookalike warning, no lookup sent.
- [ ] Destination `name*example.com:8443` (port) or with credentials →
      invalid-domain error, never treated as a raw address.
- [ ] Unknown name at a real federation domain → "doesn't know the name"
      message; domain without federation → "doesn't offer federation
      lookups" message.
- [ ] Confirm a resolution, wait over a minute on the review screen, then
      confirm → the lookup is re-checked before signing; if the answer
      changed, submission blocks and demands re-confirmation.
## 15. Asset search, trustline limits, anchors, E2E harness

- [ ] Search a code with copycats: pinned/existing issuer first, full issuer
      and copycat warnings shown; `CODE:ISSUER` resolves to one asset;
      pasting a secret-shaped string warns and sends no request.
- [ ] Trustline dashboard: headroom = limit − balance − buying liabilities;
      near-limit (≥90%), full, zero-limit, unlimited, and unauthorised states
      read correctly with freshness label.
- [ ] Anchors page with empty allowlist shows the honest unconfigured state.
      With a maintainer-reviewed test anchor: deposit/withdraw launch,
      leaving-Nyx interstitial, callback tx-id persists across reload.
- [ ] Playwright harness: see docs/e2e-playwright.md — specs/config/docs are
      delivered, but the devDependency and CI workflow await maintainer
      approval (#81 gate); do not install until approved.
