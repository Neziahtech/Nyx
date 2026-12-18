# Release runbook

Every Nyx release follows this runbook. It is an operating procedure, not a
wish list: each step has an owner and an observable pass condition, and the
regression matrix in [docs/testing-checklist.md](testing-checklist.md) says
which flows are automated and which are manual.

Nyx targets **testnet only** until `lib/wallet/` has had a professional
security review. A release that changes build, deploy, CSP, dependency, or
signing behaviour still needs the maintainer-only steps below; contributors
can prepare and verify a release, but only a maintainer executes the deploy
and rollback steps.

## Owners and markers

| Marker                | Meaning                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| **[contributor]**     | Any contributor can do it and record the result.                                                                             |
| **[maintainer]**      | Maintainer-only. This includes every build/deploy/CSP change and every production action. Contributors propose, not execute. |
| **[deploy]**          | Run against the deployed testnet URL, not localhost — a local green build proves nothing about what is serving.              |
| **[maintainer-only]** | Requires deploy access (Netlify), repository admin, or ownership of `next.config.mjs`, `netlify.toml`, `.github/**`.         |

Steps that touch `next.config.mjs`, `netlify.toml`, `.github/workflows/**`,
dependencies, or the CSP are **maintainer-only**. A contributor PR must not
change them; if such a change is needed, open an issue for the maintainer.

## 1. Pre-release checks

Run from a clean checkout of the commit to release.

- [ ] **[contributor]** `main` is green in CI: `npm run lint`,
      `npm run typecheck`, `npm test`, `npm run build` all pass.
- [ ] **[maintainer]** CI's advisory `npm audit --audit-level=high` output is
      compared with the reviewed-advisories table in
      [docs/security.md](security.md). New advisories are assessed and
      recorded; they are never silently absorbed.
- [ ] **[maintainer]** Every dependency change since the last release was
      reviewed at its risk tier per [docs/supply-chain.md](supply-chain.md);
      no Tier 2 change ships without its soak (testnet smoke on the deploy
      preview) and a production build.
- [ ] **[contributor]** `CHANGELOG.md` has a dated version heading for this
      release, or every change is under `[Unreleased]` and ready to move.
      Follow the process at the bottom of `CHANGELOG.md`.
- [ ] **[maintainer]** Version bumped in `package.json` for a tagged release
      (see versioning in `CHANGELOG.md`).
- [ ] **[maintainer]** `SECURITY.md` "Supported versions" table lists the
      series this release starts. Security fixes are disclosed only per the
      process in `CHANGELOG.md` and `SECURITY.md` — never before the fixed
      build is live.
- [ ] **[maintainer]** No change in the release touches build, deploy, or CSP
      without a separate maintainer review.

## 2. Local production verification

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm start   # production build, http://localhost:3000
```

- [ ] **[contributor]** Lint, typecheck, unit tests, and build pass with no
      new warnings.
- [ ] **[contributor]** `docs/testing-checklist.md` sections 1–4 at minimum
      against `npm start` (create → fund → send → negative checks), with a
      throwaway wallet. Record the checklist execution in the PR.
- [ ] **[contributor]** No console CSP violations on `/`, `/create`,
      `/status`.
- [ ] **[contributor]** `docs/testing-checklist.md` regression matrix gaps
      that affect this release are listed in the PR. Known gaps are explicit,
      not discovered by users.

## 3. Testnet smoke flows

Run against a testnet build (local production server or the deploy preview),
with a throwaway funded account and a second funded account. Use
`docs/testing-checklist.md` for the exact steps and expected messages.

| Flow            | Pass condition                                                               | Owner             |
| --------------- | ---------------------------------------------------------------------------- | ----------------- |
| Create / import | Wallet creates, shows the secret once, stores only the encrypted blob        | **[contributor]** |
| Unlock / lock   | Lock routes to `/unlock`; wrong password is generic; unlock restores balance | **[contributor]** |
| Send            | Payment confirms with a tx hash; receiver sees it; errors are plain language | **[contributor]** |
| Receive         | Address and QR match the header; funds arrive on testnet                     | **[contributor]** |
| Trustline       | Add, issue, send and remove flows behave; missing-trustline error is clear   | **[contributor]** |
| History         | New payment appears; "Load more" appends without duplicates                  | **[contributor]** |
| Lock            | Lock stops polls/fetches; no account data shows on locked screens            | **[contributor]** |

- [ ] **[contributor]** All seven flows pass and the timings/observations are
      recorded in the release PR or issue.
- [ ] **[contributor]** Testnet reset check: if Stellar reset testnet since
      the last run, re-fund throwaway accounts with Friendbot and re-add test
      trustlines. Do not reuse old smoke accounts; mark the reset in the PR so
      the next run is not surprised by missing accounts.
- [ ] **[contributor]** `/status` shows the correct network and a successful
      "Check Horizon" on the build under test.

## 4. Deploy-preview verification

The PR preview deploy is created by the host on a pull request. Only a
maintainer can trigger, inspect, or publish deploys.

- [ ] **[maintainer-only]** Open the preview URL for the PR. Confirm `/status`
      shows the PR's build commit and `testnet`.
- [ ] **[deploy]** Check the document response headers (DevTools → Network →
      the HTML request): `Content-Security-Policy`,
      `Strict-Transport-Security`, `X-Content-Type-Options`,
      `Referrer-Policy`, `Permissions-Policy`, and
      `Cross-Origin-Opener-Policy` are all present.
- [ ] **[deploy]** Run smoke flows (create, unlock, send, receive, trustline,
      history, lock) against the preview with throwaway accounts. No console
      CSP violations on any visited page.
- [ ] **[deploy]** `/create` and `/unlock` both show the testnet banner.
- [ ] **[maintainer]** Record the preview URL, commit, and pass/fail of each
      flow in the PR. A failure blocks merge; fix and repeat from step 2.

## 5. Production deployment

- [ ] **[maintainer-only]** Merge the approved PR to `main`; the host builds
      from `netlify.toml` (`NEXT_PUBLIC_STELLAR_NETWORK=testnet`).
- [ ] **[maintainer-only]** Confirm the deploy used the merge commit (check
      the build commit in the footer and on `/status`).
- [ ] **[deploy]** Open `/status` on the published URL: correct network,
      correct commit, "Check Horizon" succeeds.
- [ ] **[deploy]** Re-check the response headers listed in section 4 on the
      published document.
- [ ] **[deploy]** Run `docs/testing-checklist.md` sections 1, 2, 3, 8, 9,
      11 against the published URL with a throwaway funded account.
- [ ] **[deploy]** `/create` and `/unlock` show the testnet banner.
- [ ] **[maintainer]** Tag the release:
      `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`.
- [ ] **[maintainer]** Create the GitHub Release from the tag and paste the
      changelog section. Refresh README screenshots if the UI changed and
      update the live-deployment link if the URL changed.

## 6. Rollback decision points

The app is stateless and client-side; rolling back means redeploying the last
known-good commit. A user's encrypted keystore lives in their own browser, so
a rollback never touches wallet state and needs no data migration.

| Symptom                                                              | Decision                                       | Owner                 | Action                                                                                           |
| -------------------------------------------------------------------- | ---------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| App broken, CSP wrong, or a signing/send regression in the new build | **Roll back now**                              | **[maintainer-only]** | Netlify → Deploys → last good deploy → "Publish deploy"; then open an issue and fix forward.     |
| Build commit on `/status` does not match the merge commit            | **Do not announce; redeploy**                  | **[maintainer-only]** | Trigger a fresh deploy of the merge commit or roll back to the previous commit.                  |
| Bad or compromised dependency shipped (credible advisory)            | **Roll back and follow emergency runbook**     | **[maintainer-only]** | Roll back, then follow [docs/supply-chain.md](supply-chain.md) § Emergency runbook.              |
| Horizon testnet is down or slow, app itself is healthy               | **Do not redeploy**                            | **[maintainer]**      | Say so on `/status` and in the issue; check `/status` first to confirm the network is the cause. |
| A single non-critical UI copy issue                                  | **Fix forward; no rollback**                   | **[maintainer]**      | Open a follow-up fix PR; keep the release live.                                                  |
| Security report about the live build                                 | **Assess privately, roll back if exploitable** | **[maintainer-only]** | Follow `SECURITY.md`; disclose only after the fixed build is live.                               |

Rollback smoke after publishing the previous deploy:

- [ ] **[deploy]** `/status` shows the previous commit and testnet.
- [ ] **[deploy]** Response headers are present.
- [ ] **[deploy]** Create/unlock (sections 1–2 of the checklist) pass.
- [ ] **[maintainer]** Post a short note in the issue and release channel
      naming the affected commit and the rollback commit.

## 7. Post-release monitoring

Watch the first 24–48 hours (longer for a high-risk change):

- [ ] **[maintainer]** `/status` still responds and "Check Horizon" succeeds.
- [ ] **[maintainer]** Triage new issues and reports; check for regressions
      against the regression matrix.
- [ ] **[maintainer]** Check Horizon testnet status and `npm audit` /
      Dependabot for new advisories.
- [ ] **[maintainer]** Confirm `CHANGELOG.md` released section is dated and
      moved out of `[Unreleased]` (with a new empty `[Unreleased]` section).
- [ ] **[maintainer]** If the release affected the security posture, update
      `SECURITY.md` and `docs/security.md` consistently.

## Never in a release

- A mainnet build without a professional review of `lib/wallet/` (see
  `docs/security.md`).
- A commit that adds analytics, error reporting, or any third-party script
  without updating the CSP and `docs/security.md`.
- A keystore or crypto change without maintainer review and new tests.
- A CHANGELOG entry that reveals an unpatched security vulnerability, a
  secret, or a private report before the fix is live.

## Checklist execution log

The checklist is executed once per release candidate; results are recorded in
the PR and, for a baseline, here.

### Baseline: current `main` at `069075c` (2026-12-17)

Environment: Windows 11, Node 22.12.0, local production build (`npm run build
&& npm start` on `http://localhost:3000`), testnet config. No Netlify deploy
preview or published URL was reachable from the execution environment; the
preview and production steps below remain **not executed** and must be run by
a maintainer before the next deploy.

| Check                                                                   | Result                | Notes                                                                                                                                                                                                              |
| ----------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm ci`                                                                | Pass                  | 554 packages installed.                                                                                                                                                                                            |
| `npm run lint`                                                          | Pass                  | No errors.                                                                                                                                                                                                         |
| `npm run typecheck`                                                     | Pass                  | No errors.                                                                                                                                                                                                         |
| `npm test`                                                              | Pass                  | 20 files, 511 tests passed (fuzz seed 7240056).                                                                                                                                                                    |
| `npm run build`                                                         | Pass                  | Next.js 16.4.3 production build; 12 routes.                                                                                                                                                                        |
| `npm audit --audit-level=high`                                          | Rejected (known)      | 8 advisories; CI marks this step advisory-only, reviewed in `docs/security.md`.                                                                                                                                    |
| `npm run format:check`                                                  | Failed (pre-existing) | 7 files already unformatted on `main` (`AddressBook.tsx`, `SendForm.tsx`, `history.spec.ts`, `eslint.config.mjs`, `contacts.ts`, `contacts.test.ts`, `tsconfig.json`). Not a CI gate; not changed by this docs PR. |
| Local `/`, `/create`, `/unlock`, `/status` respond 200                  | Pass                  | Verified with `curl` against `npm start`.                                                                                                                                                                          |
| Production security headers on document response                        | Pass (local only)     | CSP, HSTS, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, COOP present on the local production build; deployed headers not verified (no deploy URL).                                           |
| `/status` route responds and testnet banner shows                       | Pass                  | Route returns 200; banner text present; footer shows `local` build commit. Status values render client-side.                                                                                                       |
| Testnet smoke flows (create/unlock/send/receive/trustline/history/lock) | Not executed          | Needs a browser and throwaway funded accounts; no deploy preview available. Run in the next PR/release per section 3.                                                                                              |
| Deploy-preview verification (section 4)                                 | Not executed          | Maintainer action; no preview URL in this environment.                                                                                                                                                             |
| Production verification (section 5)                                     | Not executed          | Maintainer action; no published URL configured in README yet.                                                                                                                                                      |

Gaps found during this baseline execution:

1. No published testnet URL is recorded in README, so production steps cannot
   be verified until the maintainer fills it in.
2. Cross-browser coverage is manual only; Playwright runs Chromium at
   1280×800 (see the matrix in `docs/testing-checklist.md`).
3. `format:check` is not a CI gate and currently fails on `main`; a separate
   formatting PR should fix the 7 files, or the maintainer decides to add it
   to CI.

### Smoke test run: local production build of `fix/history-empty-account` at `c04103f` (2026-12-18)

Build: local production build of branch `fix/history-empty-account`. The UI
run exercised the runtime from fix commit `a682350`; commit `c04103f` adds
only the 404 unit test, so the app code under test is unchanged.

Environment: Windows 11, Node 22.12.0, local production build
(`npm run build && npm start` on `http://127.0.0.1`), testnet config, Chromium.
Throwaway account `GBPWVB…EEIB75` (Friendbot-funded). A second funded
account was not available, so Send, Receive, and Trustline end-to-end flows
were not exercised; negative validation and form rendering were checked.
Deploy-preview and production verification (sections 4–5) were not executed:
no preview or published URL was available, and only a maintainer can create
and inspect deploys.

| Flow                                   | Result           | Notes                                                                                                                                    |
| -------------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Create wallet (backup gate + password) | Pass             | Backup checkbox gates Continue; weak-password hint shows.                                                                                |
| Import existing secret key             | Pass             | Re-imported the saved key with a new password; same address.                                                                             |
| Unlock / lock                          | Pass             | Lock routes to `/unlock`; correct password restores the session.                                                                         |
| Friendbot funding                      | Pass             | Account funded to 10,000 XLM; spendable 9,999 XLM after reserve.                                                                         |
| Balance dashboard                      | Pass             | Reserve breakdown and Indicative value card render; valuation testnet-only.                                                              |
| Activity (no payments)                 | Pass (after fix) | Previously showed "Could not reach the Stellar network" on a 404; now shows "No transactions yet". Fixed in `fix/history-empty-account`. |
| Receive page                           | Not exercised    | Session locked during navigation; needs re-run while unlocked.                                                                           |
| Send (validation)                      | Not exercised    | No second funded account available.                                                                                                      |
| Trustlines                             | Not exercised    | No second account; page renders.                                                                                                         |
| Status page                            | Pass             | Network testnet, build `local`, "Check Horizon" succeeds.                                                                                |
| Console CSP violations                 | Pass             | None observed on `/`, `/create`, `/unlock`, `/status`.                                                                                   |

Gaps found: history 404 handling (fixed), and a second funded account is
needed to complete Send/Receive/Trustline end-to-end verification.
