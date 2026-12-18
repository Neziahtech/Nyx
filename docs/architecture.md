# Architecture

Nyx is deliberately layered: a thin Next.js UI on top of pure TypeScript
Stellar logic. Everything that understands Stellar lives in `lib/stellar/`
and is unit-testable without a browser; everything that understands pixels
lives in `app/` and `components/` and holds no business logic.

## Layers

```
┌────────────────────────────────────────────────────┐
│ app/            Next.js routes (page shells only)  │
│ components/     feature components + ui/ tokens    │
├────────────────────────────────────────────────────┤
│ WalletProvider  shared session: keystore state,    │
│                 balances, sign-and-submit          │
│ WalletGate      /create & /unlock redirect rules   │
├────────────────────────────────────────────────────┤
│ lib/wallet/     key material lives HERE, nowhere   │
│                 else                               │
│   keystore.ts   PBKDF2 + AES-GCM encrypt/decrypt   │
│   storage.ts    encrypted blob in localStorage     │
│   session.ts    in-memory key, 5-min auto-lock     │
│   wallet.ts     create/import/unlock/logout flows  │
├────────────────────────────────────────────────────┤
│ lib/stellar/    pure Stellar logic (no React)      │
│   config.ts     network/env selection              │
│   client.ts     Horizon server + request policy    │
│   account.ts    load account, balances, reserves   │
│   valuation.ts  exact BigInt rational valuation    │
│   payments.ts   send-tx building, history paging   │
│   trustlines.ts changeTrust building               │
│   streampay.ts  read-only StreamPay stream viewer  │
│   federation.ts SEP-0002 name*domain resolution    │
│   validation.ts input checks, exact decimals       │
├────────────────────────────────────────────────────┤
│ lib/env.ts      startup schema validation          │
│ @stellar/stellar-sdk (Web Crypto for keystore)     │
└────────────────────────────────────────────────────┘
```

## Data flow (send, as the representative case)

1. `WalletProvider` mirrors `lib/wallet/` state: whether a keystore blob
   exists, whether the session is unlocked, and the current public key.
   `WalletGate` routes to `/create` (no wallet) or `/unlock` (locked), and
   follows the 5-minute auto-lock live. The `AccountResponse` is loaded via
   `account.ts` → `client.ts` → Horizon.
2. `SendForm` collects input and calls `validation.ts` for immediate
   feedback. It never builds XDR itself. A `name*domain` destination is
   resolved by `federation.ts` (debounced, UI-free): the form shows an
   anti-spoof confirmation panel with the full resolved account and domain,
   locks any federation-required memo, and re-resolves on entering review,
   blocking submission if the answer changed since confirmation.
3. On "Review", `payments.fetchBaseFee()` + `estimateFeeXlm()` produce the
   fee estimate shown to the user.
4. On "Confirm", `payments.buildSendTransaction()` re-validates everything
   (destination, amount vs. spendable, memo bytes), builds an **unsigned**
   transaction bound to the network passphrase from `config.ts`.
5. `session.signTransactionXdr()` signs with the in-memory key — the XDR is
   first re-parsed under the configured network passphrase, and the session
   refuses to sign while locked. The key never leaves `lib/wallet/`.
6. `payments.submitSignedTransaction()` posts to Horizon; success returns
   the tx hash (linked to the explorer), failures are translated by
   `describeSubmitError()` into actionable plain language — e.g. the
   recipient must add a trustline first.
7. The dashboard refreshes (rate-limited to ≥10s between polls) and the
   history list re-fetches the first page.

## Key invariants

- **UI never talks to Horizon directly, and only `lib/wallet/` touches key
  material.** All network access goes through `lib/stellar/`, all crypto and
  secret handling through `lib/wallet/`, so behavior is testable and the
  same logic will serve later phases.
- **Validation is centralized** in `validation.ts` and re-applied inside
  transaction builders — the UI cannot bypass it.
- **Every Horizon call** carries an explicit timeout (`client.ts`), so a
  slow network produces an error state instead of a frozen screen. Reads also
  go through `retry.ts` (bounded backoff on 429/5xx); submissions never retry.
- **Amounts are compared in integer stroop-scale** (`BigInt`), never floats.
- **One network config file.** `NEXT_PUBLIC_STELLAR_NETWORK` selects
  testnet/mainnet; env validation fails fast on unknown values.
- **Design tokens are the only palette.** Components use blush tokens and
  `components/ui/` primitives; colors for non-CSS contexts (the QR SVG)
  come from `lib/theme.ts`.

## Where phases 2 and 3 plug in

- **Bill payments (`lib/bills/`)**: a pure module that consumes the same
  `payments.ts` primitives (amount validation, tx building) and adds
  templates/recurrence on top. UI becomes a `app/bills/` route with its own
  feature component; `WalletProvider` is unchanged.
- **Anchor off-ramping (`lib/anchors/`)**: SEP-24/SEP-6 clients are new
  `lib/` modules talking to anchor HTTP APIs (not Horizon), reusing
  `client.ts`'s timeout policy and `env.ts`'s schema style. Auth flows
  (SEP-10) build a challenge transaction and sign it through
  `lib/wallet/session.ts`, the same in-memory path the send flow uses.
- Neither phase should require touching `validation.ts`, `account.ts`, or
  the `ui/` primitives — that is the signal the seams are right.

## Testing strategy

Unit tests mock the `client.ts` Horizon instance, so `payments.ts` tests
build real XDR against the test network passphrase without ever touching
the network. `validation.ts` and `env.ts` are pure and exhaustively
covered. `keystore.ts` tests assert round-trip, wrong-password and
tamper rejection, and absence of plaintext in the blob; `session.ts` tests
cover lock/clear semantics and the inactivity timer with fake timers.
Manual testnet steps live in `docs/testing-checklist.md`.

## ADR — StreamPay companion is read-only; claiming is maintainer work

- **Status:** accepted (Wave 12, issue #40)
- **Date:** 2026-12-16

### Context

Nyx and StreamPay are companion projects: a user who receives streamed
payments should be able to inspect a stream and know whether anything is
claimable from their Nyx account, without Nyx becoming a second signing
surface prematurely. A claim is a Soroban contract invocation
(`withdraw` / `withdraw_max` on the streaming-payments contract), which is
a different risk class from the classic payments Nyx signs today: auth
entries, simulation-derived footprints and resource fees, and contract
state that can move between the read and the submission.

### Decision

Ship a **read-only** companion panel at `/streams` (a dedicated route, not
a receive-page section: stream lookup has its own input, error states, and
readiness checklist, and it must never sit next to the receive QR where it
could be mistaken for a signing surface). The panel:

- reads one stream by id through `lib/stellar/streampay.ts`, a UI-free
  module with an injectable transport; the production transport is
  read-only Soroban RPC simulation of the contract's `get_stream` view
  function plus token metadata, and tests run offline against fixtures;
- computes accrued/claimable in `bigint` stroops with the contract's own
  accrual formula, stated as-of a ledger time — never the browser clock,
  never ticking;
- presents recipient / trustline / claimable blockers as a checklist, with
  the asset issuer always shown in full;
- deep-links out to StreamPay for claiming, and labels itself read-only.
  No button implies a claim was submitted.

Configuration is deploy-time and testnet-only:
`NEXT_PUBLIC_STREAMPAY_CONTRACT_ID` selects the contract to read (unset =
panel explains it is not configured; Nyx never guesses a contract id) and
`NEXT_PUBLIC_STREAMPAY_APP_URL` enables the claim deep-link. On mainnet the
panel stays disabled until maintainers decide otherwise.

### How a maintainer would build claiming (not built here)

Claim construction, signing, and submission are **explicitly assigned to
maintainers**; contributors must not implement them without a maintainer
decision superseding this ADR. The intended shape, when that day comes:

1. **Builder (pure, `lib/stellar/`)**: a `buildClaimTransaction()` beside
   the viewer logic that takes the stream id, an amount (or max), the
   recipient account + sequence, and the configured contract id, and
   returns an unsigned transaction invoking `withdraw(stream_id, amount)`
   or `withdraw_max(stream_id)`. It re-validates recipient, trustline, and
   claimable at build time — the readiness checklist is advisory, never
   the enforcement point.
2. **Simulation**: simulate the invocation against Soroban RPC to obtain
   the footprint, auth entries, and resource fee, then assemble the final
   transaction with those. Simulation-for-submission is part of the claim
   path and is maintainer-only; the read-only viewer's view-function
   simulation must not be repurposed into it silently.
3. **Auth entries**: the recipient's authorization is required by the
   contract; auth entries produced by simulation are signed with the same
   in-memory key path as transaction signing. No other party's auth may
   be requested or stored.
4. **Signing boundary**: unchanged from ADR 0001 — key material stays in
   `lib/wallet/`, the UI never builds XDR, and `session.signTransactionXdr`
   re-parses against the configured network passphrase and refuses while
   locked. `lib/stellar/payments.ts` and session/signing code are not to
   be modified by claim work without maintainer review.
5. **Submission**: through the existing submit path, with failures mapped
   to plain language (see failure modes), and the dashboard refreshed
   afterwards under the usual polling rule.

### Failure modes the claim path must handle

- **State moved between read and submit**: the stream was paused,
  cancelled, topped up, or partly claimed after the panel read it. The
  claimable figure is a snapshot; the contract is the arbiter, and a
  rejected or reduced claim must be explained, not retried blindly.
- **Missing trustline**: the recipient cannot receive the asset; block at
  readiness and again at build time, linking to `/trustlines`.
- **Same-code, different-issuer asset**: a trustline for another issuer's
  asset of the same code never satisfies the check; issuers are compared
  and displayed in full.
- **Simulation/auth failure**: footprint or auth-entry errors surface as
  recoverable, plain-language states — never raw XDR or RPC payloads
  (everything goes through `lib/errors.ts`).
- **Clock skew**: claimable is stated as-of ledger time; a browser clock
  ahead of the ledger must not inflate the figure the user acts on. If the
  latest-ledger lookup fails, the lookup errors out — browser time is
  never substituted and labelled as ledger time.
- **Paused streams**: the current contract exposes no public getter for
  the pause freeze point, so the viewer reports pause state as unknown
  (distinct from known not-paused), warns beside the claimable figure
  that it may read high if the stream is paused, and labels the phase
  "Active (pause state unknown)". If the contract exposes the freeze
  point, the transport should populate it and the warning disappears.

### Consequences

Nyx gains stream visibility with zero new signing surface. The cost is a
deep-link hop to claim, and a viewer whose paused-stream accrual is only
as exact as the contract's public getters allow. Both are preferable to a
half-reviewed claim path in a self-custody wallet.

## ADR — Portfolio valuation uses Horizon DEX mid-price (testnet, indicative only)

- **Status:** accepted (issue #47)
- **Date:** 2026-12-17

### Context

Users hold XLM and issued assets but see no aggregate sense of value. A
valuation is display-only, yet it can mislead if it uses floating point,
hides stale prices, or treats an asset with no trustworthy market as zero.
Nyx is testnet-only until `lib/wallet/` gets a professional review, so any
fiat price from an external API would look authoritative while describing
real markets that testnet balances cannot realise.

### Decision

**Source:** Horizon DEX orderbook mid-price on the configured network,
quoted in native XLM by default. The production transport
(`createHorizonOrderbookTransport` in `lib/stellar/valuation.ts`) reads
`/order_book` for each asset against the quote asset, takes the best bid and
ask (`price_r` exact rationals), and computes the mid-price with exact BigInt
rational arithmetic. Native XLM is quoted as 1. No external price API is
contacted.

**Why not an external API:** it adds a new third party that sees every asset
the user holds (and their IP/timing) while CSP `connect-src` already permits
HTTPS. It also imports a trust assumption (price accuracy, uptime, terms)
that has not been reviewed for a wallet. Horizon is already trusted for
account reads, so the orderbook adds no new observer.

**Trust assumptions:** Horizon can lie about the order book or return
manipulated trades. Testnet books are thin and illiquid: one small order can
move the mid-price arbitrarily. That is why values are labelled
**indicative**, never "balance" or "worth"; the UI states the source, as-of
time, and testnet caveat. The mid-price is a display convention, not a
valuation safe for trading or tax decisions.

**Math and rounding:** prices are decimal strings (plain or exponent
notation) parsed into reduced BigInt rationals; zero, negative, malformed,
and out-of-range values are rejected and the asset is treated as unpriced.
Balances are converted to stroops (`BigInt`), multiplied by the rational, and
rounded **half-up** to a fixed display precision (default 2 decimals; the UI
uses 7 for XLM). Each asset row is rounded first and the total is the exact
sum of the rounded rows, so the displayed total always equals the sum of the
displayed rows — no off-by-one-cent discrepancy. Formatting uses pure
BigInt/string grouping with fixed currency symbols/codes, never a float or
`Intl` currency conversion of stroop values.

**Unpriced and stale states:** an asset with no quote, an invalid quote, or
an empty order book is listed as **Unpriced** and excluded from the total;
the total is labelled **Partial total** and names the excluded assets. It is
never valued at zero silently. On a failed refresh the last successful
snapshot is kept with a **Stale** badge and error text; past the staleness
window (`60s`) a snapshot is stale even without a failure. Refreshes are
rate-limited (`30s` minimum), pause while the page is hidden, and a network
switch (`ValuationStore.setNetwork`) clears the previous network's prices and
discards in-flight old-network replies.

**Why mainnet pricing is deferred:** testnet mid-prices demonstrate the
pipeline honestly. Mainnet valuation needs a reviewed price source with
liquidity/decimals/manipulation analysis, fiat currency policy, and a
privacy review of any external API. Until then mainnet builds show an
explicit "valuation is testnet-only" state rather than invented numbers.

### Consequences

- Users get a live, honest, exact-arithmetic valuation on testnet with no
  new third party or CSP change.
- Illiquid or unlisted testnet assets show as unpriced instead of fake zeros;
  partial totals are visibly partial.
- The price source is injectable (`PriceTransport`), so a maintainer can add
  a reviewed source for mainnet without touching the valuation math or UI.
- Display precision and the sum-of-rounded-rows rule are pinned by
  `tests/valuation.test.ts`.
