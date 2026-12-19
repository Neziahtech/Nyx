import type { Page, Route } from "@playwright/test";

/**
 * Deterministic, offline Horizon fixtures for the E2E harness (issue #81).
 *
 * Every request that is not to the app origin is intercepted here:
 * horizon-testnet.stellar.org is answered from the fixtures below and any
 * other external origin (Friendbot, explorer, fonts, ...) is aborted, so a
 * spec can never reach live testnet or depend on real funds. Payloads mirror
 * the shapes the app actually reads (lib/stellar/account.ts balances /
 * subentry_count / sequence; lib/stellar/payments.ts payment records with
 * `type`, transaction memo lookup, fee_stats, submit result codes),
 * matching the fixtures already used by tests/payments.test.ts.
 *
 * The wallet under test is created fresh through the real UI in each spec
 * (see e2e/helpers/wallet.ts), so its address is random per run. Fixtures
 * therefore echo back whichever account id was requested instead of pinning
 * a seeded account: balances, history direction, and amounts stay
 * deterministic, and no secret key material exists in any fixture.
 */

/** Counterparty for history rows and the send destination. Public key only,
 * derived from a fixed byte pattern the same way tests/payments.test.ts
 * derives its SOURCE/DEST/ISSUER; no secret for it exists in this repo. */
export const COUNTERPARTY = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
/** Issuer of the fixture TEST trustline. Public key only, as above. */
export const TEST_ISSUER = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";

export const SENT_TX_HASH = "a1".repeat(32);
export const RECEIVED_TX_HASH = "b2".repeat(32);
export const OLDER_TX_HASH = "c3".repeat(32);
export const SUBMITTED_TX_HASH = "d4".repeat(32);

export interface HorizonScenario {
  /** funded: XLM + TEST trustline. native-only: XLM, no trustlines.
   * unfunded: account lookup 404s, like a brand-new testnet account.
   * error: account lookup 500s (the app retries, then shows its error).
   * zero-trustline: XLM + a TEST trustline at zero balance (removable). */
  account?: "funded" | "native-only" | "unfunded" | "error" | "zero-trustline";
  /** payments: one sent + one received row, plus an older page behind
   * "Load more". empty: no rows. */
  history?: "payments" | "empty";
  /** What POST /transactions returns when a spec confirms a send/trustline. */
  submit?: "success" | "no-trustline";
}

export interface HorizonMock {
  /** External (non-app, non-Horizon) URLs that were aborted. */
  blockedExternal: string[];
  /** Horizon paths no fixture covers; specs may assert this stays empty so
   * mock drift fails loudly instead of silently 404ing. */
  unexpectedHorizon: string[];
  /** Number of transaction submissions intercepted. Bodies (signed XDR of a
   * throwaway wallet) are deliberately not retained or logged. */
  submissions: () => number;
}

const HORIZON_HOST = "horizon-testnet.stellar.org";

function accountFixture(accountId: string, trustline: "none" | "funded" | "zero") {
  const balances: Record<string, unknown>[] = [
    {
      balance: "10000.0000000",
      buying_liabilities: "0.0000000",
      selling_liabilities: "0.0000000",
      asset_type: "native",
    },
  ];
  if (trustline !== "none") {
    balances.push({
      balance: trustline === "zero" ? "0.0000000" : "25.5000000",
      limit: "922337203685.4775807",
      buying_liabilities: "0.0000000",
      selling_liabilities: "0.0000000",
      last_modified_ledger: 123456,
      is_authorized: true,
      is_authorized_to_maintain_liabilities: true,
      is_clawback_enabled: false,
      asset_type: "credit_alphanum4",
      asset_code: "TEST",
      asset_issuer: TEST_ISSUER,
    });
  }
  return {
    _links: {
      self: { href: `https://${HORIZON_HOST}/accounts/${accountId}` },
      transactions: {
        href: `https://${HORIZON_HOST}/accounts/${accountId}/transactions{?cursor,limit,order}`,
        templated: true,
      },
      payments: {
        href: `https://${HORIZON_HOST}/accounts/${accountId}/payments{?cursor,limit,order}`,
        templated: true,
      },
    },
    id: accountId,
    account_id: accountId,
    sequence: "123456789",
    sequence_ledger: 123456,
    sequence_time: "2026-01-01T00:00:00Z",
    subentry_count: trustline === "none" ? 0 : 1,
    last_modified_ledger: 123456,
    last_modified_time: "2026-01-01T00:00:00Z",
    thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 },
    flags: {
      auth_required: false,
      auth_revocable: false,
      auth_immutable: false,
      auth_clawback_enabled: false,
    },
    balances,
    signers: [{ weight: 1, key: accountId, type: "ed25519_public_key" }],
    data: {},
    data_attr: {},
    num_sponsoring: 0,
    num_sponsored: 0,
    paging_token: accountId,
  };
}

function paymentRecord(overrides: Record<string, unknown>) {
  return {
    _links: {
      self: { href: `https://${HORIZON_HOST}/operations/1` },
      transaction: { href: `https://${HORIZON_HOST}/transactions/1` },
    },
    paging_token: "1",
    type_i: 1,
    type: "payment",
    transaction_successful: true,
    source_account: COUNTERPARTY,
    asset_type: "native",
    ...overrides,
  };
}

function historyFixture(accountId: string, cursor: string | null) {
  if (cursor === "e2e-page-2") {
    // Older page behind "Load more": no next link, so pagination stops.
    return {
      _links: {
        self: { href: `https://${HORIZON_HOST}/accounts/${accountId}/payments` },
      },
      _embedded: {
        records: [
          paymentRecord({
            id: "1003",
            paging_token: "1003",
            transaction_hash: OLDER_TX_HASH,
            created_at: "2026-01-01T09:00:00Z",
            from: COUNTERPARTY,
            to: accountId,
            asset_type: "credit_alphanum4",
            asset_code: "TEST",
            asset_issuer: TEST_ISSUER,
            amount: "5.0000000",
          }),
        ],
      },
    };
  }
  return {
    _links: {
      self: { href: `https://${HORIZON_HOST}/accounts/${accountId}/payments` },
      next: {
        href: `https://${HORIZON_HOST}/accounts/${accountId}/payments?cursor=e2e-page-2&limit=20&order=desc`,
      },
    },
    _embedded: {
      records: [
        paymentRecord({
          id: "1001",
          paging_token: "1001",
          transaction_hash: SENT_TX_HASH,
          created_at: "2026-01-03T10:00:00Z",
          from: accountId,
          to: COUNTERPARTY,
          amount: "10.0000000",
        }),
        paymentRecord({
          id: "1002",
          paging_token: "1002",
          transaction_hash: RECEIVED_TX_HASH,
          // Failed rows render the "failed" badge instead of an explorer link.
          transaction_successful: false,
          created_at: "2026-01-02T10:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "2.5000000",
        }),
        paymentRecord({
          id: "1100",
          paging_token: "filler-0",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0",
          created_at: "2026-01-01T00:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1101",
          paging_token: "filler-1",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1",
          created_at: "2026-01-01T01:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1102",
          paging_token: "filler-2",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2",
          created_at: "2026-01-01T02:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1103",
          paging_token: "filler-3",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb3",
          created_at: "2026-01-01T03:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1104",
          paging_token: "filler-4",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb4",
          created_at: "2026-01-01T04:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1105",
          paging_token: "filler-5",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb5",
          created_at: "2026-01-01T05:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1106",
          paging_token: "filler-6",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb6",
          created_at: "2026-01-01T06:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1107",
          paging_token: "filler-7",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb7",
          created_at: "2026-01-01T07:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1108",
          paging_token: "filler-8",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb8",
          created_at: "2026-01-01T08:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1109",
          paging_token: "filler-9",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb9",
          created_at: "2026-01-01T09:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1110",
          paging_token: "filler-10",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb0",
          created_at: "2026-01-01T00:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1111",
          paging_token: "filler-11",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb1",
          created_at: "2026-01-01T01:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1112",
          paging_token: "filler-12",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2",
          created_at: "2026-01-01T02:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1113",
          paging_token: "filler-13",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb3",
          created_at: "2026-01-01T03:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1114",
          paging_token: "filler-14",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb4",
          created_at: "2026-01-01T04:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1115",
          paging_token: "filler-15",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb5",
          created_at: "2026-01-01T05:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1116",
          paging_token: "filler-16",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb6",
          created_at: "2026-01-01T06:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
        paymentRecord({
          id: "1117",
          paging_token: "e2e-page-2",
          transaction_hash:
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb7",
          created_at: "2026-01-01T07:00:00Z",
          from: COUNTERPARTY,
          to: accountId,
          amount: "0.1000000",
        }),
      ],
    },
  };
}

function problem(status: number, title: string, detail: string) {
  return {
    type: `https://stellar.org/horizon-errors/${title.toLowerCase().replace(/\s+/g, "_")}`,
    title,
    status,
    detail,
  };
}

/**
 * Intercept all network traffic for `page`. Call before `page.goto`.
 * `appOrigin` is the origin the app itself is served from (the Playwright
 * `baseURL` fixture); requests to it pass through untouched.
 */
export async function mockHorizon(
  page: Page,
  appOrigin: string,
  scenario: HorizonScenario = {}
): Promise<HorizonMock> {
  const account = scenario.account ?? "funded";
  const history = scenario.history ?? "empty";
  const submit = scenario.submit ?? "success";
  const blockedExternal: string[] = [];
  const unexpectedHorizon: string[] = [];
  let submissions = 0;

  const fulfillJson = (route: Route, status: number, body: unknown) =>
    route.fulfill({
      status,
      contentType: "application/hal+json; charset=utf-8",
      // Horizon is cross-origin from the app; without this the browser
      // would hide the mocked response from the SDK's fetch.
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify(body),
    });

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());

    if (
      url.origin === appOrigin ||
      url.protocol === "data:" ||
      url.protocol === "blob:"
    ) {
      await route.continue();
      return;
    }

    if (url.hostname !== HORIZON_HOST) {
      // Friendbot, explorer, anything else: the suite is offline by design.
      blockedExternal.push(url.href);
      await route.abort("blockedbyclient");
      return;
    }

    const segments = url.pathname.split("/").filter(Boolean);
    const method = route.request().method();

    if (method === "OPTIONS") {
      await route.fulfill({
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "*",
        },
      });
      return;
    }

    // GET /accounts/{id}
    if (method === "GET" && segments.length === 2 && segments[0] === "accounts") {
      if (account === "error") {
        await fulfillJson(
          route,
          500,
          problem(500, "Internal Server Error", "Fixture Horizon failure.")
        );
        return;
      }
      if (account === "unfunded") {
        await fulfillJson(
          route,
          404,
          problem(
            404,
            "Resource Missing",
            "The resource at the url requested was not found."
          )
        );
        return;
      }
      await fulfillJson(
        route,
        200,
        accountFixture(
          segments[1],
          account === "funded" ? "funded" : account === "zero-trustline" ? "zero" : "none"
        )
      );
      return;
    }

    // GET /accounts/{id}/payments?limit=20&order=desc[&cursor=...]
    if (
      method === "GET" &&
      segments.length === 3 &&
      segments[0] === "accounts" &&
      segments[2] === "payments"
    ) {
      if (history === "empty") {
        await fulfillJson(route, 200, {
          _links: { self: { href: url.href } },
          _embedded: { records: [] },
        });
        return;
      }
      await fulfillJson(
        route,
        200,
        historyFixture(segments[1], url.searchParams.get("cursor"))
      );
      return;
    }

    // GET /claimable_balances?claimant={id} — dashboard claimable balances.
    if (
      method === "GET" &&
      segments.length === 1 &&
      segments[0] === "claimable_balances"
    ) {
      await fulfillJson(route, 200, {
        _links: { self: { href: url.href } },
        _embedded: { records: [] },
      });
      return;
    }

    // GET /transactions/{hash} — memo enrichment for history rows.
    if (method === "GET" && segments.length === 2 && segments[0] === "transactions") {
      const hash = segments[1];
      await fulfillJson(route, 200, {
        _links: { self: { href: url.href } },
        id: hash,
        paging_token: "1",
        successful: hash !== RECEIVED_TX_HASH,
        hash,
        ledger: 123456,
        created_at: "2026-01-03T10:00:00Z",
        source_account: COUNTERPARTY,
        source_account_sequence: "123456789",
        fee_account: COUNTERPARTY,
        fee_charged: "100",
        max_fee: "100",
        operation_count: 1,
        envelope_xdr: "",
        result_xdr: "",
        result_meta_xdr: "",
        fee_meta_xdr: "",
        memo_type: hash === SENT_TX_HASH ? "text" : "none",
        memo: hash === SENT_TX_HASH ? "e2e memo" : "none",
      });
      return;
    }

    // GET /ledgers?order=desc&limit=1 — base reserve/fee for the exact
    // minimum-balance breakdown (#52, lib/stellar/reserves.ts).
    if (method === "GET" && segments.length === 1 && segments[0] === "ledgers") {
      await fulfillJson(route, 200, {
        _links: { self: { href: url.href } },
        _embedded: {
          records: [
            {
              id: "123456",
              paging_token: "123456",
              sequence: 123456,
              base_fee_in_stroops: 100,
              base_reserve_in_stroops: 5000000,
            },
          ],
        },
      });
      return;
    }

    // GET /fee_stats — send review fee estimate.
    if (method === "GET" && segments.length === 1 && segments[0] === "fee_stats") {
      await fulfillJson(route, 200, {
        last_ledger: "123456",
        last_ledger_base_fee: "100",
        ledger_capacity_usage: "0.01",
        fee_charged: {
          min: "100",
          mode: "100",
          p10: "100",
          p50: "100",
          p90: "100",
          max: "100",
        },
        max_fee: {
          min: "100",
          mode: "100",
          p10: "100",
          p50: "100",
          p90: "100",
          max: "100",
        },
      });
      return;
    }

    // POST /transactions — mocked submission; nothing reaches testnet.
    if (method === "POST" && segments.length === 1 && segments[0] === "transactions") {
      submissions += 1;
      if (submit === "no-trustline") {
        await fulfillJson(route, 400, {
          ...problem(
            400,
            "Transaction Failed",
            "The transaction failed when submitted to the stellar network."
          ),
          extras: {
            envelope_xdr: "",
            result_xdr: "",
            result_codes: {
              transaction: "tx_failed",
              operations: ["op_no_trust_line"],
            },
          },
        });
        return;
      }
      await fulfillJson(route, 200, {
        _links: { self: { href: url.href } },
        id: SUBMITTED_TX_HASH,
        paging_token: "1",
        successful: true,
        hash: SUBMITTED_TX_HASH,
        ledger: 123457,
        created_at: "2026-01-03T10:05:00Z",
        source_account: COUNTERPARTY,
        source_account_sequence: "123456790",
        fee_account: COUNTERPARTY,
        fee_charged: "100",
        max_fee: "100",
        operation_count: 1,
        envelope_xdr: "",
        result_xdr: "",
        result_meta_xdr: "",
        fee_meta_xdr: "",
        memo_type: "none",
      });
      return;
    }

    unexpectedHorizon.push(`${method} ${url.pathname}`);
    await fulfillJson(
      route,
      404,
      problem(404, "Resource Missing", "No E2E fixture covers this Horizon path.")
    );
  });

  return { blockedExternal, unexpectedHorizon, submissions: () => submissions };
}
