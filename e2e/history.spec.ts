import { expect, test, type Page } from "@playwright/test";

import {
  COUNTERPARTY,
  OLDER_TX_HASH,
  SENT_TX_HASH,
  mockHorizon,
} from "./fixtures/horizon";
import { createWalletViaUi } from "./helpers/wallet";

/**
 * History rendering + pagination (components/HistoryList.tsx,
 * lib/stellar/payments.ts fetchHistoryPage) against mocked Horizon
 * payment records and transaction memo lookups.
 */

function activityCard(page: Page) {
  return page.locator("section", {
    has: page.getByRole("heading", { name: "Activity" }),
  });
}

test("sent and received rows render with memo, counterparty, failed badge", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL!).origin, {
    history: "payments",
  });
  await createWalletViaUi(page);
  const activity = activityCard(page);

  // Sent row: minus sign is U+2212 in HistoryList, memo from the mocked
  // GET /transactions/{hash} enrichment.
  await expect(activity.getByText("−10.0000000 XLM")).toBeVisible();
  await expect(
    activity.getByText(
      `to ${COUNTERPARTY.slice(0, 6)}…${COUNTERPARTY.slice(-4)} · e2e memo`
    )
  ).toBeVisible();
  await expect(
    activity.getByRole("link", { name: "view in explorer" }).first()
  ).toHaveAttribute("href", `https://stellar.expert/explorer/testnet/tx/${SENT_TX_HASH}`);

  // Received-but-failed row: plus amount, counterparty, badge, no link.
  await expect(activity.getByText("+2.5000000 XLM")).toBeVisible();
  await expect(
    activity
      .locator("li")
      .nth(1)
      .getByText(`from ${COUNTERPARTY.slice(0, 6)}…${COUNTERPARTY.slice(-4)}`)
  ).toBeVisible();
  await expect(activity.getByRole("button", { name: /^failed/ })).toBeVisible();
  await expect(activity.locator("li")).toHaveCount(20);

  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("Load more appends the older page once and then stops", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin, { history: "payments" });
  await createWalletViaUi(page);
  const activity = activityCard(page);
  await expect(activity.locator("li")).toHaveCount(20);

  await activity.getByRole("button", { name: "Load more" }).click();

  await expect(activity.getByText("+5.0000000 TEST")).toBeVisible();
  await expect(activity.locator("li")).toHaveCount(21);
  await expect(
    activity.locator(
      `a[href="https://stellar.expert/explorer/testnet/tx/${OLDER_TX_HASH}"]`
    )
  ).toBeVisible();
  // Older fixture page has no next cursor, so pagination ends.
  await expect(activity.getByRole("button", { name: "Load more" })).toHaveCount(0);
});

test("empty history shows the empty state with no Load more", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin, { history: "empty" });
  await createWalletViaUi(page);
  const activity = activityCard(page);

  await expect(activity.getByText("No transactions yet on this account.")).toBeVisible();
  await expect(activity.getByRole("button", { name: "Load more" })).toHaveCount(0);
});
