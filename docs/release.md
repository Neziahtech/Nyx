# Release & deployment checklist

Every release of Nyx follows the same steps. Steps marked **[deploy]** are run
against the deployed testnet URL, not localhost — a local green build proves
nothing about what is actually serving.

## 1. Prepare

- [ ] `main` is green: lint, typecheck, tests, build all pass in CI.
- [ ] CI is not failing on an advisory-only `npm audit` step without a note in
      `docs/security.md`.
- [ ] Any dependency change since the last release was reviewed at its
      risk tier per `docs/supply-chain.md`; no Tier 2 change ships
      unsoaked.
- [ ] `CHANGELOG.md` has an entry for this version under a dated heading; move
      anything relevant out of `[Unreleased]`.
- [ ] Version bumped in `package.json` if this is a tagged release.
- [ ] `SECURITY.md` "Supported versions" table lists the series this release
      starts.

## 2. Verify locally

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm start   # production build, http://localhost:3000
```

- [ ] `docs/testing-checklist.md` sections 1–4 at minimum against `npm start`
      (create → fund → send → negative checks).
- [ ] No console CSP violations on `/`, `/create`, `/status`.

## 3. Deploy

- [ ] Merge to `main`; the host builds from `netlify.toml`
      (`NEXT_PUBLIC_STELLAR_NETWORK=testnet`).
- [ ] Confirm the deploy used the merge commit (check the build commit in the
      footer or on `/status`).
- [ ] **[deploy]** Open `/status` on the published URL: correct network,
      correct commit, "Check Horizon" succeeds.
- [ ] **[deploy]** Check response headers on the document (DevTools → Network →
      the HTML request): `Content-Security-Policy`, `Strict-Transport-Security`,
      `X-Content-Type-Options`, `Referrer-Policy` are all present.
- [ ] **[deploy]** Run `docs/testing-checklist.md` sections 1, 2, 3, 8, 9, 11
      against the published URL, with a throwaway funded account.
- [ ] **[deploy]** `/create` and `/unlock` both show the testnet banner.

## 4. Tag and announce

- [ ] Tag the release: `git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`
      (or `git push --tags`).
- [ ] Create the GitHub Release from the tag; paste the changelog section.
- [ ] If the version changed the UI, refresh the screenshots referenced in the
      README.
- [ ] Update the README's live-deployment link if the URL changed.

## Rollback

The app is stateless and client-side; rolling back means redeploying the
previous commit (Netlify → Deploys → the last good deploy → "Publish deploy").
No data migration is involved, and a user's encrypted keystore lives in their
own browser, so a rollback never touches wallet state.

If the problem is Horizon testnet itself (not the app), say so on `/status` and
in the issue rather than redeploying — check `/status` first.

## Never in a release

- A mainnet build without a professional review of `lib/wallet/` (see
  `docs/security.md`).
- A commit that adds analytics, error reporting, or any third-party script
  without updating the CSP and `docs/security.md`.
- A keystore or crypto change without maintainer review and new tests.
