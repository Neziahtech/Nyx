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

## Read-only market data: orderbook (#48) and swap quotes (#49)

- `lib/stellar/orderbook.ts` fetches Horizon's aggregated orderbook for a
  held/trusted pair. Prices remain exact rationals (`price_r`), amounts
  BigInt stroops; spread and spread-%-of-mid are rational math, rendered
  rounded half-up at 7 decimals. Level cap: 200 requested, 50 rendered
  per side, truncation counted and labelled. Empty and one-sided books
  are explicit states. The `/market` UI polls visibility-aware (paused
  hidden/locked), labels freshness/staleness, shows full issuers, keeps
  the pair in the URL, and carries indicative-only copy (testnet wash /
  self-trade levels are not trustworthy liquidity). No offers are placed
  or cancelled.
- `lib/stellar/paths.ts` quotes via Horizon strict-send/strict-receive
  path-finding. Effective rate is an exact rational; quotes expire after
  15s and requote; input changes invalidate stale quotes visibly; rapid
  changes can never display a quote for stale inputs (request token).
  No-path, untrusted-intermediate-only, and destination-without-trustline
  are distinct states; unaffordable strict-receive quotes still show,
  marked. Liquidity-pool-share hops are excluded and counted (they are
  not code+issuer assets a Nyx user can trust); muxed accounts do not
  appear as path assets. There is no execution button.

## ADR — Path-payment signing is maintainer work; quotes ship read-only

- **Status:** proposed (Wave 12, issue #49)
- **Date:** 2026-12-18

### Context

Converting between assets is the most requested wallet capability after
payments, but constructing/signing path payments touches the same risk
class as other transaction builders, which are maintainer-reviewed.
Issue #49 ships the read-only half (trustworthy quotes) plus this design
for the signing half, so a maintainer can implement it without
re-deriving semantics.

### Decision

Ship quotes only (`/swap`, `lib/stellar/paths.ts`). Slippage and
deadline are presented as design parameters with plain-language
explanation. No button implies execution. Building, signing, and
submitting path payments, offer management, and changes to
`lib/stellar/payments.ts` / `trustlines.ts` builder internals remain
maintainer-only.

### How a maintainer would build it (not built here)

1. **Quote**: obtain a fresh quote from `fetchPathQuotes` (strict-send or
   strict-receive). A quote older than its 15s expiry must be requoted,
   never executed against.
2. **Bounds from quote + slippage** (exact stroop math, already in
   `paths.ts` and fixture-tested): strict-send sets
   `destination-min = floor(quoted destination × (10000 − bps) / 10000)`
   (`destinationMinStroops`); strict-receive sets
   `source-max = ceil(quoted source × (10000 + bps) / 10000)`
   (`sourceMaxStroops`). Rounding always tightens the bound.
3. **Trustline prerequisites**: destination asset trustline must exist
   (checked at quote time and again at build time; same code, different
   issuer never satisfies it). Intermediate hop assets need no trustline
   for the _user_ (the path payment operation handles hops), but
   untrusted/illiquid hops must be warned about, per the quote states.
4. **Construction**: `pathPaymentStrictSend` / `pathPaymentStrictReceive`
   with the quoted path (code+issuer per hop), source/destination
   amounts, and the bound from step 2; memo rules as in the send flow.
   Re-validate amount vs available (reserves-aware, #52), destination,
   and trustline at build time — the quote UI is advisory.
5. **Deadline**: bound the transaction with time bounds derived from the
   quote expiry (a maintainer-chosen window, e.g. quote expiry + 60s),
   so a stale quote cannot execute late at a moved price.
6. **Signing boundary**: unchanged — key material stays in
   `lib/wallet/`, `session.signTransactionXdr` re-parses against the
   network passphrase and refuses while locked.
7. **Submission**: existing submit path, failures mapped to plain
   language; never auto-retry a signed path payment (double-spend risk
   class, same as payments).

### Failure modes

- **Price moved beyond slippage**: network rejects
  (`op_under_dest_min` / `op_over_source_max` class) — explain that the
  quote expired/moved and offer a requote; never silently widen bounds.
- **No path at execution**: liquidity vanished between quote and submit;
  requote, do not fall back to a different route silently.
- **Missing destination trustline**: block at build time, link to
  `/trustlines`.
- **Insufficient available source** (reserves/liabilities changed):
  re-check with #52 available math at build time.
- **Illiquid/untrusted hops**: warn before signing; the effective rate
  is only as good as the thinnest hop.

### Consequences

Users get trustworthy, expiring quotes and an honest explanation of
slippage today; the signing surface does not grow until a maintainer
implements the steps above.

## ADR — Fee estimator with BigInt stroop display (issue #39)

- **Status:** accepted (Wave 13, issue #39)
- **Date:** 2026-12-18

### Context

Stellar fees are tiny until congestion makes the base fee surge; Nyx users
currently get no context for what a payment will cost or why it might stall.
A read-only estimator using Horizon fee stats gives honest expectations and
prepares a clean interface for maintainers to wire into building later.

### Decision

Ship a **UI-free** fee module at `lib/stellar/fees.ts` that fetches Horizon
`fee_stats`, parses percentiles (p10–p99, mode, last ledger base fee) as
BigInt stroops, and derives three labelled tiers (economy/standard/priority).
The module handles stale data, fetch failure, and absurd values by falling
back to a clearly-labelled base-fee display. The send review area shows the
selected tier's fee in stroops and XLM (exact 7-decimal formatting, no floats),
along with ledger capacity/congestion context and a data-freshness timestamp.

### Interface for maintainers

The estimator exposes a single public function `getFeeTiers()` that returns:

- **tiers**: An array of three `FeeTier` objects, each with:
  - `label`: "economy" \| "standard" \| "priority"
  - `stroops`: `bigint` — the fee in stroops (1 XLM = 10_000_000 stroops)
  - `xlm`: `string` — exact 7-decimal formatting with no floats
  - `percentile`: `number` — the percentile this tier derives from (10, 50, or 99)

- **fresh**: `boolean` — true if the data is fresher than the stale threshold (5 minutes)
- **stale**: `boolean` — true if the data is older than the stale threshold
- **freshness**: `string` — human-readable age, e.g. "42s ago" or "stale"
- **error**: `string | null` — error message when the fetch failed entirely

**Tier derivation logic** (deterministic from fee stats):

- `economy` = max(p10, effectiveBase) — lowest reasonable fee
- `standard` = max(p50, p25, effectiveBase) — typical fee
- `priority` = max(p99, mode, effectiveBase) — high congestion fee

Where `effectiveBase` is the last-ledger base fee if reasonable, or a
conservative sentinel (1000 stroops) when the fetched values are zero
or non-numeric.

- When p50 ≫ base fee (surge), the tiers are visibly different.
- When p50 ≈ base fee (flat network), the tiers collapse gracefully — they
  remain distinct labels but show similar values.

### Failure behaviour

- **Fetch failure** (network timeout, Horizon down): all three tiers fall back to
  a sentinel of 1000 stroops (labelled "base fee (estimated)"), `fresh: false`,
  `stale: false`, `freshness: "fetch failed"`, and `error` set to the Horizon
  error message. The UI should display this as a clearly-labelled base fee.
- **Stale data** (older than 5 minutes): tiers are still derived but
  `stale: true` is flagged so the UI can show a warning banner beside the
  fee display.
- **Absurd values** (zero, overflow, non-numeric in percentiles): those tiers
  collapse to the base fee sentinel with a clear label; other tiers may still
  use valid percentile values.

### How a maintainer would pass the chosen fee into transaction building

1. On the review screen, the UI shows the three tiers and the user selects
   one (e.g. via radio buttons or a dropdown with labels "Economy", "Standard",
   "Priority").
2. The maintainer passes the chosen tier's `stroops` value to
   `payments.buildSendTransaction()` via the `baseFee` parameter.
3. The builder uses `baseFee ?? BASE_FEE` as the transaction fee, so if the
   maintainer passes `undefined`, the protocol base fee is used as fallback.
4. `estimateFeeXlm(operations, baseFeeStroops)` can be used to display the
   estimated XLM cost for the selected tier.

### Failure modes handled by the estimator (not the builder)

- If `getFeeTiers()` returns `error` set, the UI shows the fallback base-fee
  display and does not attempt to build the transaction with an invalid fee.
- If `stale` is true, the UI shows a warning that the fee data may be outdated.
- The builder itself still validates the fee against the network (rejected
  with `tx_insufficient_fee` if the fee was too low at submission time).

## Balance breakdown and minimum-balance math (#52)

`lib/stellar/reserves.ts` is the single source of truth:

```
minimum balance = (2 + subentries − sponsored + sponsoring) × base reserve
available XLM   = total − minimum balance − selling liabilities
available asset = balance − selling liabilities
```

- Subentries are Horizon's authoritative `subentry_count` (trustlines
  including pool-share trustlines, offers, extra signers, data entries);
  composition is derived best-effort for display, offers as the
  remainder. Claimable balances are not claimant subentries.
- Buying liabilities never reduce available (they are amounts set to be
  _received_); subtracting them would double-count.
- Base reserve and base fee are read from the latest Horizon ledger
  (`base_reserve_in_stroops`); on failure the breakdown uses 0.5 XLM and
  is labelled **estimated** everywhere it renders — never silent.
- Reconciliation holds to the stroop before clamping:
  `availableRaw + minimum balance + selling liabilities = total`.
  Negative available clamps to zero with an explicit shortfall.
- Sponsorship (`num_sponsoring` / `num_sponsored`) is included in the
  formula and shown in the breakdown when present.
- Protocol sources: Stellar documentation, "Minimum Balance" and
  "Liabilities" (developers.stellar.org); Horizon account/ledger
  resources for `subentry_count`, `num_sponsoring`, `num_sponsored`,
  `selling_liabilities`, `buying_liabilities`, and
  `base_reserve_in_stroops`.

- Subentries are Horizon's authoritative `subentry_count` (trustlines
  including pool-share trustlines, offers, extra signers, data entries);
  composition is derived best-effort for display, offers as the
  remainder. Claimable balances are not claimant subentries.
- Buying liabilities never reduce available (they are amounts set to be
  _received_); subtracting them would double-count.
- Base reserve and base fee are read from the latest Horizon ledger
  (`base_reserve_in_stroops`); on failure the breakdown uses 0.5 XLM and
  is labelled **estimated** everywhere it renders — never silent.
- Reconciliation holds to the stroop before clamping:
  `availableRaw + minimum balance + selling liabilities = total`.
  Negative available clamps to zero with an explicit shortfall.
- Sponsorship (`num_sponsoring` / `num_sponsored`) is included in the
  formula and shown in the breakdown when present.
- Protocol sources: Stellar documentation, "Minimum Balance" and
  "Liabilities" (developers.stellar.org); Horizon account/ledger
  resources for `subentry_count`, `num_sponsoring`, `num_sponsored`,
  `selling_liabilities`, `buying_liabilities`, and
  `base_reserve_in_stroops`.
