# ADR 0005 — SEP-12 KYC privacy and data minimisation

- **Status:** proposed — deferred for maintainer decision (see Open questions)
- **Date:** 2026-12-19
- **Numbering:** 0005 as requested by issue #125. Only ADR 0001 exists in this
  repository today; renumber if another in-flight ADR claims 0005 first.
- **Related:** [ADR 0001 — Self-custody keys](0001-self-custody-keys.md),
  [docs/security.md](../security.md), [lib/anchors/README.md](../../lib/anchors/README.md),
  [docs/roadmap.md](../roadmap.md) phase 3, SEP-12 (KYC API).

## Context

`lib/anchors/README.md` anticipates SEP-12 KYC exchange "where an anchor
requires it". No client code for SEP-12 exists yet. Nyx's promise is a
no-backend, self-custody wallet: keys stay in the browser, Nyx operates no
server, and there is no support desk that can recover or delete data. KYC
data is the most sensitive data an anchor flow can touch, and it is held by
the anchor, not by Nyx.

This ADR is a design gate. It decides what Nyx must never collect, store, or
log before any SEP-12 client code is written. Implementation follows
maintainer approval and is out of scope here. This document gives no legal
advice and asserts no jurisdiction-specific legal claim; it names no anchor
partner.

SEP-12 is the anchor's KYC API: the client sends customer fields to the
anchor's `/customer` endpoint (typically authenticated with a SEP-10 JWT) and
receives a customer id and status. SEP-24 (already in Nyx) hosts the KYC form
on the anchor's own page; Nyx never sees the field values in that flow.

## Options

1. **SEP-24 hosted KYC only.** Nyx never sends KYC field values. When an
   anchor requires KYC, the user completes it on the anchor-hosted
   interactive page. Nyx handles only the SEP-10 JWT and transaction ids it
   already stores.
2. **SEP-12 API submission from the browser.** Nyx renders a KYC form from
   the anchor's `GET /customer` field list and `PUT /customer` values
   directly from the browser to the anchor.
3. **Hybrid.** SEP-24 hosted KYC by default; SEP-12 only for anchors whose
   API exposes read-only status checks (no field submission) or for a narrow,
   allowlisted set of fields decided by the maintainer.

## Decision

**Proposed: option 1 (SEP-24 hosted KYC only), with option 3's status-only
SEP-12 read permitted later under a separate review.** The final decision is
deferred to the maintainer; the blocking questions are listed below and are
kept separate from the rules that already follow from Nyx's self-custody
promise.

Whatever option is chosen, these invariants hold (each is testable). They
are the part of this ADR that future client issues must follow even while the
options are still open.

### Data inventory and classification

Every SEP-12 `GET /customer` field category, classified as
**collect-transiently** (may pass through browser memory to the anchor in an
approved in-browser form, never persisted) or **never-touch** (Nyx must not
request, render, transmit, store, log, or export it):

| SEP-12 field category               | Examples                                             | Classification                                                            | Rationale                                                                                                            |
| ----------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Account identity (auth)             | account address, SEP-10 JWT, customer id             | collect-transiently                                                       | Required to address the request. Address is already public. JWT stays in memory only, bounded by its `exp` lifetime. |
| Basic identity                      | first/last name, date of birth                       | collect-transiently (SEP-24 only; not in a SEP-12 form until approved)    | Highest-value identity data; a hosted page on the anchor's origin is the safest place for it.                        |
| Contact details                     | email, phone, postal address                         | collect-transiently (same gate)                                           | Personal contact data; input would linger in browser autofill/history.                                               |
| Government identifiers              | passport, national id, tax id                        | **never-touch**                                                           | Irreversible harm if leaked; Nyx cannot protect, redact, or delete it afterwards.                                    |
| Identity documents                  | passport/ID photos, selfies, liveness                | **never-touch**                                                           | Biometric and document images must only go directly to the anchor's own hosted upload.                               |
| Financial / payout details          | bank account, routing number, card data              | **never-touch**                                                           | Nyx holds no fiat and must never become a conduit or store for payout credentials.                                   |
| Proof of address documents          | utility bill, bank statement                         | **never-touch**                                                           | Same as identity documents.                                                                                          |
| Free-text / memo fields             | "reason for transfer", notes                         | **never-touch**                                                           | Could contain any personal data; also overlaps the memo rule (memos never enter Nyx storage).                        |
| Status and requirements             | customer `status`, `fields` required list, `message` | collect-transiently (read-only)                                           | Needed to tell the user what the anchor requires; contains no field values.                                          |
| IP address, user agent, device data | request metadata                                     | never intentionally collected; transmitted only as ordinary HTTP metadata | Cannot be avoided on any browser request; Nyx must not store or export it.                                           |

No SEP-12 field value enters `localStorage`, IndexedDB, session storage,
URLs, query strings, logs, error messages, exports, or support bundles.

### Storage, logging, export, and support-bundle invariants

These are testable rules for future client issues:

- **Storage:** no KYC field value or raw SEP-12 customer payload is written
  to any browser storage, cookie, cache, or URL. At most the anchor id,
  transaction id, and a coarse non-personal status may be kept (see
  `lib/anchors/README.md`).
- **JWT lifetime:** the SEP-10 JWT lives in memory only, is never persisted,
  and is cleared on lock, logout, tab close, and after its `exp` (or a
  shorter local cap). Expired tokens are discarded, never refreshed with
  stored KYC data.
- **Logging:** request/response bodies for SEP-12 are never logged, not even
  on error. Any surfaced anchor error is passed through `safeAnchorText`
  and capped; `no-console` stays enforced in lint.
- **Export:** the anchor ledger export (`lib/anchors/ledger.ts`) rejects any
  record containing token-, secret-, memo-, or KYC-shaped keys. No KYC data
  may be added to exports, including for support.
- **Support bundles / diagnostics:** Nyx ships no support-bundle upload and
  no backend. Diagnostics may contain public addresses, network name, and
  app version only; never SEP-12 payloads, tokens, or form state.
- **Unmount:** the KYC form (if one is ever approved) clears its state when
  the user navigates away, locks the wallet, or the flow ends, and uses
  `autoComplete="off"` on personal fields.
- **Transmission:** only to the allowlisted anchor origin
  (`transferServerSep24` / anchor origin), over https, with `redirect:
"error"` and `Referrer-Policy` that does not leak paths. No third party,
  analytics, or Nyx-origin request ever receives the data.

### Threats and mitigations

| Threat                                           | Mitigation                                                                                                                                                                                                |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phishing anchor collecting KYC                   | Anchors come only from the reviewed allowlist. The user-facing interstitial names the anchor and its domain before the flow opens. Nyx never asks for KYC on its own page or by domain typed by the user. |
| Over-collection by the anchor                    | Nyx shows only the fields the anchor marks required, explains why the anchor asks, and never pre-fills or inventories fields the user has not entered. Non-allowlisted anchors cannot start a flow.       |
| Data lingering in localStorage, history, exports | KYC is never stored; exports reject KYC-shaped keys; memo and free-text fields are never persisted; form state is cleared on unmount/lock.                                                                |
| Shoulder-surfing                                 | KYC is entered on the anchor-hosted page in a popup or same-tab flow; Nyx does not mirror field values on its own screens. Sensitive inputs are masked where the anchor supports it.                      |
| Shared-device browser (autofill/history)         | Copy states the browser may remember entries; fields use `autoComplete="off"`; form state is memory-only and cleared on lock or navigation; no KYC value appears in page history or URLs.                 |
| Token replay / stale JWT                         | JWT is memory-only, short-lived, cleared on lock/logout, and never logged.                                                                                                                                |
| Testnet anchor asking for real personal data     | Copy warns that testnet anchors are for practice and that users must not enter real identity documents or government IDs.                                                                                 |

### User-facing copy principles

- Say **why** KYC is being asked (the anchor requires it for this transaction
  type), in plain language, before the user leaves Nyx.
- Name **who receives the data**: the anchor, by its display name and full
  home domain, at flow time. Never say "Nyx needs your ID".
- State that **Nyx cannot delete data held by an anchor** and that the
  anchor's own privacy policy applies.
- State that **Nyx does not store KYC data** in this browser, and that a
  shared-device browser may remember autofilled entries.
- For **re-submission / expired KYC**: say that the anchor is asking for
  details again or that the previous check expired, and why (for example
  "the anchor says the previous check is no longer valid"). Never imply Nyx
  stored or can resend the old details.
- For testnet or practice anchors: warn plainly that the anchor is for
  practice and that no real personal data should be entered.

### Explicit non-goals

Nyx is not a KYC provider, holds no fiat, has no custody of funds or data,
and provides no legal or compliance advice. Nyx does not verify identity,
does not decide an anchor's requirements, and cannot delete or amend data an
anchor holds. This ADR does not approve any specific anchor partner, country,
or legal basis.

## Consequences

**Good:** one clear privacy boundary before client code exists; a small,
testable rule set that future PRs can be reviewed against; no change to the
no-backend, self-custody model.

**Bad / cost:** SEP-24 hosted KYC cannot be embedded as a native Nyx form,
so users leave Nyx's UI for KYC. Some anchors that expose only SEP-12 API KYC
cannot be supported under option 1; supporting them needs a new ADR
decision. Anchors that over-collect remain a user-choice risk that Nyx can
only label, not prevent.

## Open questions for the maintainer

These block the final decision and are not decided by this ADR:

1. Confirm option 1 (SEP-24 hosted KYC only) or choose the hybrid / SEP-12
   browser form option.
2. Confirm the ADR number (0005) against any other in-flight ADRs.
3. If any SEP-12 field submission is ever approved, which exact field
   categories from the inventory above may be collected transiently, and
   which stay never-touch?
4. Should Nyx ever show read-only SEP-12 customer status (no field values)?
   If yes, which allowlisted anchors and what copy?
5. What is the local cap on SEP-10 JWT lifetime before Nyx discards it
   (for example 24 hours or the token `exp`, whichever is shorter)?
6. Minimum browser support for any form-redaction features (for example
   `autocomplete="off"` reliability).
7. Review owner and date for re-checking this ADR before the first anchor
   flow that requires KYC is enabled.
