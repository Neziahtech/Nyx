# Privacy and network observability

Status: **design analysis, docs-only** (issue #27). No network-send
behaviour, endpoints, retry logic, or keystore/session code changed by this
document. The disclosure copy below is a **draft pending maintainer approval**
and is not yet shown in the app.

Nyx is a self-custody, client-side wallet. It has no Nyx backend, no
analytics, and no error reporting. Your secret key and password never leave
your browser. That does **not** make you anonymous: every request Nyx makes to
load data or submit a transaction goes directly from your browser to a
third-party service, and that service necessarily learns some information
about you — at minimum your IP address, browser details, and what you asked
for.

This document maps what is sent, when, by which module, and what a user,
maintainer, or network observer can learn from it. It then evaluates
minimisation options honestly (each with benefit, cost, and what it does not
protect against) and proposes a prioritised backlog for maintainers.

## Request inventory (as of `main` at `069075c`)

All application network access goes through `lib/stellar/` or the modules
listed below. There are no third-party scripts, fonts, analytics, or images
loaded at runtime: fonts are self-hosted at build time by `next/font`, and the
app icon is served from the app origin.

| Caller / trigger                                                      | Request                                                                                                 | Identifiers sent                                                                              | Observer                                 |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------- |
| App load, any route                                                   | `GET /`, `/_next/static/*`, `/icon.svg`, self-hosted fonts                                              | IP, user-agent, requested path, TLS SNI (no app cookies)                                      | Hosting provider (Netlify), network      |
| `WalletProvider` → `account.ts` on unlock, refresh, send, trustline   | `GET {horizonUrl}/accounts/{G…}`                                                                        | **Account public key** in URL path, IP, user-agent, timing; retried up to 3× on 429/5xx/reset | Horizon operator (SDF), network          |
| `HistoryList` → `payments.ts` on dashboard open and **Load more**     | `GET {horizonUrl}/accounts/{G…}/payments?limit=20&order=desc[&cursor=…]`                                | **Account public key**, cursor, IP, timing                                                    | Horizon operator, network                |
| History memo enrichment (`payments.ts`) for each unique tx on a page  | `GET {horizonUrl}/transactions/{hash}` (parallel, up to one per row)                                    | **Transaction hashes** linked to the account, IP, timing                                      | Horizon operator, network                |
| `SendForm` → `payments.fetchBaseFee()` on review and again on confirm | `GET {horizonUrl}/fee_stats`                                                                            | IP, timing (no account id in the request, but correlated by IP/time)                          | Horizon operator, network                |
| Send confirm / trustline add / remove / log out (none)                | `POST {horizonUrl}/transactions` with signed XDR                                                        | **Transaction** (source, destination, asset, amount, memo, signature), IP, timing             | Horizon operator, network, public ledger |
| `BalanceList` Friendbot button (explicit click)                       | `GET {friendbotUrl}?addr={G…}`                                                                          | **Account public key**, IP                                                                    | SDF Friendbot, network                   |
| `AssetSearch` on typing in trustlines (debounced)                     | `GET {horizonUrl}/assets?asset_code=…[&asset_issuer=…]&limit=200` (pagination on same origin)           | Search text (asset code/issuer, never secret-shaped input), IP, timing                        | Horizon operator, network                |
| `SendForm` for `name*domain` on typing, review, and confirm           | `GET https://{domain}/.well-known/stellar.toml`, then `GET {FEDERATION_SERVER}?q=name*domain&type=name` | Typed **federation name and domain** to that domain, IP, timing (no account id)               | That domain's server, network            |
| `StatusPage` "Check Horizon" button (explicit click)                  | `GET {horizonUrl}/`                                                                                     | IP, timing                                                                                    | Horizon operator, network                |
| `ContractInvokeForm` "Simulate" button (explicit click)               | Soroban RPC JSON-RPC: `getAccount(source)`, `simulateTransaction(unsigned tx)`, `getLedgerEntries`      | **Connected account**, contract id, function name, arguments, IP, timing                      | Soroban RPC operator, network            |
| `StreamViewer` refresh (explicit click, configured testnet contract)  | Soroban RPC `simulateTransaction` (`get_stream`, token metadata), `getLatestLedger`                     | Account-independent read, stream id, contract id, IP, timing                                  | Soroban RPC operator, network            |
| Anchors page SEP-24 flow (explicit user action)                       | `testanchor.stellar.org`: SEP-10 `/auth` and `/sep24` requests, plus interactive popup                  | **Account public key** (and signed SEP-10 challenge), IP, data typed into the anchor          | Test anchor operator, network            |
| Explorer links (only when clicked)                                    | `https://stellar.expert/...`                                                                            | Account/tx in URL, IP, at click time                                                          | Explorer operator, network               |

Notes on the inventory:

- `lib/stellar/trustlines.ts` itself performs **no network requests**; it only
  builds unsigned `changeTrust` transactions. Adding, removing, or sending an
  asset goes through the same `POST /transactions` path above, and balance
  refreshes go through `GET /accounts/{G…}`.
- `lib/stellar/client.ts` is the single Horizon server instance and timeout
  policy. Error responses and logs are redacted in `lib/errors.ts`; secret
  keys are never included in any request.
- There is no service worker, no background sync, and no push notification.
- A separate incoming-payment watcher proposal adds periodic
  `/accounts/{G…}/operations` polling while unlocked and visible. It must be
  reviewed against this document when merged (pause when hidden/locked,
  single subscription per account+network, cursor persistence described
  there).

## Data-flow by session state

| State                      | Outbound requests                                                                                                                                                                                                                                                                                                                                                         | What is exposed / retained                                                                                                                                                                                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Locked** (wallet stored) | Static app assets only. No Horizon account, history, fee, or asset requests are made by Nyx while locked. A user who explicitly clicks a status/anchor/contract/stream action on a reachable page can still cause that explicit request.                                                                                                                                  | Host sees IP/UA/path. Encrypted keystore `nyx.keystore.v1` stays in localStorage; contacts and recent contract calls may also be in localStorage. No secret key leaves the browser. Account data from the previous session is cleared from memory.                       |
| **Unlocked**               | Static assets, plus `GET /accounts/{G…}` on unlock/refresh/send/trustline, history + memo requests on dashboard, `/fee_stats` on send review/confirm, `/assets` on search, federation lookups on typed `name*domain`, and `POST /transactions` on confirm.                                                                                                                | Horizon sees the account public key, IP, and when the user unlocks/refreshes/navigates. Memo requests reveal transaction hashes. Hosting provider sees IP/UA. Auto-lock (5 min idle) and Lock stop further scheduled/automatic account requests and clear account state. |
| **Background tab**         | No separate periodic polling loop on current `main`; the dashboard refreshes on demand, rate-limited to at least 10 seconds between polls (see `docs/architecture.md`). An in-flight request when the tab hides finishes (browser/network timing). Friendbot confirmation polling already waits while hidden. Auto-lock fires after 5 minutes idle and locks the session. | Horizon still sees requests made just before hiding and the IP. The browser may throttle timers while hidden; the auto-lock timer is the existing mechanism that ends the unlocked session.                                                                              |

## What can be inferred

- **Account ownership and activity by Horizon (or any network observer):**
  the public key is in the URL path of account, history, and payment queries.
  Anyone watching that traffic learns which account is active, from which IP,
  and when the wallet is opened, refreshed, or used to send. Multiple queries
  from one IP (or one browser) can be linked to each other. Stellar accounts
  and transactions are public on-chain anyway; privacy risk is the link
  between the account and the person/IP/timing, and between multiple accounts.
- **Activity patterns:** opening the dashboard triggers account + history
  requests; "Load more" reveals pagination interest; Send triggers fee stats
  then a submission; trustline search reveals asset interest.
- **Shared device:** browser HTTP cache, back/forward cache, and disk cache
  may retain response bodies for account/history/fee/asset requests; the
  encrypted keystore stays in localStorage until Log out. Someone using the
  same browser profile can also open `/status` or the explorer links.
- **No anonymity guarantee:** Nyx does not proxy requests, does not operate a
  mixing service, and cannot hide a user's IP from the services it talks to.

## Edge cases to design for

1. **Horizon correlating multiple accounts from one IP.** Two wallets in one
   browser/profile make requests from the same IP and browser fingerprint.
   Mitigations reduce (separate browser profiles/IPs/VPN, configurable
   endpoint) but cannot prevent correlation from on-chain links (e.g. a
   funding transfer between the accounts).
2. **History polling revealing activity patterns.** Request timing and
   pagination reveal when the user is active and interested in older history.
   Avoiding fetches while locked/hidden and caching reduce, but do not hide
   the server's own request logs.
3. **Malicious or lying Horizon endpoint (configurable endpoint).** A
   user-supplied Horizon URL can lie about balances, history, fee stats, or
   sequence numbers, censor or delay submissions, and log the account and IP.
   It can also show a false balance and accept a signature intended for a
   different fee/sequence. Any future configurable endpoint must be explicit
   opt-in, HTTPS-only, prominently warned as untrusted, and shown on
   `/status`; it is not a privacy cure — it moves trust to another operator.
4. **Shared-device browser cache.** Responses retained in browser/disk cache
   or back-forward cache can be read by the next person using the profile.
   `Referrer-Policy: no-referrer` already limits referrer leakage, but does
   not clear cached API responses. Use `cache: "no-store"` (or verify Horizon
   cache headers) and a clear-on-lock strategy; document that Log out only
   deletes the keystore.

## Minimisation options and trade-offs

Each option below is **design only** in this PR. Network-send changes in
`lib/stellar/*` and keystore/session changes are maintainer-only.

### 1. Request batching / short-lived in-memory caching

- **Benefit:** fewer account/history calls (coalesce duplicate in-flight
  requests, short TTL for account/history; memo lookups only when a row is
  visible or expanded), lowering request count and timing signal.
- **Cost:** stale balances/sequence can cause a `tx_bad_seq` rejection; needs
  explicit invalidation after submit, on account switch, and on lock; more
  complexity in the read path. Horizon has no batch endpoint for these reads.
- **Does not protect against:** the first fetch of an account revealing it and
  the IP; Horizon logging during the session; on-chain correlation; hosting
  provider metadata.

### 2. Avoid fetching while locked and in background tabs

- **Benefit:** keeps a stored/locked wallet quiet; no account queries until
  unlock; no polling from hidden tabs; limits exposure window.
- **Cost:** low; requires discipline in every new feature and tests that
  assert no network calls when locked/hidden (future watcher must pause when
  hidden and stop on lock).
- **Does not protect against:** requests made while unlocked, the static app
  load from the host, or the IP/timing of requests the user explicitly
  triggers.

### 3. Configurable Horizon endpoint (advanced, high risk)

- **Benefit:** lets a user point Nyx at their own or a community Horizon node
  instead of SDF's public node, reducing what one operator sees and
  distributing trust.
- **Cost:** a malicious Horizon can lie about balances, history, fee,
  sequence, and submission outcome (see edge case 3); it can log account+IP
  just as easily. Needs HTTPS-only validation, opt-in warning, endpoint
  display on `/status`, and likely a way to step back to the default. Config
  and CSP changes are maintainer-only and currently build-time.
- **Does not protect against:** the new endpoint operator seeing account/IP;
  network observers seeing TLS metadata; on-chain linkability; a malicious
  endpoint deceiving the user. Must not be described as making Nyx anonymous.

### 4. Tor / VPN guidance

- **Benefit:** hides the user's IP from Horizon, the host, anchors, and
  federation domains (from the endpoint's view); reduces IP-based correlation
  across services.
- **Cost:** latency and occasional failures/blocked exit nodes; VPN operator
  becomes a new observer; Tor/VPN can be slow for testnet requests and may
  break federation/anchors. Guidance only — no bundle or network change.
- **Does not protect against:** the account public key still appearing in
  requests; timing correlation by the endpoint; on-chain links; a malicious
  VPN; browser fingerprinting; the local device/browser cache.

### 5. Referrer and cache-header hygiene

- **Benefit:** prevent account/tx URLs leaking via referrers (already
  `Referrer-Policy: no-referrer`), and stop account/history/fee/asset
  responses lingering in browser or shared-device caches by using
  `cache: "no-store"` on sensitive GETs (and/or verified `Cache-Control:
no-store`), plus documenting a clear-on-lock action for local state.
- **Cost:** loses browser HTTP caching (slightly more requests, more load on
  Horizon); needs care not to break offline-friendly static assets.
- **Does not protect against:** Horizon's own logs, network observers, IP
  exposure, or the encrypted keystore remaining in localStorage until Log
  out. It only reduces local retention.

### 6. Reduce memo fan-out on history pages

- **Benefit:** currently every unique transaction hash on a page triggers a
  `/transactions/{hash}` GET; fetching memos lazily or from already-loaded
  data reduces transaction-hash disclosure and request burst.
- **Cost:** a row may show a loading/memo-less state until expanded or the
  memo is fetched; a small amount of UI complexity.
- **Does not protect against:** the account query itself or Horizon seeing
  the history request; on-chain transaction visibility.

### 7. Static asset and host hygiene

- **Benefit:** no third-party scripts/fonts/analytics (already true);
  self-hosted fonts; minimal headers; static hosting provider sees only
  IP/UA/path.
- **Cost:** low; keep it that way (any new third-party script/dependency
  needs CSP/security review).
- **Does not protect against:** the host seeing IP/UA and when the user
  visits; DNS/TLS metadata; the wallet's own Horizon requests.

## Proposed user-facing disclosure (draft — maintainer approval required)

Proposed placement: a "Privacy" card on `/status` (linked from the footer and
network banner) and the same copy in docs. Plain language, no claim of
anonymity or unlinkability.

> **What Nyx shares**
>
> Nyx runs in your browser. There is no Nyx server, no account system, and no
> analytics. Your secret key and password are never sent anywhere.
>
> To do its job, Nyx talks directly from your browser to other services:
>
> - Stellar Horizon, to load your balances and history and to submit a payment
>   after you confirm it. Horizon sees your account's public address, your IP
>   address, and when you use Nyx.
> - Friendbot, only when you click the funding button (it sees your public
>   address and IP).
> - Stellar's Soroban RPC or a test anchor, only when you use contracts,
>   streams, or the anchor flow.
> - A domain you type for a federation name (`name*domain`), to ask that
>   domain where the name points.
>
> These services can link requests that come from the same IP address or
> browser. Stellar accounts and transactions are public on the network.
> Nyx does not hide your IP address and does not make you anonymous. If you
> need to hide your IP from these services, use a VPN or Tor. You can also
> check what a running build talks to on this Status page.
>
> When Nyx is locked, it does not ask Horizon for your account.

Maintainer approval is required before this copy ships in the UI: confirm
each sentence still matches the build (including any watcher/pricing
requests) and that no sentence overstates protection.

## Prioritised maintainer backlog

Each item is independently shippable and does not depend on the others. No
item changes signing, keystore, or session internals without separate
maintainer review.

| Priority | Change                                                                                                        | Complexity   | Notes / files                                                                                    |
| -------- | ------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------ |
| P0       | Add the approved privacy disclosure to `/status` and link it from this doc                                    | S (1–2 h)    | `app/status/page.tsx`, copy in this doc; docs-only UI card; no network change                    |
| P0       | Fetch `cache: "no-store"` for account/history/fee/asset responses (and verify no sensitive cache headers)     | S (2–4 h)    | `lib/stellar/client.ts`, `payments.ts`, `asset-search.ts`; read-path maintainer review           |
| P0       | Add regression tests that locked state makes no Horizon account/history requests and lock clears state        | S (2–4 h)    | `tests/`, component/service tests; guards future features                                        |
| P0       | Add memo enrichment lazily / reduce tx-hash fan-out on history page                                           | M (1 day)    | `lib/stellar/payments.ts`, `components/HistoryList.tsx`; keep plain-language errors              |
| P1       | Add Tor/VPN and shared-device guidance to user docs / status page                                             | S (1–2 h)    | `docs/privacy.md`, `app/status/page.tsx`; no code changes                                        |
| P1       | Request coalescing + short-TTL in-memory cache with invalidate-on-submit/lock                                 | M (1–2 d)    | read path `account.ts`/`payments.ts`; requires careful `tx_bad_seq` handling tests               |
| P1       | Clear local state/cache on lock (contacts/recent data choice documented; browser cache guidance)              | M (1 day)    | `components/WalletProvider.tsx`, local stores; session internals maintainer-only                 |
| P2       | Design and implement opt-in configurable Horizon endpoint with untrusted warning, HTTPS validation, `/status` | L (2–4 d)    | `lib/env.ts`/`config.ts`, CSP, `/status`; deploy/build config maintainer-only; adversarial tests |
| P2       | Cross-check balances/fee against a second source option (for configurable endpoint users)                     | L (2–3 d)    | read path; design first — cannot trust one lying endpoint to verify another                      |
| P2       | Review watcher/pricing polling privacy when those features land (ETag/conditional requests, visibility pause) | S (half day) | `lib/stellar/watcher.ts`, `valuation.ts` in their PRs; map must be updated                       |

## Verification of this inventory

- Inventory compiled by reading every network call site in `lib/`: `client.ts`,
  `account.ts`, `payments.ts`, `trustlines.ts`, `friendbot.ts`, `federation.ts`,
  `asset-search.ts`, `streampay.ts`, `lib/soroban/rpc.ts`, `lib/anchors/auth.ts`,
  `lib/anchors/sep24.ts`, plus all `fetch(` / `horizon.` / `rpc.Server` uses in
  `components/` and `app/` (searchable by `fetch(`, `horizon.`, `new rpc.Server`,
  `stellar.org`).
- Static asset check: the local production build (`npm run build && npm
start`) serves only app-origin JS/CSS/fonts/icon; Next self-hosts
  `next/font`; no third-party runtime origin appears in the document.
  Response headers include `Referrer-Policy: no-referrer` and the CSP (local
  build only; deployed headers not verified here).
- Limitation: this environment had no live browser network capture. A
  maintainer should run the app with DevTools → Network (or a proxy) once and
  reconcile against the table above; if any request is missed, update this
  document in the same PR as that finding.
