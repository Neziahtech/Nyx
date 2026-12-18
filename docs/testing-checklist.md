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
      **Fund this account with Friendbot** button. Click it once: it asks
      Friendbot in-app, waits for the balance, and the balance appears
      (~10,000 XLM) with no manual reload. Double-clicking does not send
      a second request.
- [ ] Click it again on the funded account path (or fund twice): the
      already-funded message shows, different from the rate-limited and
      unreachable messages. Locking mid-wait stops the polling.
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

- [ ] Click **Log out** → confirmation dialog names the account, warns
      the wallet will be deleted from this browser, explains Lock keeps
      the stored wallet, and the danger button stays disabled until the
      acknowledgement is ticked. Cancel, Esc, and clicking the backdrop
      each close it without logging out, and focus returns to **Log out**.
- [ ] Open **Log out**, tick the acknowledgement, then let auto-lock fire
      (or lock from another tab) → after unlocking, the dialog is closed,
      not reopened pre-ticked. Opening **Log out** again starts unticked
      with the danger button disabled.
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

## 15. Asset search (issue #51)

Automated coverage is `tests/asset-search.test.ts` (mocked Horizon: ranking,
copycat grouping, confusables, secret rejection, pagination, truncation,
priority-lookup gating/failures/skips, home-domain rejection, outage
fallback, abort). The manual pass below is for the rendered UI, which the
unit suite does not cover. Use DevTools → Network to confirm where requests
go; asset search must only ever call the configured Horizon `/assets`.

- [ ] Search a code with copycats (e.g. a popular code on testnet): every
      result shows the **full** issuer, a copycat warning, trustline count
      (or "unknown"), and home domain labelled **"Self-declared home domain
      (unverified)"** — or "Home domain unknown (none self-declared)".
      Nothing is labelled official/verified anywhere.
- [ ] An issuer you already have a trustline to is labelled **"Already
      trusted"** (never "Pinned by you") and **still shows the copycat
      warning** when other issuers share the code.
- [ ] Case sensitivity: searching `usdc` and `USDC` are different searches;
      case variants in results stay distinct rows and are warned about,
      never merged into the exact-case asset.
- [ ] `CODE:ISSUER` with the exact issuer resolves to that one asset;
      the same code with a different (valid) issuer says not-found and
      names the code/issuer checked; a raw `G…` issuer lists only that
      issuer's assets.
- [ ] Paste a secret-shaped string (`S…`, and `USDC:S…`): immediate warning,
      **no network request** in DevTools, and the secret never appears in
      the page, console, or any URL.
- [ ] Paste a code with a lookalike character (e.g. `USD` + Cyrillic `С`):
      rejected with the lookalike message, not converted to `USDC`, no
      request sent.
- [ ] Selecting a result does not fill the add-trustline form: first a
      confirmation panel naming the exact full issuer appears, **Use this
      asset** stays disabled until the "I confirm the issuer is exactly…"
      checkbox is ticked, and only then are code+issuer filled in. Changing
      the search text clears the selection/confirmation.
- [ ] Rapid typing / editing mid-search: stale results for the previous
      query never flash or linger; "Searching…" shows while in flight.
- [ ] Truncation honesty: search a code with more matches than the cap
      (or throttle Horizon) → a notice says more matches exist and to paste
      `CODE:ISSUER`; the list never silently ends. If a pinned/already-
      trusted issuer could not be checked directly (lookup limit or
      failure), the notice says so and that one may be missing.
- [ ] Horizon outage (DevTools offline / block the Horizon host): visible
      "discovery unavailable" notice with curated-only results (none as
      shipped) — not a silent empty list and not stale results presented
      as current.
- [ ] A result whose declared home domain contains spoofing characters
      (bidi/zero-width/space — needs a crafted fixture or unit test, see
      `tests/asset-search.test.ts`) shows the domain as unknown, never a
      cleaned-up version of it.

## 16. Trustline limits dashboard (issue #53)

- [ ] Headroom = limit − balance − buying liabilities; selling liabilities
      reduce "Available to send", not headroom. Near-limit (≥90%), full,
      over-limit, zero-limit (closed), unlimited, and unauthorised /
      maintain-liabilities-only states read correctly in text (not colour
      alone), with sort/filter behaving and counts matching the rows.
- [ ] Freshness label **ticks**: leave the page open untouched — "Updated
      just now" becomes "Updated 1 minute ago", then keeps counting
      minutes, without any interaction or refetch.
- [ ] Lock, log out, or force a refresh error (block Horizon, then
      refresh): the previous fetch time does not survive — after unlocking
      again the label reflects only the new fetch, and a failed refresh
      never leaves stale data labelled fresh.

## 17. Anchors (SEP-24) and E2E harness

- [ ] Anchors page on testnet shows Stellar's practice test anchor
      labelled testnet-only / no real cash (SRT only), and offers no way
      to add an anchor by typing a domain; on mainnet it shows the honest
      unconfigured state. (Adding an anchor is a maintainer-reviewed code
      change; see docs/security.md, including the deliberate `noopener`
      exception scoped to the testanchor.stellar.org origin.)
- [ ] With the practice test anchor: deposit/withdraw launch,
      leaving-Nyx interstitial, callback tx-id persists across reload,
      and a callback from a different origin/window is ignored.
- [ ] Playwright harness: see docs/e2e-playwright.md — `@playwright/test`
      1.66.0 exact-pinned (maintainer-approved, Chromium only, no CI
      change in this PR); suite passes 3× locally with failure artefacts.

## 18. Resumable send drafts (issue #36)

- [ ] **Reload mid-draft**: enter destination, asset, decimal amount (e.g.
      `0.0000001`), and memo on `/send`, then reload (F5) and unlock within the
      2-minute lock grace window → `/send` opens in **editing** (never
      review/submitting), restores all fields, displays **"Restored draft —
      please re-check"**, and re-runs validation/account/asset checks before
      **Review payment** enables.
- [ ] **Lock/unlock past grace window**: fill a draft, click **Lock** (or wait
      for auto-lock), wait >2 minutes, then unlock and visit `/send` → draft is
      cleared with a non-blocking notice and no submittable tx is resurrected.
- [ ] **Network banner state & wrong-network draft**: verify `NetworkBanner`
      shows `testnet`; planting a `mainnet` draft under `nyx.send_draft.v1` and
      opening `/send` discards it with a non-blocking notice, not a crash.
- [ ] **Corrupt / expired / wrong-version draft**: plant corrupt JSON, an old
      schema version, or an expired `updatedAt` in `nyx.send_draft.v1` → `/send`
      discards it cleanly with a non-blocking notice.
- [ ] **Explicit discard & successful-send clearing**: clicking **Discard draft**
      clears fields and removes `nyx.send_draft.v1` from `localStorage`;
      completing a send clears `nyx.send_draft.v1` immediately on confirmation.
- [ ] **Multi-tab & missing trustline/destination**: editing in a second tab
      updates the first tab into **editing** with a visible notice; drafting an
      untrusted asset or an unfunded/merged destination blocks **Review payment**
      with an inline explanation.

## 21. Anchor flow shell, recovery, and accessibility (issue #61)

Automated coverage is `tests/anchors-flow.test.tsx` (neutral registry and
capabilities, pre-checks, announcement throttle, SEP-38 indicative quotes,
SEP-6 API client, and component tests for the SEP-24 journey, SEP-6 path,
reload recovery, duplicate-start guard, anchor-down recovery, validation
error summary, and account switch). Fixtures use generic example domains; no
partner is named. The manual pass below needs a keyboard and a narrow
viewport (DevTools device toolbar).

- [ ] **/anchors** shows the step indicator (`1. Details & quote` … `4. Track
status`), a **Testnet preview** badge on testnet, and a neutral anchor
      list with capabilities (SEP-24 / SEP-6 / SEP-38 draft) and no ranking.
- [ ] Withdraw/deposit with an issued asset and no trustline → a plain-language
      trustline blocker with an **Add a trustline →** link appears **before**
      any authentication request; Start is disabled. Low spendable XLM shows
      the reserve blocker with a **Receive XLM →** link.
- [ ] Enter an amount and choose **Get indicative quote** → the panel is
      labelled **Indicative quote (SEP-38 draft)** with sell/buy amounts,
      price, and expiry; a quote failure shows a safe message and still lets
      you continue.
- [ ] Start a SEP-24 deposit → step moves to "You are leaving Nyx" with the
      anchor transaction id. **Back** returns to details; the pending record
      is still listed and Start is blocked by the duplicate-start guard
      (Resume / Check status / Dismiss still work).
- [ ] Reload the page at any step → pending transactions appear under
      **Anchor sessions on this device** with Resume, Check status, and
      Dismiss; a record started with a different account shows a notice and
      its Resume/Check status buttons are disabled.
- [ ] With an anchor configured for SEP-6, choose **API (SEP-6)** and start →
      the transfer id is saved and shown; **Check status** updates it and a
      terminal status marks it returned and scrubs any stored URL.
- [ ] Block the anchor's transfer endpoint, then start from details → the
      error is shown, the flow returns to details with no record created, and
      retrying recovers.
- [ ] Enter an invalid amount (`0`, 8 decimals) and a 29-byte memo → error
      summary at the top lists both messages as links to the fields, receives
      focus, and Enter on a link moves to that field.
- [ ] Keyboard only: Tab through anchor choice, direction, asset, protocol,
      amount, quote, memo, Start; focus moves to the step heading on each
      stage change; stage and status changes are announced via a polite
      live region and repeated status checks are throttled; works at 360px
      width with no horizontal scroll.
- [ ] Switch account mid-flow (log out/unlock another key in another tab) →
      the flow resets to step 1 and pending transactions stay tied to the
      original account.

## 20. Connectivity and degraded-network UX (issue #80)

Automated coverage is `tests/connectivity.test.ts` (probe classification,
captive-portal rejection, probe timeout, debounce, rapid toggling, stop on
lock/hidden, user-triggered check, submission guidance). The manual pass below
uses DevTools → Network → Offline and throttling.

- [ ] While unlocked, the banner shows **Online** and the `/status`
      Connectivity card shows state, last checked time, and latency. Only the
      configured Horizon root is requested (check DevTools → Network); no
      third-party hosts are contacted.
- [ ] DevTools → Offline: within ~1–2 seconds the banner shows **Offline** and
      dashboard/history show a stale notice with the last-updated time and a
      **Retry** button. Receive still shows the address and QR code, with an
      offline note.
- [ ] Toggle Offline on and back on quickly (<1s): no offline banner flash.
- [ ] Send and Trustlines are disabled with a plain-language reason while
      offline; the reason is announced politely and focus does not move.
- [ ] Throttle to Slow 3G: a probe above the slow threshold shows **Degraded —
      slow connection**, Send/Trustlines show a warning but stay usable.
- [ ] Block the Horizon host (or simulate timeout): banner and `/status` show
      **Degraded**, and **Check again** triggers a fresh probe. While sending,
      the button shows progress, a timeout shows an honest error with retry,
      and no duplicate submission is made automatically.
- [ ] Lock the wallet: probing stops (no Horizon requests in DevTools) and the
      banner says connectivity is paused while locked. Hide the tab: probing
      stops until the tab is visible again.
- [ ] Screen readers: state changes are announced via a polite live region,
      and keyboard focus is never moved by a connectivity change.

## 19. Pending-transaction tracker (issue #44)

Automated coverage is `tests/tx-tracker.test.ts` (mocked Horizon responses for
success, failure with result codes, not-found-yet with backoff, transient
errors, full-window unknown, expiry/retention/cap, dedupe, network filtering,
and history reconciliation). Manual testnet pass below.

- [ ] Send a small testnet payment from `/send`; after success open `/status`:
      the **Submitted transactions** card lists the hash as **pending** (or
      already **confirmed** if the network finalized quickly) with amount,
      asset, and a shortened destination.
- [ ] Reload the browser immediately after submitting: the tracker entry
      survives, polling resumes, and the entry resolves to **confirmed**.
- [ ] Dashboard Activity shows the payment exactly once, linked to its hash
      (not missing while history lags, not duplicated when history catches up).
      Once history contains the hash, the tracker entry is retired and the
      status card no longer lists it.
- [ ] Deliberately submit a failing testnet payment (e.g. send a custom asset
      to an account without a trustline): the tracker resolves it to **failed**
      and shows plain-language text with a next step (for example, "The
      recipient does not have a trustline…"), with no raw XDR.
- [ ] Stop the tracker with **Dismiss** / **Stop tracking** and confirm the
      entry is gone from storage (`nyx.tx_tracker.v1` in localStorage).
- [ ] Simulate a hash that never appears (or block Horizon transaction lookups
      in DevTools): after the tracking window the entry becomes **unknown —
      check explorer** with a working **Copy hash** button, not "failed".
- [ ] Switch network config (testnet ↔ mainnet build): tracker entries for the
      other network are not listed and their hashes are never polled against
      the wrong Horizon.
- [ ] Lock the wallet while an entry is pending: polling stops (no Horizon
      requests in DevTools); unlocking resumes tracking.
- [ ] Confirm localStorage `nyx.tx_tracker.v1` contains only hash, network,
      account, destination, asset, stroops amount, timestamps, and poll state —
      no secret key, seed, password, session material, signed XDR, or builder
      output.
