# Playwright E2E harness for core wallet flows

Status: **harness delivered, maintainer approval gate still closed**
(issue #81).

## The approval gate (blocker)

Adding Playwright means a new devDependency and, eventually, a CI workflow
change. Both are maintainer-only, and no maintainer approval for either is
recorded on issue #81 (the comments are the contributor application and the
Wave assignment notice). Per the issue scope, this change therefore delivers
the harness design, specs, fixtures, config, and this document **without**
touching `package.json`, `package-lock.json`, or `.github/workflows/`.

Consequences until a maintainer approves:

- The specs import `@playwright/test`, which is not installed, so the suite
  cannot be executed yet. It has **not** been run; see "First approved run"
  below for what to verify when it is.
- `playwright.config.ts` is a plain-object export with no package import, so
  the config itself is valid the moment the package lands (it can optionally
  switch to `defineConfig`/`devices` then).
- Each file under `e2e/` starts with `// @ts-nocheck`, because the repo
  `tsconfig.json` includes `**/*.ts` and the missing package would otherwise
  break `npm run typecheck` for everyone. Removing those lines is part of
  the approval checklist below. The unit suite is unaffected either way:
  `vitest.config.ts` only includes `tests/**/*.test.ts`.
- No keystore/session/signing/tx-building code was modified to make specs
  pass, and no `data-testid` hooks were added to components.

## What is covered

All specs run Chromium-only against mocked Horizon (see "Determinism").

| Spec                        | Flows                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `e2e/create-wallet.spec.ts` | No-wallet redirect to `/create`; backup screen (public/secret shape, Continue gated on "I've saved my secret key"); short password and mismatched confirmation blocked; lands on dashboard; only the encrypted `nyx.keystore.v1` blob is stored, with the documented shape. Malformed import stores nothing.                                            |
| `e2e/unlock-lock.spec.ts`   | Lock → `/unlock` with stored-account short address and the 5-minute auto-lock notice; protected routes bounce while locked; wrong password shows the generic message; correct password unlocks. Reload re-locks (memory-only key). Auto-lock after 5 idle minutes via Playwright's fake clock, no real waiting.                                         |
| `e2e/dashboard.spec.ts`     | Unfunded empty state with Friendbot link (asserted, never followed); funded balances with spendable-after-reserves, reserve explanation, issued-asset row; Horizon 500 surfaces the plain-language error with Retry.                                                                                                                                    |
| `e2e/receive.spec.ts`       | Receive address equals the created wallet, QR SVG renders, explorer link, Copy puts the exact address on the clipboard.                                                                                                                                                                                                                                 |
| `e2e/send.spec.ts`          | Validation: bad destination, 8-decimal amount, 29-byte memo, zero amount, above-spendable naming the spendable balance — all block review, nothing submitted. Review shows destination/asset/amount/memo/fee; Back keeps the form; Confirm submits against the mock and shows the tx hash. `op_no_trust_line` rejection is explained in plain language. |
| `e2e/trustlines.spec.ts`    | Existing trustline lists code, full issuer, balance, and cannot be removed at non-zero balance; empty state; add-form validation; mocked add success; zero-balance remove after confirmation. Locators are scoped to the existing-trustlines / add-trustline card sections with exact names (see "Selectors").                                          |
| `e2e/history.spec.ts`       | Sent row with memo and explorer link; received failed row with badge and no link; "Load more" appends the older page once and stops; empty history state.                                                                                                                                                                                               |

## Design decisions

### Wallet seeding: drive the real create flow

Specs do **not** plant a keystore blob in `localStorage`. A planted blob
needs a pre-encrypted fixture for a known secret key and password —
effectively secret material in the repo, however throwaway — and would
bypass the create → backup → encrypt path the suite exists to prove.
Instead `e2e/helpers/wallet.ts` creates a fresh random throwaway wallet
through the UI in every spec (each spec gets an isolated browser context,
so storage never leaks between specs). The only cost is the real
600k-iteration PBKDF2 on create/unlock, which the 60s spec timeout covers.
No secret key is read back, returned, logged, or asserted by value anywhere;
the backup screen check is a boolean shape match so a failure report cannot
contain the key. The throwaway password is a constant in the helper.

### Determinism: all non-app traffic is intercepted

`e2e/fixtures/horizon.ts` installs one `page.route("**/*")` handler before
navigation:

- Requests to the app origin pass through.
- `horizon-testnet.stellar.org` is answered from fixtures shaped like the
  payloads the app reads (`lib/stellar/account.ts`, `lib/stellar/payments.ts`):
  account/balances/subentries/sequence, payment records with
  `type_contains`, transaction memo lookup, `fee_stats`, and transaction
  submission (success or `op_no_trust_line`). This mirrors the fixture
  shapes already used by `tests/payments.test.ts`.
- Because each spec's wallet address is random, fixtures echo back whichever
  account id was requested; balances, amounts, history direction, and dates
  are fixed, so assertions are deterministic.
- Every other external origin (Friendbot, explorer, fonts, anything) is
  aborted. The default run needs no network beyond localhost, no live
  testnet, and no real funds. There is no live-testnet mode; adding one
  would be a separate, explicitly opt-in maintainer decision, and the suite
  must never be pointed at mainnet.
- Horizon paths no fixture covers return 404 and are recorded in
  `unexpectedHorizon`; several specs assert it stays empty so mock drift
  fails loudly when the app starts calling a new endpoint. When Horizon
  payloads change, update the fixtures in the same PR as the app change.

Scenarios are selected per spec, e.g.
`mockHorizon(page, origin, { account: "unfunded" })`,
`{ history: "payments" }`, `{ submit: "no-trustline" }`. See
`HorizonScenario` in the fixture file for the full list.

### Selectors

Role/label/text selectors from the real components (`getByRole`,
`getByLabel`, `getByText`); the app has no `data-testid` attributes and
adding them is an app-code change outside this issue. Where a page repeats
the same text in several cards, locators are scoped to the card's
`<section>` (filtered by its exact heading) and use exact names — the
trustlines page is the worked example: the asset-search card's label
starts with "Asset code…" (so a substring `getByLabel("Asset code")` is
ambiguous against the add form), and the limits dashboard repeats asset
codes, issuers, and balances already shown in the existing-trustlines
card. Unscoped substring locators there would fail Playwright strict
mode or, worse, assert against the wrong card. Asserted error strings
must be copied from the component, not paraphrased — e.g. the send
destination error includes its federated-address alternative
(`components/SendForm.tsx`), and the spec asserts that exact string. Two places use
structural locators, documented in the specs: the backup screen's `<code>`
blocks (public key first) and the receive QR `<svg>`. The QR's payload
cannot be decoded from the DOM — `qrcode.react` renders paths with no
accessible name — so the receive spec proves the QR renders next to the
exact address and that Copy yields that address. If maintainers want the QR
payload itself asserted, an app-side `aria-label`/test hook on the QR
wrapper (maintainer-reviewed component change) is the clean route.

### Flake policy

- No fixed sleeps (`waitForTimeout`) anywhere; web-first assertions
  (`expect(locator).toBeVisible()` etc.) poll up to the 10s expect timeout.
- Auto-lock is tested with `page.clock`, not a 5-minute wait.
- Fixed viewport (1280×800), locale (`en-US`), and timezone (`UTC`) in the
  config so responsive nav and history dates do not vary by machine.
- Retries: 0 locally, 1 in CI. A spec that passes only on retry is a bug to
  fix and is visible as flaky in the report, not a pass to accept.
- Each spec is isolated (fresh context, fresh wallet, fresh routes) and the
  suite is fully parallel. The acceptance bar is 3 consecutive green runs.

### Failure artefacts

Configured in `playwright.config.ts`: trace `retain-on-failure`, screenshot
`only-on-failure`, HTML report (`playwright-report/`, never auto-opened),
raw output in `test-results/`. Inspect with:

```bash
npx playwright show-report
npx playwright show-trace test-results/<spec>/trace.zip
```

`test-results/` and `playwright-report/` should be added to `.gitignore`
in the approval PR (not done here to keep this change inside its file
scope).

## Approval checklist for maintainers

When approval is recorded on #81:

1. `npm install --save-dev --save-exact @playwright/test` (repo pins exact
   versions), then `npx playwright install chromium` locally
   (`--with-deps` on Linux CI). Browser download size in CI is the known
   cost; cache `~/.cache/ms-playwright` keyed on the lockfile if desired.
2. Remove the `// @ts-nocheck` header from every file under `e2e/` and fix
   any type errors that surfaces; optionally convert
   `playwright.config.ts` to `defineConfig`/`devices["Desktop Chrome"]`.
3. Add scripts, e.g. `"test:e2e": "playwright test"` and
   `"test:e2e:report": "playwright show-report"`.
4. Add `test-results/` and `playwright-report/` to `.gitignore`.
5. Only with separate CI approval: add a workflow job that installs
   Chromium, runs the suite, and uploads `playwright-report/` +
   `test-results/` as artefacts on failure.
6. Link the run instructions from `docs/testing-checklist.md` or
   `CONTRIBUTING.md` (left untouched here to stay in scope).

## Local run (after approval and install)

```bash
npm ci
npx playwright install chromium
npx playwright test            # starts `npm run dev` on 127.0.0.1:3000
npx playwright test e2e/send.spec.ts
npx playwright test --repeat-each=3   # flake check
```

The config's `webServer` starts the dev server with
`NEXT_PUBLIC_STELLAR_NETWORK=testnet` (required at startup by `lib/env.ts`)
and reuses an already-running server outside CI. To run against an
already-running app instead (e.g. a preview URL), set
`PLAYWRIGHT_BASE_URL=https://…` — the managed server is skipped, but Horizon
traffic is still mocked, so the target must be a testnet build.

Offline check: with the dev server up, the suite should pass with external
network disabled; the fixture layer aborts anything non-localhost anyway.

## First approved run — verify these

Because the suite could not be executed pre-approval, treat the first run
as verification, not a formality:

1. All specs pass 3× consecutively (`--repeat-each=3` or three full runs).
2. The fake-clock auto-lock spec: `page.clock` interaction with Next dev
   client timers and the PBKDF2 create flow.
3. The clipboard assertions in `receive.spec.ts` under headless Chromium
   permissions.
4. Intentionally break a flow (e.g. change a heading) and confirm a trace
   and screenshot land in `test-results/` and open with `show-trace`.
5. `npm run lint`, `npm run typecheck` (after removing `@ts-nocheck`),
   `npm test`, and `npm run build` still pass; run Prettier over `e2e/`,
   `playwright.config.ts`, and this file.
6. The trustlines spec's section-scoped locators: confirm each card
   `<section>` filter resolves to exactly one section and the exact-label
   lookups (`Asset code`, `Issuer address`) hit the add form, not the
   asset-search card.

## Extending the suite

- New flow: add `e2e/<flow>.spec.ts`, call `mockHorizon` before `goto`,
  seed with `createWalletViaUi`, assert with web-first matchers. Scope
  locators to their card section with exact names whenever another card
  on the page repeats the text or label prefix.
- New Horizon behaviour: extend `HorizonScenario` and the route handler in
  `e2e/fixtures/horizon.ts`; keep payloads faithful to real Horizon shapes
  and assert `unexpectedHorizon` is empty where practical.
- Never commit a real or reusable secret key, seed phrase, or signed
  transaction body. Throwaway wallets are generated per spec; fixture
  addresses are public keys only.
- Keep specs Chromium-only until maintainers approve a wider matrix.

## Observations while writing the specs (not fixed here)

- The import form's invalid-key message says a secret key is "35
  characters" (`app/create/page.tsx`); Stellar secret keys are 56. The spec
  asserts the message by prefix only. Copy fix is a maintainer call.
- The receive QR has no accessible name (see "Selectors" above).
