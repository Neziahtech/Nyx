# Contributing through a Wave

Nyx takes part in the Drips **Stellar Wave** program: recurring one-week
sprints where contributors pick up scoped issues and earn points (Trivial 100 ·
Medium 150 · High 200). The pool is funded by the program, not by this repo.

This page is the short version for Wave contributors. Setup and code
conventions live in [CONTRIBUTING.md](../CONTRIBUTING.md); the full backlog is
in [docs/backlog.md](backlog.md).

## The loop

1. **Pick an issue** labelled `Stellar Wave` in the GitHub issue list. Each one
   states the files it touches, its acceptance criteria, and what is explicitly
   out of scope.
2. **Apply** in the Drips Wave app (not only in the issue thread). Maintainers
   assign one contributor per issue to avoid duplicate work.
3. **Comment on the issue** to claim it, with your approach in two sentences.
   If you disagree with the acceptance criteria, say so before writing code.
4. **Open a PR** that closes the issue (`Closes #123`) and signs its commits
   (`git commit -s`).
5. **Merge → resolved.** Once the PR is merged, the maintainer marks the issue
   resolved in Drips; that is the moment points are awarded.

## What gets reviewed fast

- Small, focused PRs: one issue, one logical change.
- Tests for new `lib/` logic. Every function in `lib/stellar/` and
  `lib/wallet/` is expected to be unit-testable and tested.
- Screenshots (or a short recording) for UI changes, plus the preview URL of
  your PR's Netlify deploy if there is one.
- Conventional Commit messages (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).

## Out of scope for Wave issues

These are maintainer-only, no matter the point value:

- `lib/wallet/keystore.ts`, `lib/wallet/session.ts`, and anything that touches
  secret key material, password derivation, or signing.
- Transaction-building logic in `lib/stellar/payments.ts` and
  `lib/stellar/trustlines.ts` (tests for it are welcome).
- Dependency additions, build/deploy configuration, and the CSP.
- Anything that changes what the app sends to the network.

Wave is an incentive system. Secret-key code should not be shaped by it.

## Good places to start

- `good first issue` + `complexity: trivial` — copy, empty states, explorer
  links, the memo byte counter.
- Tests for modules that currently have none (`account.ts`, `trustlines.ts`,
  `wallet.ts`, `storage.ts`).
- Docs: the manual checklist, the roadmap, or a new ADR under `docs/adr/`
  (start from the [template](adr/template.md); the process is in
  [docs/adr/README.md](adr/README.md)).
- Translation: the terminology glossary and locale guide in
  [docs/i18n.md](i18n.md). Security strings need native-speaker review, so
  read that guide before proposing a locale.

## Complexity we assign, and why

| Level         | What it means here                                         | Examples                                               |
| ------------- | ---------------------------------------------------------- | ------------------------------------------------------ |
| Trivial (100) | Bounded copy/UI/URL/test edit, obvious acceptance criteria | Empty state, explorer deep-links, memo byte counter    |
| Medium (150)  | Touches 2–3 modules or adds a small interface + tests      | Transaction detail view, history filters, address book |
| High (200)    | Architecture-level or cross-cutting, ADR expected          | Accessibility pass, Soroban asset spike, E2E harness   |

Points are a trust signal: they are not inflated, and a High issue is expected
to take days, not hours.

## Review expectations

- New applications get a decision within ~24 hours during a Wave.
- A PR gets a first review within ~48 hours.
- If a contributor disappears mid-issue, the maintainer reassigns it and the
  original patch is not paid for. Tell us early if you are blocked.
