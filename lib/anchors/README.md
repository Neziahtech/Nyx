# Anchors (planned — not implemented)

This directory will hold Stellar anchor integration: fiat deposit and
withdrawal through anchors speaking **SEP-6** (API-driven) and **SEP-24**
(interactive customer approval), plus **SEP-10** authentication (a challenge
transaction signed by the unlocked local session) and **SEP-12** (KYC data
exchange) where an anchor requires it.

Planned module layout (see [docs/roadmap.md](../../docs/roadmap.md) phase 3):

```
anchors/
  toml.ts       stellar.toml discovery and parsing
  registry.ts   allowlisted anchors, supported assets, endpoints
  auth.ts       SEP-10 challenge building (signing via lib/wallet/session.ts)
  sep24.ts      interactive flow: URL construction, callback handling
  sep6.ts       API flow: customer/transaction endpoints
  status.ts     polled transaction status (≥10s interval rule applies)
```

**SEP-12 KYC is a design gate, not implemented.** Before any client code,
read [ADR 0005 — SEP-12 KYC privacy and data minimisation](../../docs/adr/0005-sep12-kyc-privacy.md).
It classifies every SEP-12 field category as collect-transiently or
never-touch and states the storage, logging, export, and support-bundle
invariants. SEP-24 hosted KYC is the proposed option; no KYC field value may
be stored by Nyx.

Rules this module must keep:

- Secret keys stay confined to `lib/wallet/` — signing goes through the
  session exactly like the wallet flows do today.
- Anchor base URLs come from a reviewed allowlist, not user input.
- Anchor status is advisory; anything that moved value on-chain is verified
  against Horizon before shown as complete.

Nothing here is wired into the app yet. When implementing anchor clients,
use the offline mock anchor harness documented in
[docs/anchors-testing.md](../../docs/anchors-testing.md). If you want to help
design the anchor layer, open a discussion referencing phase 3 of the roadmap.
