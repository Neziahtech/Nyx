# Dependency & supply-chain audit playbook

For a self-custody wallet, a compromised npm dependency is equivalent to a
compromised signer: any script in the page can read what the user types,
including the unlock password and, while unlocked, sign transactions. This
playbook is the process around dependency changes — how updates are
reviewed, which diffs get extra scrutiny, and what happens when a package
is compromised. It does not authorise anyone to bump anything: dependency
changes are maintainer-only (see [wave.md](wave.md)), and this document
proposes CI checks rather than implementing them.

Current baseline (see [security.md](security.md)): exact-pinned
dependencies, committed lockfile, `npm audit` in CI, Dependabot weekly PRs,
strict CSP, no third-party scripts, no analytics or error reporting.

## Threat sketch

| Threat                      | How it reaches Nyx                                                                                          | What it gets                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Typosquatting               | A maintainer (or a contributor PR) installs `stellar-sdk` lookalike or a misspelled transitive helper       | Arbitrary code at install time (scripts) or in the shipped bundle                        |
| Compromised maintainer acct | A legitimate package publishes a malicious patch/minor under the real name, with a valid registry signature | Same as above, but every routine check (name, version bump shape) looks normal           |
| Malicious install script    | A transitive dep gains `preinstall`/`postinstall` in a patch release                                        | Code execution on maintainer/CI machines at `npm ci` time — before any review of the app |
| Transitive bloat            | A small direct dep pulls a large tree; one leaf is later compromised or abandoned                           | Larger attack surface and bundle; more advisories to triage, alert fatigue               |
| Build-tool compromise       | Next.js/ESLint/TypeScript toolchain or a GitHub Action is compromised                                       | Malicious code injected at build time that never appears in the source diff              |
| Registry/account takeover   | npm account or GitHub org credentials leak                                                                  | Malicious releases or a tampered deploy that looks official                              |

The wallet-specific stakes: there is no server-side custody to rotate and
no session to revoke server-side. If a bad build shipped, every user who
unlocked in it must assume their key is exposed (see the emergency runbook).

## Risk tiers and approval bars

Review effort scales with risk. "It is only a patch" is not a tier.

### Tier 0 — routine (maintainer merges after checklist §A)

- Patch/minor bump of a dev-only dependency that never ships in the bundle
  (linters, test tooling), no new transitive deps, no install scripts.
- Dependabot PRs that change only the lockfile entry for the named package
  **and** meet all of the above: a dev-only patch/minor bump, no new
  transitive deps, and no install scripts. A lockfile-only Dependabot PR
  for a runtime dependency, a major bump, a new transitive dep, or a
  package with an install script is never Tier 0 — it takes the tier its
  contents earn (Tier 1 or Tier 2).

### Tier 1 — standard (maintainer review, checklist §A + §B)

- Minor bump of a runtime dependency that does not touch crypto, network,
  or DOM (e.g. `qrcode.react`).
- Patch bump of anything runtime, including `@stellar/stellar-sdk` patches.
- Any bump that adds transitive dependencies, even dev-only.

### Tier 2 — high risk (maintainer review, checklist §A + §B + §C, soak time)

- **Any** major bump; any `@stellar/stellar-sdk` minor/major (it parses
  XDR, builds operations, and talks to Horizon — `lib/stellar/client.ts`
  and everything downstream trusts it).
- New direct dependency, for any reason. Default answer is no; the PR must
  argue why the code cannot live in `lib/` instead.
- Packages touching crypto, network, or DOM; anything with an install
  script; anything that runs at build time and emits code (bundler plugins,
  PostCSS/Tailwind plugins).
- Maintainer/ownership change of an existing dependency, repository move,
  or a release published after a long dormancy.
- Lockfile changes that do not match the PR description (extra packages,
  version moves nobody asked for, registry URL changes).

Tier 2 changes soak: merge to `main` only after the full test suite, a
production build, and the manual checklist sections 1–4 pass against the
preview deploy; do not merge on a Friday-equivalent (when nobody can watch
the deploy) unless it is a security fix.

## Review checklists

### §A — every dependency PR

- [ ] The diff touches only `package.json`/`package-lock.json` (plus docs);
      any source change riding along is split into its own PR.
- [ ] Versions are exact-pinned (no `^`/`~` ranges introduced).
- [ ] **Before installing anything**, inspect the lockfile diff and any
      install scripts (§B): which entries moved, resolved hosts,
      `hasInstallScript` changes, new transitive deps. A normal `npm ci`
      runs install scripts, so it must never be the first thing that
      touches an unreviewed lockfile.
- [ ] First install: for a Tier 2 change, or any change that introduces a
      new install script, the first install is
      `npm ci --ignore-scripts` in a clean checkout. Read any new install
      script in full from that checkout, and only run a normal `npm ci`
      (scripts enabled) once the script — and the tier review — is
      cleared. For lower tiers with no new install scripts, a normal
      `npm ci` from a clean checkout may follow the §B inspection.
- [ ] `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`
      all pass.
- [ ] `npm audit` output compared against the reviewed-advisories table in
      [security.md](security.md): new advisories are assessed and recorded,
      not silently absorbed.
- [ ] Changelog/release notes for the bumped package(s) read, not skimmed —
      especially for behaviour changes in defaults.

### §B — lockfile-diff reading

Read `package-lock.json` as a diff, not as noise — and do it **before**
any normal `npm ci`, which would run install scripts from entries nobody
has reviewed yet. For a Tier 2 change or any new install script, the
first install is `npm ci --ignore-scripts` in a clean checkout (see §A);
scripts are only enabled after inspection clears them. For each changed
entry ask: did I expect this package to move, and do I recognise where it
resolved from?

Red flags, with illustrative (invented) examples:

```diff
-    "node_modules/left-pad": {
-      "version": "1.3.0",
-      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",
+    "node_modules/left-pad": {
+      "version": "1.3.1",
+      "resolved": "https://registry.example-cdn.invalid/left-pad-1.3.1.tgz",
```

Registry host changed → stop. Nyx resolves everything from
`registry.npmjs.org`; any other host needs an explicit, documented reason.

```diff
     "node_modules/some-util": {
-      "version": "2.0.4",
+      "version": "2.0.5",
+      "hasInstallScript": true,
```

A patch that gains an install script is Tier 2 regardless of the package.
Find the script (`npm view some-util@2.0.5 scripts`) and read what it does
before it ever runs on a maintainer machine. The first install of such a
change is `npm ci --ignore-scripts` in a clean checkout — never a normal
`npm ci`, which would execute the unreviewed script.

```diff
+    "node_modules/@types/node/node_modules/undici-types": { ... }
```

New nested copies mean the tree grew. Check `npm ls <pkg>` for why, and
whether the new subtree is dev-only or ships. Unexplained growth in the
runtime tree is a finding, not a detail.

Also check: `integrity` hashes changed only where versions changed;
`engines` requirements still match the pinned Node; no package switched
from a tarball to a git/file dependency.

### §C — high-risk extras

- [ ] Upstream release provenance checked where available (npm provenance
      attestations / signed tags); a release with no provenance from a
      package that usually publishes with it is a red flag.
- [ ] Package ownership/maintainers unchanged (`npm view <pkg> maintainers`
      vs. last review); new maintainer + immediate release = soak longer.
- [ ] For `@stellar/stellar-sdk`: re-run the full suite (it pins XDR
      shapes, StrKey validation, and error surfaces), re-check the
      `describeSubmitError` result-code mapping against the SDK changelog,
      and run manual checklist sections 3–5 (send, negative checks,
      trustlines) on testnet before merging. Major SDK bumps also require
      reading the migration guide end to end and noting API removals in the
      PR description.
- [ ] Bundle-size delta noted (`next build` output); unexplained growth is
      investigated, not waved through.
- [ ] CSP still holds on the preview deploy (no new origins needed); a
      dependency that wants a new `connect-src`/`script-src` origin is a
      design decision, not a bump.

## Cadence and ownership

- **Weekly**: Dependabot PRs triaged by the maintainer; Tier 0 merged,
  Tier 1/2 scheduled, none left to rot silently (stale security PRs are
  how alert fatigue starts).
- **Monthly**: `npm audit` reviewed against the advisories table in
  [security.md](security.md); `npm outdated` skimmed for dormant or
  deprecated packages in the runtime tree; transitive tree size
  (`npm ls --all | wc -l`) noted so bloat is visible over time.
- **Per release**: the release checklist ([release.md](release.md))
  includes the audit/advisory check before deploy.
- **Ownership**: only the maintainer approves dependency changes.
  Contributors propose (issue or PR with the checklist filled in);
  Wave issues never include dependency changes.

## Emergency runbook: compromised package or bad build

Trigger: credible disclosure that a package/version in the lockfile (or a
build already deployed) is malicious — upstream advisory, npm security
notice, or anomalous behaviour reports.

1. **Halt releases.** No deploys, no merges to `main` except the fix.
   If a bad build is live, roll back to the last known-good deploy
   ([release.md](release.md) rollback) or take the site down — a wallet
   that is offline is safer than a wallet that might steal keys.
2. **Scope it.** Which versions, which window, did the bad code ship in a
   deployed bundle or only exist in dev installs? Check the deploy commit
   on `/status` against the lockfile history. Install-script-only
   compromise of a dev dependency affects maintainer/CI machines, not
   users — but treat maintainer credentials as exposed until proven
   otherwise.
3. **Warn users plainly.** README banner + release note + any community
   channel, in this order of honesty: what happened, which builds/dates
   are affected, and the action below. Do not wait for perfect
   information; a partial warning today beats a complete one next week.
4. **Advise key migration.** There is nothing custodial to rotate: Nyx has
   no server and never held user keys. Anyone who unlocked a wallet in an
   affected build should, from a clean device/browser profile, create a
   fresh wallet and move all assets to it, treating the old secret key as
   burned (same advice as device compromise in [security.md](security.md)).
   A password change is **not** sufficient.
5. **Fix forward.** Pin to a known-good version or remove the dependency;
   if no fixed version exists, vendor the minimal needed code, replace the
   package, or keep the site down — in that order of preference for a
   wallet. Never ship a "probably fine" version to restore service.
6. **Maintainer unavailable**: if the maintainer cannot be reached during
   an active compromise, the standing instruction for anyone with deploy
   access is step 1 (halt/rollback) plus a holding warning (step 3) —
   those two never need approval. Key-migration advice (step 4) also does
   not wait.
7. **Afterwards**: record the incident, timeline, and gaps in
   [security.md](security.md); re-check every other package from the same
   publisher; rotate maintainer npm/GitHub credentials if there is any
   chance they were exposed.

No step in this runbook requires a custodial service, an analytics
pipeline, or sending user data to a third party. Warnings are static
notices; migration is user-driven from their own backup.

## Proposed CI checks (not implemented here)

For maintainer decision; this playbook deliberately does not change CI:

- **Audit gate**: `npm audit --audit-level=high` as a blocking step once
  the reviewed-advisory backlog clears (today it is advisory-only, per
  [security.md](security.md)).
- **Install-script tripwire**: CI fails if the lockfile gains
  `hasInstallScript: true` entries not on an allowlist.
- **Provenance verification**: `npm audit signatures` in CI to verify
  registry signatures/provenance attestations where packages provide them.
- **Bundle-size budget**: fail or warn when the production bundle grows
  beyond a set percentage in one PR — a tripwire for transitive bloat and
  injected code alike.
- **Lockfile lint**: fail on non-`registry.npmjs.org` resolved URLs or
  git/file dependencies.

## Worked example: hypothetical `@stellar/stellar-sdk` minor bump

Illustrative only — versions invented. Dependabot opens
"chore(deps): bump @stellar/stellar-sdk from 17.4.0 to 17.5.0".

1. **Tier**: 2 (stellar-sdk minor; crypto/network surface). Soak rules apply.
2. **§B first, before installing**: lockfile diff shows the SDK entry plus
   one transitive (`@stellar/stellar-base`) moving in step; no new
   packages, no install scripts, registry host unchanged, integrity
   hashes moved only there.
3. **§A**: diff is `package.json` + lockfile only; exact pin preserved.
   Tier 2, so the first install is `npm ci --ignore-scripts` in a clean
   checkout; with the lockfile cleared and no new install scripts, a
   normal `npm ci` follows, then lint/typecheck/test/build green;
   `npm audit` unchanged vs. the advisories table; SDK changelog read —
   say it adds a Horizon field and deprecates a builder option Nyx does
   not use.
4. **§C**: provenance attestation present as usual; maintainers unchanged;
   full suite passes (XDR/StrKey/error-mapping pins hold); manual
   checklist §3–5 on the preview deploy: send XLM, negative checks,
   add/remove trustline all behave; bundle delta +2 kB, explained by the
   new Horizon field handling; CSP unchanged.
5. **Decision**: merge, note the bump in `CHANGELOG.md`, watch the first
   production deploy's `/status` commit. If any §C item had failed — say
   the trustline flow broke — the bump waits for an upstream fix or a
   code adaptation PR reviewed separately; it does not merge on hope.

## Tabletop exercise (recorded)

Walked against a simulated scenario: "a transitive dependency of the SDK
publishes a compromised patch with a `postinstall` script; Dependabot
opens the bump PR; a user reports the preview deploy behaving oddly."

- The tier system caught it: install script in a patch = Tier 2, §B
  lockfile reading spots `hasInstallScript`, and the bump never merges.
- Gap found: nothing automated stops a maintainer merging it on a busy
  day — hence the proposed install-script tripwire above.
- Gap found: user warning channels are only README/release notes; there is
  no in-app banner mechanism, so a bad production build could not warn
  users inside the wallet itself. Recorded as an open question below.
- The runbook's halt/rollback/warn/migrate sequence needed no custodial
  service and no user data, as required.

## Open questions for the maintainer

- Adopt the proposed CI checks? Which first (install-script tripwire is
  the cheapest high-value one)?
- In-app emergency banner: build a static, build-time notice slot, or rely
  on README/release channels?
- `npm audit` gate: when does the advisory-only step become blocking?
- Provenance: require it for Tier 2 packages that offer it, or treat
  absence as one signal among many?
- Soak time for Tier 2: is "preview deploy + manual checklist" enough, or
  a fixed minimum (e.g. 48h) before production?
