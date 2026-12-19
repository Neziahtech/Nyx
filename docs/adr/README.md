# Architecture decision records

An architecture decision record (ADR) captures one significant decision: the
context, what was decided, what was rejected, and what it costs. Nyx keeps them
so decisions stay reviewable and findable after the Wave that made them has
ended.

Write an ADR when a change is hard to reverse, crosses module boundaries, or
touches security posture. In practice that means most `complexity: high`
issues (see [docs/wave.md](../wave.md)) and anything that comes near a
maintainer-only area. A bug fix, a copy change, or a new test does not need
one.

Start from the [template](template.md).

## Index

Every ADR is listed here, including proposed, rejected, and superseded ones.

| ADR                                                                                               | Title                                                         | Status           | Date       | Issue |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------- | ---------- | ----- |
| [0001](0001-self-custody-keys.md)                                                                 | Self-custody keys instead of a browser extension              | accepted (0.2.0) | 2026-10-23 | —     |
| [StreamPay](../architecture.md#adr--streampay-companion-is-read-only-claiming-is-maintainer-work) | StreamPay companion is read-only; claiming is maintainer work | accepted         | 2026-12-16 | #40   |

The StreamPay record predates this process and lives inline in
[docs/architecture.md](../architecture.md). It has no number; if it is ever
moved into its own file it takes the next free number and this row is updated.
New ADRs are always separate files.

**Next free number: 0002.**

## Conventions

### Numbering and file names

- Files are named `NNNN-kebab-case-title.md`: a four-digit, zero-padded,
  sequential number, then a short title in lowercase words joined by hyphens.
  Example: `0002-content-security-policy.md`.
- Numbers are never reused, even when an ADR is rejected or withdrawn.
- Claim a number by opening the PR that adds the file and its index row. If two
  open PRs pick the same number, the one merged second renumbers before merge.
- The heading inside the file repeats the number: `# ADR 0002 — Title`.

### Lifecycle

| Status       | Meaning                                                        | Who sets it                     |
| ------------ | -------------------------------------------------------------- | ------------------------------- |
| `proposed`   | Open for review. Nothing should depend on it yet.              | The author                      |
| `accepted`   | The project follows this decision.                             | A maintainer, at merge or later |
| `rejected`   | Considered and declined. Kept so it is not proposed again.     | A maintainer                    |
| `superseded` | Replaced by a later ADR. The `Superseded by` field says which. | A maintainer                    |
| `deprecated` | No longer applies and nothing replaces it.                     | A maintainer                    |

- A proposed ADR can be merged with status `proposed` so it is visible and
  linkable while the discussion continues. Only a maintainer moves it to
  `accepted`.
- **Rejected ADRs are recorded, not deleted.** Set the status to `rejected`, add
  one line under Decision saying why, and keep the index row.
- **Superseding:** write a new ADR with a `Supersedes` field naming and linking the old ADR. In the
  same PR, change the old ADR's status to `superseded`, fill its
  `Superseded by` field, and update both index rows. Never edit the old
  decision text itself; history is the point.
- A decision superseded before mainnet follows the same rule. Testnet-era
  decisions are still worth keeping.
- Small corrections (typos, broken links, clarifications that do not change the
  decision) are fine to make in place.

### Who can propose, who approves

- Anyone can propose an ADR: maintainers, Wave contributors, or outside
  contributors. Open it as a PR adding the file with status `proposed` and the
  index row.
- Accepting an ADR needs a maintainer's approval, as listed in
  [MAINTAINERS.md](../../MAINTAINERS.md).
- An ADR that touches `lib/wallet/**`, transaction building, dependencies, the
  build/deploy configuration, the CSP, or what the app sends to the network
  needs a maintainer as a decider, not only as a reviewer.

### ADRs and issues

- An ADR records **why and what**; its implementing issue tracks **the work**.
  Link both ways: the ADR's `Issue` field names the issue, and the issue links
  the ADR.
- The ADR PR and the implementation PR can be the same PR for a small change,
  or separate PRs when the decision needs review before code is written. For a
  High Wave issue that expects an ADR, open the ADR first.
- An ADR does not widen an issue's scope. If the ADR implies more work than the
  issue lists, open follow-up issues rather than growing the PR.
- Writing an ADR for an issue does not assign that issue to you. Assignment
  still happens in the Drips Wave app.

### Maintainer-only areas

The areas listed under "Out of scope for Wave issues" in
[docs/wave.md](../wave.md) stay maintainer-only whatever an ADR says. **An
ADR, accepted or not, never authorises a contributor to touch the keystore,
the session, or signing code without maintainer review.** At most it describes
how a maintainer would build that part, as the StreamPay record does. Every
ADR fills in the "Maintainer-only boundaries" section of the template, even if
only to say it touches none of them.

## Worked example

A miniature ADR, to show the format filled in. This one is fictional and is
not part of the index.

```markdown
# ADR 0099 — Show fiat estimates as a label, never as an input

- **Status:** rejected
- **Date:** 2026-12-18
- **Deciders:** @maintainer (approves) · @contributor (proposes)
- **Issue:** #999
- **Supersedes:** —
- **Superseded by:** —

## Context

Users asked to type amounts in USD on the send form. Nyx has no price feed;
adding one means a new network dependency.

## Decision

Rejected. Amounts stay in the asset's own units. A maintainer may revisit once
a price source has been reviewed for privacy.

## Alternatives considered

- **USD input with a live price feed:** rejected; new third-party request on
  every send and a rounding risk between quote and submit.
- **Read-only USD label beside the amount:** deferred to a separate proposal.

## Consequences

**Good:** no new network dependency. **Bad:** users convert by hand.
**Deferred:** a read-only label, after a price-source review.

## Security and privacy impact

- Key material or signing: not touched.
- Leaves the device: would have added a price-feed request per send.
- Stored locally: nothing new.
- New third-party trust: a price provider (the main reason for rejection).
- Mainnet: none; testnet assets have no price.

## Maintainer-only boundaries

Would have touched `lib/stellar/payments.ts` (amount conversion before
building) and the CSP (new origin). Both are maintainer-only, so any future
version needs a maintainer as decider.
```
