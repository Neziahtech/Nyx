// @ts-nocheck -- remove once a maintainer approves and installs
// @playwright/test (issue #81 approval gate). See docs/e2e-playwright.md.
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
  await mockHorizon(page, new URL(baseURL).origin, { account: "unfunded" });
  const publicKey = await createWalletViaUi(page);

  await expect(page.getByRole("heading", { name: "Balance" })).toBeVisible();
  await expect(page.getByText(/doesn't exist on the testnet network yet/)).toBeVisible();

  // The link is asserted, never followed: the suite stays offline and the
  // fixture layer aborts friendbot.stellar.org if anything tries.
  const friendbot = page.getByRole("link", {
    name: /Fund this account with Friendbot/,
  });
  await expect(friendbot).toBeVisible();
  await expect(friendbot).toHaveAttribute(
    "href",
    `https://friendbot.stellar.org?addr=${publicKey}`
  );

  await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
  await expect(page.getByText("No transactions yet on this account.")).toBeVisible();
});

test("funded account shows spendable XLM, reserves, and issued assets", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    account: "funded",
  });
  await createWalletViaUi(page);

  // Fixture: 10,000 XLM total, 1 sub-entry => 1.5 XLM reserved.
  await expect(page.getByText("9998.5 XLM")).toBeVisible();
  await expect(page.getByText("of 10000.0000000 — 1.5000000 reserved")).toBeVisible();
  await expect(
    page.getByText(/Reserve: 1 XLM base \+ 0\.5 XLM per trustline \(1 sub-entries\)/)
  ).toBeVisible();

  // Issued asset row with truncated issuer badge.
  await expect(page.getByText("TEST", { exact: true })).toBeVisible();
  await expect(page.getByText("25.5000000 TEST")).toBeVisible();
  await expect(page.getByText(`${TEST_ISSUER.slice(0, 8)}…`)).toBeVisible();

  await expect(page.getByRole("button", { name: "Refresh" })).toBeVisible();
  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("Horizon 500 surfaces the plain-language error with Retry", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL).origin, { account: "error" });
  await createWalletViaUi(page);

  // loadAccount retries transient 5xx reads (lib/stellar/retry.ts) before
  // the dashboard error appears; the web-first assertion waits for it.
  await expect(
    page.getByText(
      "The Stellar network is having trouble responding. Try again in a moment."
    )
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
});
