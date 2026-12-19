import { expect, test } from "@playwright/test";

import { TEST_ISSUER, mockHorizon } from "./fixtures/horizon";
import { createWalletViaUi } from "./helpers/wallet";

/**
 * Dashboard balances / empty states (app/page.tsx, components/BalanceList.tsx)
 * against mocked Horizon account fixtures.
 */

test("unfunded account shows the empty state and Friendbot link", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin, { account: "unfunded" });
  await createWalletViaUi(page);

  await expect(page.getByRole("heading", { name: "Balance", exact: true })).toBeVisible();
  await expect(page.getByText(/doesn't exist on the testnet network yet/)).toBeVisible();

  // Friendbot funding is in-app now (#183): a button, not an external link.
  // It is asserted, never clicked here: the suite stays offline and the
  // fixture layer aborts friendbot.stellar.org if anything tries.
  await expect(
    page.getByRole("button", { name: /Fund this account with Friendbot/ })
  ).toBeVisible();
  await expect(page.getByText(/Friendbot is testnet-only play money/)).toBeVisible();

  await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
  await expect(page.getByText("No transactions yet on this account.")).toBeVisible();
});

test("funded account shows spendable XLM, reserves, and issued assets", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL!).origin, {
    account: "funded",
  });
  await createWalletViaUi(page);

  // Fixture: 10,000 XLM total, 1 sub-entry => 1.5 XLM minimum balance,
  // 9,998.5 XLM available to send (#52 breakdown wording).
  await expect(page.getByText(/9998\.5.*XLM available/)).toBeVisible();
  await expect(page.getByText(/of 10000(\.0+)? total/)).toBeVisible();
  await expect(page.getByText(/Minimum balance: 1\.5/)).toBeVisible();

  // Issued asset row with truncated issuer badge.
  await expect(page.getByText("TEST", { exact: true })).toBeVisible();
  await expect(page.getByText(/25\.5.*TEST available/)).toBeVisible();
  await expect(page.getByText(`${TEST_ISSUER.slice(0, 8)}…`)).toBeVisible();

  await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("Horizon 500 surfaces the plain-language error with Retry", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin, { account: "error" });
  await createWalletViaUi(page);

  // loadAccount retries transient 5xx reads (lib/stellar/retry.ts) before
  // the dashboard error appears; the web-first assertion waits for it.
  // The message renders in both the page banner and the balance card,
  // so scope to the first match.
  await expect(
    page
      .getByText(
        "The Stellar network is having trouble responding. Try again in a moment."
      )
      .first()
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" }).first()).toBeVisible();
});
