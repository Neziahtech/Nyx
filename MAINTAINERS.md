# Maintainers

Nyx is maintained in the open. This file says who reviews what and how fast,
so contributors — especially Wave contributors working to a one-week sprint —
know whether a PR will land.

## Areas and ownership

| Area                       | Files                                                  | Reviewer requirement                                          |
| -------------------------- | ------------------------------------------------------ | ------------------------------------------------------------- |
| Key material & crypto      | `lib/wallet/**`                                        | Maintainer only. No outside PRs merged without a second read. |
| Transaction building       | `lib/stellar/payments.ts`, `lib/stellar/trustlines.ts` | Maintainer review; tests required.                            |
| Read path & network policy | `lib/stellar/{client,retry,account,config}.ts`         | Maintainer review.                                            |
| UI                         | `app/**`, `components/**`                              | Any maintainer; screenshots required.                         |
| Docs & backlog             | `*.md`, `docs/**`                                      | Any maintainer.                                               |
| Build, CI, deploy, CSP     | `next.config.mjs`, `netlify.toml`, `.github/**`        | Maintainer only.                                              |

## Response windows

| Event                  | Target                                           |
| ---------------------- | ------------------------------------------------ |
| Wave issue application | decision within 24 hours                         |
| PR opened              | first review within 48 hours                     |
| Security report        | acknowledged within 72 hours (see `SECURITY.md`) |
| Dependabot PR          | triaged weekly                                   |

If a window is going to slip, say so on the issue — silence is what makes
contributors stop contributing.

## Release cadence

Tagged releases follow [docs/release.md](docs/release.md). Testnet is the only
supported network until `lib/wallet/` has had a professional security review;
that gate is in `README.md`, `SECURITY.md`, and `docs/security.md` and should
not be relaxed for a launch.

## Wave cadence

1. **Before the wave (1–2 hours):** choose 12–20 independent issues that can
   each finish in 1–3 days, tag them `Stellar Wave` and a complexity label,
   and confirm scopes with `docs/wave.md` in mind.
2. **During (daily):** triage applications, assign one contributor per issue,
   review fast, keep the backlog from going stale.
3. **End (merge window):** prioritise reviewing and merging so contributors
   earn points, then mark issues resolved in Drips.
4. **After (7 days):** award compliments for exceptional work.

Never scope a Wave issue into `lib/wallet/**` or the deploy configuration.

## Adding a maintainer

Consistent, high-quality contributions over at least two waves, agreement with
the security posture in `docs/security.md`, and a review of `lib/wallet/**`
before being given merge rights there.
