# Contributing to Nyx

Thanks for your interest! Nyx is built in the open and the
[contributor backlog](docs/backlog.md) exists specifically so outside
contributors can start quickly.

## Local setup

1. Node.js 18.17+ and npm 9+.
2. `npm ci` (dependencies are pinned to exact versions).
3. `npm run dev` — the app runs against public testnet Horizon; no API keys
   needed.
4. On first visit Nyx takes you to **/create** to generate a wallet (no
   browser extension needed). Fund the account with
   [Friendbot](https://friendbot.stellar.org), or pick **Import an existing
   secret key** to reuse a testnet account you already hold.

## Before opening a PR

```bash
npm run lint
npm run typecheck
npm test
npm run build
```

All four must pass; CI runs the same set (plus `npm audit`). Pre-commit
hooks auto-format staged files with Prettier and run ESLint fixes.

Before you open the PR:

- Add your change to the `[Unreleased]` section of
  [CHANGELOG.md](CHANGELOG.md#changelog-process) (user-facing entry; do not
  disclose unpatched security details).
- Check which flows your change affects in the
  [regression matrix](docs/testing-checklist.md#regression-matrix) and run
  the matching manual steps from
  [docs/testing-checklist.md](docs/testing-checklist.md).
- Read the [release runbook](docs/release.md) if your change could affect a
  release; build, deploy, and CSP changes are maintainer-only.

## Conventions

- **Branches:** `main` is always working. Feature branches:
  `feat/<short-name>`, fixes: `fix/<short-name>`, docs: `docs/<short-name>`.
- **Commits:** [Conventional Commits](https://www.conventionalcommits.org/)
  (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`). Small,
  focused commits; one logical change each. **Sign off your commits**
  (`git commit -s`) to certify the [DCO](https://developercertificate.org/) —
  PRs without a `Signed-off-by` line cannot be merged.
- **Scope:** one issue per PR where possible. If a PR touches several,
  explain why in the description.
- **Stellar logic** lives in `lib/stellar/` and stays UI-free and unit
  tested. Components only consume it.
- **Design tokens:** styling uses the blush tokens in
  `tailwind.config.ts` and shared `components/ui/` primitives — no
  hardcoded hex values or one-off colors.
- **Types:** strict TypeScript. No `any` without a comment explaining why.
- **No new dependencies** without discussing it in the issue first.

## Picking up an issue

Look for [`good first issue`](https://github.com/Neziahtech/Nyx/labels/good%20first%20issue)
labels, or work items from [docs/backlog.md](docs/backlog.md). Comment on the
issue to claim it. Each backlog item lists the files it touches and
acceptance criteria so you can scope your work before starting.

If you are contributing through a Drips **Stellar Wave**, read
[docs/wave.md](docs/wave.md) for the apply → PR → resolve loop and the review
windows.

## Architecture decisions

Significant or hard-to-reverse changes, including most `complexity: high`
issues, come with an architecture decision record (ADR). Every past decision
is listed in [docs/adr/README.md](docs/adr/README.md), along with who can
propose one and how it gets accepted. Start a new one from
[docs/adr/template.md](docs/adr/template.md). An ADR never authorises changes
to key, session, or signing code without maintainer review.

## Security-sensitive files

`lib/wallet/keystore.ts`, `lib/wallet/session.ts`, and the transaction builders
in `lib/stellar/` need maintainer review and are not scoped as Wave issues.
Tests for them are very welcome. `main` is protected: CI must pass and a
maintainer must approve before merge.

## Release and changelog discipline

Every release follows [docs/release.md](docs/release.md): pre-release checks,
testnet smoke flows, deploy-preview and production verification, rollback
decision points, and post-release monitoring. Steps marked maintainer-only
(deploy, build config, CSP, tags) are not done by contributors.

The [regression matrix](docs/testing-checklist.md#regression-matrix) maps
core flows across browsers/viewports and wallet states with automated/manual
coverage and known gaps. Update it when you add coverage or find a gap.

CHANGELOG entries follow the process at the bottom of
[CHANGELOG.md](CHANGELOG.md#changelog-process): Unreleased discipline,
user-facing wording, security disclosure aligned with [SECURITY.md](SECURITY.md),
and pre-mainnet `0.x` versioning.

## Pull requests

Use the template. Include: what changed, how you verified it (tests / manual
testnet steps), and screenshots for UI changes. Respond to review feedback
within a few days if you can; someone will pick the PR up if you get
stuck or disappear.

## Code of conduct

Be kind and constructive. See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
