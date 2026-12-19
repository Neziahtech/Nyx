# Testnet QA data cookbook

Recipes for creating repeatable account and trustline states for the
[manual testing checklist](testing-checklist.md). These recipes use Nyx, the
Stellar public testnet, Friendbot, and a public explorer; they need no signup
with an anchor or other service. Testnet is public and disposable. Explorer
pages and transactions are public too.

## Safety first

- Use **throwaway testnet keys only**. Create them in Nyx with
  `NEXT_PUBLIC_STELLAR_NETWORK=testnet`; never enter, import, fund, or reuse a
  mainnet/real secret key for QA.
- Label accounts in your own notes by purpose and short public-key prefix, for
  example `qa-issuer-GABC…`. Do not put secret keys in notes, screenshots,
  issue comments, PRs, recordings, or chat. Redact full public keys when they
  are not needed to verify a result.
- Keep any testnet secret only as long as needed to unlock the throwaway
  wallet. After QA, log out in Nyx and discard the secret and password; testnet
  funds have no real-world value. Never publish a secret, even if the account
  seems disposable.
- Verify public addresses and transactions on the Stellar testnet explorer;
  check that the explorer is on **testnet**, not mainnet.
- Friendbot and testnet can be slow, rate limited, or reset. Retry later if
  Friendbot is unavailable; do not substitute real funds. A reset can erase
  balances, trustlines, and history and can make saved accounts unusable.

## Reserve figures used below

Nyx reads the current base reserve from the latest Horizon ledger. The code's
fallback is `ESTIMATED_BASE_RESERVE_STROOPS = 5_000_000`, or 0.5 XLM, in
[`lib/stellar/reserves.ts`](../lib/stellar/reserves.ts). Minimum balance is
`(2 + subentries − sponsored + sponsoring) × base reserve`, as implemented in
[`lib/stellar/account.ts`](../lib/stellar/account.ts) and its reserve helper.
At the 0.5 XLM fallback, a basic account needs 1 XLM; each unsponsored
trustline adds 0.5 XLM. These are reserve floors, not transaction fees or
guaranteed live-network values. Read Nyx's displayed reserve and available
balance for the current ledger; the checklist's 1 + 0.5 figures assume that
fallback/current base reserve. Leave headroom above the floor for fees.

## Recipe 1: unfunded account

**Prerequisites:** Nyx running on testnet; no wallet in this browser profile.

1. Create a new wallet in Nyx and record only its public key for lookup. Keep
   the throwaway secret private and locally controlled.
2. Do not press the Friendbot button.
3. Open the testnet explorer's account lookup and search the public key.

**Expected result:** Nyx shows the unfunded empty state and offers Friendbot.
The explorer reports no account / not found. There is no on-ledger balance or
reserve yet.

**Explorer verification:** Confirm testnet is selected and the address is not
found. A valid address format alone does not mean an account exists.

**Reset:** The state is already ephemeral. If you fund it accidentally, use a
new throwaway wallet rather than trying to reverse funding.

## Recipe 2: Friendbot-funded account

**Prerequisites:** Recipe 1's new throwaway wallet; public testnet access.

1. On the unfunded wallet dashboard, choose **Fund this account with
   Friendbot** once and wait for Nyx to report success and load balances.
2. If Friendbot reports rate limiting or is unreachable, wait and retry later.
   Do not repeatedly click while a request is pending.
3. Open the testnet explorer for the public key.

**Expected result:** The account exists and has approximately 10,000 XLM from
Friendbot (the exact amount can change). With no subentries, its reserve floor
is two base reserves: 1 XLM at the 0.5 XLM fallback. Available XLM is total
minus the live minimum balance and any selling liabilities.

**Explorer verification:** The account page shows its native balance and
recent funding operation. Nyx's amount may differ slightly from available
because it separates reserved XLM.

**Reset:** Friendbot normally funds an address once. On testnet reset, check
the address again; if absent, retry Friendbot. If it remains unavailable, make
a fresh throwaway account and repeat.

## Recipe 3: custom-asset trustline with a balance

**Prerequisites:** Two separate Nyx browser profiles/wallets, both throwaway
and on testnet. One is the issuer; the other is the holder. Fund both with
Friendbot first. The issuer must be funded before it can create the asset or
submit issuance transactions. Choose a short code such as `QA155` and record
the issuer's public key.

1. In the holder wallet, open **Trustlines** and add `QA155` with the issuer's
   exact public key. Confirm the issuer carefully before signing.
2. Nyx currently has no asset issuance flow. This custom-issuer asset with a
   nonzero balance therefore **cannot be manufactured using Nyx alone yet**.
   The rest of this recipe documents the expected state for when issuance is
   available: issue a small amount (for example `10`) from the issuer to the
   holder, then refresh. For today's UI, use a public testnet asset issuer
   already listed by Nyx's asset search if one is available; this verifies a
   trustline and balance, but is not a reproducible custom-issuer fixture.
   Deterministic control of this state belongs to the fixture/mock work in
   [States needing fixtures](#states-needing-fixtures).
3. Refresh the holder balances and history.

**Expected result:** The holder has a `QA155` trustline with balance 10, and
the asset appears in balances and the send asset picker. A basic trustline
adds one subentry, so the minimum balance is three base reserves: 1.5 XLM at
the 0.5 XLM fallback. The holder's available XLM reflects that reserve plus
fees.

**Explorer verification:** Open the holder account on testnet and verify the
credit balance line names both `QA155` and the issuer. Inspect the trustline
and payment operations. Verify the issuer address in full.

**Reset/cleanup:** A trustline with nonzero balance cannot be removed. Send the
asset back to the issuer (if allowed) to zero it, then remove the trustline if
Nyx supports removal. Otherwise discard both test wallets. If testnet resets,
recreate and fund both accounts, add the line again, and reissue.

## Recipe 4: trustline-blocked payment

**Prerequisites:** Funded throwaway issuer and sender accounts, and a funded
recipient that has **not** trusted the issuer's asset. Follow Recipe 3 to
create and hold a custom asset at the sender (the issuer may send it to the
sender). Keep the recipient's trustlines page clear of this exact code+issuer.

1. In the sender wallet, start a payment of a small positive amount of the
   custom asset to the recipient address.
2. Review and confirm the payment in Nyx.
3. If Nyx blocks before submission because it pre-checks recipient trustlines,
   capture that UI state. Otherwise wait for Stellar's rejection.

**Expected result:** No successful payment; recipient gets no asset. Nyx
should explain that the recipient must add a trustline, not show an opaque XDR
error. A rejected transaction may still be visible on the sender's history as
a failed transaction, depending on Horizon's history behavior.

**Explorer verification:** Search the recipient account and confirm there is
no credit/payment adding the asset. If a transaction hash was returned, open
it on the testnet explorer and confirm its failed status.

**Reset:** Keep the recipient untrusted to repeat. After adding the trustline,
this negative state no longer applies. Use a fresh recipient or remove a
zero-balance trustline.

## Recipe 5: failed payment

**Prerequisites:** Funded throwaway sender and recipient. For an on-chain
failure, use the trustline-blocked payment above: a funded sender holding the
asset and a recipient without that exact trustline. A deliberately malformed
address or invalid amount is rejected locally and does not create an on-chain
failed transaction.

1. Attempt the trustline-blocked payment and record whether Nyx rejects it
   locally or submits it and receives a network failure.
2. If the UI supports review of a payment exceeding spendable funds, test that
   separately; it should be blocked before signing/submission.

**Expected result:** No balance transfer. Local validation failures have no
transaction hash. Network failures may have a hash and should resolve to a
failed transaction on Horizon/explorer. Do not assume a local rejection
creates history.

**Explorer verification:** Look up any returned hash on the testnet explorer.
For local failures, verify that no operation was submitted; the explorer has
no transaction to show.

**Reset:** The blocked payment can be repeated while the recipient remains
untrusted. Do not use a payment to an arbitrary address as a way to generate
failure; it may succeed.

## Recipe 6: multi-page payment history

**Prerequisites:** Two funded throwaway accounts. Sender has sufficient
available XLM; remember the 1 XLM basic reserve floor at the 0.5 XLM fallback
and transaction fees. Use a controlled recipient.

1. From the sender, use Nyx to send at least 21 small XLM payments (for
   example 0.01 XLM each) to the recipient. Give each a distinct short memo
   such as `qa155-01` … `qa155-21` where supported. Confirm each separately;
   Nyx signs locally. This recipe intentionally uses Nyx rather than scripts.
2. Open activity/history and wait for Horizon to index all operations.
3. Select **Load more** until older rows appear and then until no more pages
   are available.

**Expected result:** More than one page of rows; loading older rows appends
without duplicates and eventually stops. Each row's transaction link opens
the matching testnet transaction. The sender's available balance decreases
by the amounts and fees but remains above its reserve floor.

**Explorer verification:** The sender's testnet account operations list
contains the distinct payments. Compare memo, amount, and transaction links
with Nyx. Horizon indexing may take a short time.

**Reset:** Testnet resets erase history. Otherwise these transactions are
permanent public testnet history; discard the throwaway wallets after QA.

## States needing fixtures

The manual checklist contains UI and integration cases that cannot be made
reliably with only Nyx and testnet. In particular, custom asset issuance (Nyx
has no issuance flow), scripted very large history, controlled Horizon
outage/429 responses, sponsored reserve combinations, deterministic malformed
Horizon records, account-limit and liability edge cases, and repeatable
transaction/build failures need app support or test fixtures/mocks. High #72
is the proposed fixture/mock work; High #66 covers the Playwright harness.
Keep those checks in the automated suite or mark them blocked when no fixture
exists. Do not claim an unavailable live state was verified. UI-only
validation errors can be exercised with invalid input but do not produce
on-chain transactions.

## Checklist cross-reference

- [Checklist §1: wallet creation/funding](testing-checklist.md#1-create-a-wallet-and-fund-it):
  Recipes 1–2.
- [Checklist §3: XLM payments](testing-checklist.md#3-send-xlm-between-two-accounts):
  Recipe 2 and the funded accounts in Recipe 6.
- [Checklist §5: custom assets and trustlines](testing-checklist.md#5-add-a-trustline-and-a-custom-asset):
  Recipes 3–5.
- [Checklist §7: history pagination](testing-checklist.md#7-history-and-pagination):
  Recipe 6.
- [Checklist §20: balance reserves](testing-checklist.md#20-balance-breakdown-issue-52):
  Reserve figures and Recipe 3.

