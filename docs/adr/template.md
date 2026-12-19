# ADR NNNN — Short decision title, as a statement

<!--
How to use this template:

1. Copy this file to `docs/adr/NNNN-kebab-case-title.md`, where NNNN is the next
   free number in `docs/adr/README.md` (zero-padded to four digits).
2. Fill in every section. Delete these HTML comments when you are done.
3. Add a row for it to the index in `docs/adr/README.md` in the same PR.
4. Sized for a one-week Wave issue: aim for one to two screens of text. If you
   need more, the decision is probably two decisions.

Section names and the metadata list are fixed so ADRs stay greppable. Write
"None" rather than deleting a section.
-->

- **Status:** proposed
- **Date:** YYYY-MM-DD
- **Deciders:** @maintainer-handle (approves) · @author-handle (proposes)
- **Issue:** #123
- **Supersedes:** —
- **Superseded by:** —

<!--
Status is exactly one of: proposed · accepted · rejected · superseded ·
deprecated. Only a maintainer sets "accepted". See "Lifecycle" in
docs/adr/README.md.

Date is when the status last changed. Supersedes / Superseded by take ADR
numbers, each linked to its file (for example ADR 0003 linked to
0003-backup-format.md), or "—".
-->

## Context

<!--
What forces are at play: the problem, the constraints, what exists today, and
why a decision is needed now. Link the issue and the code involved. Facts only;
the decision comes next.
-->

## Decision

<!--
What we will do, in the active voice ("Nyx stores…", "We will…"). Name the
modules and files it touches. Be concrete enough that a reviewer can tell
whether a later PR follows it or breaks it.
-->

## Alternatives considered

<!--
At least one real alternative, and why it lost. "Do nothing" counts if it was
a genuine option.

- **Alternative A:** one-line description. Rejected because…
- **Alternative B:** one-line description. Rejected because…
-->

## Consequences

<!--
**Good:** what gets easier.
**Bad:** what gets harder, what new risk or maintenance it creates.
**Deferred:** what this ADR deliberately leaves for later.
-->

## Security and privacy impact

<!--
Required. Answer each line; "None" is a valid answer but must be written.

- Key material, password derivation, or signing: touched? how?
- What leaves the device (network requests, new endpoints, telemetry):
- What is stored locally, and in what form:
- New trust in third parties (services, contracts, dependencies):
- Mainnet implications (Nyx is testnet-only until lib/wallet/ is audited):
-->

## Maintainer-only boundaries

<!--
Required. List every maintainer-only area this decision touches, from
docs/wave.md "Out of scope for Wave issues" and MAINTAINERS.md:

- `lib/wallet/**` (keystore.ts, session.ts, secret keys, password derivation,
  signing)
- Transaction building: `lib/stellar/payments.ts`, `lib/stellar/trustlines.ts`
- Dependency additions, build/deploy configuration (`next.config.mjs`,
  `netlify.toml`, `.github/**`), and the CSP
- Anything that changes what the app sends to the network

For each one touched, say who implements it (a maintainer) and what the
contributor part is, if any. If none are touched, write: "None. This decision
stays outside every maintainer-only area."

An accepted ADR never authorises a contributor to change these areas without
maintainer review.
-->
