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

## 18. Orderbook viewer (issue #48, read-only)

Automated: `tests/orderbook.test.ts` (normal/empty/one-sided/large/
repeating-decimal fixtures, exact spread, reciprocal swap). Live Horizon
comparison recorded 2026-12-18 during development (public testnet,
read-only API, not a UI pass): XLM/USDC
(`GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`) best bid
0.1080000, best ask 0.1188000 — the parser reproduces these rationals
exactly from the recorded fixture shape.

- [ ] Market tab → pick a held/trusted pair → bids/asks match Horizon
      `/order_book` for the same pair; full issuers shown; pair in URL
      survives reload/share.
- [ ] Swap pair direction → prices invert; empty/one-sided pair shows the
      explicit state, not zeroes; stale label appears after 30s hidden.
- [ ] Polling pauses while tab hidden or wallet locked.

## 19. Swap quote explorer (issue #49, read-only)

Automated: `tests/paths.test.ts` (multi-hop, no-path, trustline,
untrusted-only, pool-share exclusion, boundary, slippage bounds). Live
Horizon comparison recorded 2026-12-18 (read-only API): strict-send
10 XLM → USDC (issuer above) returned destination 22.2679888 with an
empty path — note this routes through pool liquidity and need not match
the orderbook mid-price; the UI displays Horizon's amounts verbatim.

- [ ] Swap quotes tab → quote a liquid pair; hop-by-hop path, rate, and
      expiry countdown show; expiry requotes; editing inputs discards the
      old quote visibly; no execution button exists.
- [ ] Destination without trustline, no-path pair, and unaffordable
      strict-receive each show their distinct state.

## 20. Balance breakdown (issue #52)

Automated: `tests/reserves.test.ts` (subentry mixes, liabilities,
exactly-at-minimum, sponsorship, base-reserve change, clamping).

- [ ] Dashboard → available vs total per asset; expand "Why isn't it all
      available?" → components reconcile to the total; estimated label
      appears only when the ledger read fails (block Horizon to check).
- [ ] Send form shows available-to-send context; amount above available
      is blocked naming the available amount.

## 21. Component test suite (issue #86)

`tests/components/` runs on existing tooling only — vitest + jsdom +
ReactDOM `act`, already in devDependencies. **No new devDependency was
added**; Testing Library would need recorded maintainer approval first
(the issue's approval gate). Queries are by role/label/text via
`tests/components/helpers.tsx`, never by CSS class or snapshot, so
blush-token changes cannot break selectors. Wallet/Horizon are mocked at
the component boundary; no real seeds; offline and deterministic (no
sleeps — microtask flushes and explicit promise resolution).

Coverage: SendForm validation/submit-disabled/announced errors/
exactly-once confirm + available context; BalanceList
native/issued/zero/loading/empty/error + breakdown; HistoryList
loading/empty/error/rows/pagination/async-after-unmount; WalletGate
checking/locked/none/unlocked/public-path, auto-lock transition with no
protected flash.

Verified during development: deliberately breaking a validation rule
(memo limit 28 → 2800 bytes) made the SendForm memo test fail; reverted.

Adding a component test: create `tests/components/<name>.test.tsx` with
`// @vitest-environment jsdom` on line 1, mock `WalletProvider` (and any
Horizon module) with `vi.mock` + a mutable state object, render via
`createHarness()`, and assert on roles/labels/text.

## 22. Corrupted and partially-migrated storage recovery (issue #33)

Automated coverage is `tests/recovery.test.ts` (fixture matrix, quota, private
mode, concurrent tabs, downgrade, migration rehearsal) and
`tests/components/recovery-ui.test.tsx` (wallet status mapping, `/unlock`
recovery cards, `/create` overwrite confirmation). Fixtures live in
`tests/fixtures/storage-fixtures.ts` and contain no real secrets. See
[docs/recovery.md](recovery.md) for the state map and repair UX spec.

- [ ] DevTools → Application → localStorage: confirm only
      `nyx.keystore.v1` exists for a v1 wallet; note there is no metadata key.
- [ ] Replace the value with truncated JSON, reload `/unlock` → "Wallet data
      is damaged" card, not a blank screen and not `/create`; the replace
      button stays disabled until the acknowledgement is ticked; DevTools
      still shows the same damaged value after the page loads.
- [ ] Replace the value with `{"version":2,...}` → newer-version copy and no
      password prompt; open `/create` → create/import stay disabled until the
      acknowledgement is ticked, and "Go to recovery" returns to `/unlock`.
- [ ] Remove `nyx.keystore.v1` → `/unlock` redirects to `/create` (clean no
      wallet). Clear/deny site storage (private mode or blocked storage) →
      "Wallet storage is unavailable", distinct from no wallet and damaged.
- [ ] Fill `/create` while a locked wallet exists: the acknowledgement
      checkbox is required before create/import; no stored value changes
      until a wallet is actually finalized.
- [ ] Confirm a damaged/valid blob with a sibling `nyx.keystore.v2` or
      `nyx.keystore.meta` key: v1 saves/deletes never remove the sibling key.
- [ ] Manual worst-three notes from docs/recovery.md recorded in the PR with
      browser profile and screenshots.

## 23. Anti-phishing cues and copy checklist (issue #23)

Automated coverage is `tests/components/anti-phishing.test.tsx` (origin and
network context, unlock/create notices, password-prompt copy, public
`/status` help section, locked-state privacy). Design rationale and rejected
ideas are in [docs/security.md](security.md#anti-phishing-cues-and-origin-awareness-issue-23).

- [ ] Every screen shows the current origin in the network banner; reload
      on `/unlock` and `/create` and confirm the origin matches the address bar.
- [ ] Unlock screen carries the origin/bookmark/password-manager reminder
      without blocking the password field or Unlock button.
- [ ] Create screen carries the reminder on every step; create/import still
      work on a clean profile.
- [ ] Every password field states why Nyx asks and that support will never
      ask for the password or secret key: unlock password, create password,
      confirm password, and import secret-key field.
- [ ] Header has a **Verify site** link; `/status` help is readable while
      locked and shows no account address, balances, or secret.
- [ ] Help covers bookmarks, password managers bound to the origin,
      shortened/redirected links, PWA installed from a clone origin, what to
      do after entering a password on a suspect site (create fresh wallet,
      move funds, treat old key as burned), and reporting clones without
      sharing secrets.
- [ ] Copy review: no text claims a badge, logo, or in-page message proves
      the site is genuine; no cue implies testnet branding guarantees
      mainnet safety; cues use text, not colour alone.
- [ ] Locked-state review: `/unlock` shows only the existing short stored
      address; reports clone via GitHub private vulnerability reporting
      (`https://github.com/NoctraHQ/Nyx/security`).

## 24. Auto-lock warning and locked reason (issue #19)

Automated coverage is `tests/auto-lock-ui.test.ts`,
`tests/components/auto-lock-warning.test.tsx`,
`tests/components/lock-reason-provider.test.tsx`, and the UI-observable
schedule check in `tests/session.test.ts`. Audit, design, and the proposed
session interface are in [docs/auto-lock.md](auto-lock.md). Session internals
and the 5-minute timeout are unchanged.

- [ ] Unlock the wallet and leave `/send` and `/trustlines` untouched. At
      about 4:30 a non-modal card appears bottom-centre: "Automatic lock in
      30s" with "Any click or key press resets the timer" and the
      unsent-input warning. It does not steal focus or block the form.
- [ ] Click or type before the countdown ends: the warning disappears and
      the session stays unlocked for another ~5 minutes. The warning itself
      never extends the session (no extend button by default).
- [ ] Let the countdown finish: the session locks at 5 minutes even while
      the warning is visible; `/unlock` shows "Locked after 5 minutes
      without activity" (or the manual/background reason as applicable).
- [ ] Press **Lock** from the Header: `/unlock` shows "You locked this
      wallet" and explains the stored wallet remains and form input was not
      saved.
- [ ] Hide the tab, wait past 5 minutes, then refocus: `/unlock` shows
      "Locked after inactivity in a background tab" and says background
      time counts. Reloading `/unlock` directly shows no invented reason.
- [ ] Keyboard/screen-reader pass: tab to the password field after a lock
      (focus is not stolen by the warning); the live region announces
      "Automatic lock in 30 seconds" at the warning start and at 10s/5s/1s;
      text (not colour) carries the message and there is no animation.
- [ ] Change the system clock during the idle window: the warning still
      appears 30s before the lock and the countdown stays sensible.
- [ ] DevTools → Application → localStorage: starting a form and letting
      auto-lock fire writes no password, secret key, amount, or signed
      payload. Entries before opening `/send` remain unchanged.
- [ ] PR notes/screenshots: idle path, hidden-tab path, and manual-lock path
      recorded with browser profile and version (usability notes in
      docs/auto-lock.md section 5).
