import { expect, test } from "@playwright/test";

import { mockHorizon } from "./fixtures/horizon";
import { createWalletViaUi, unlockViaUi } from "./helpers/wallet";

/**
 * Lock-state invariants through the real WalletProvider + WalletGate in a
 * browser (issue #21 review: test the real provider, not only the pure
 * gate model in tests/lock-invariants.test.ts).
 *
 * While locked, every protected route must bounce to /unlock, render no
 * balances/history/address, and trigger no Horizon account fetch. The
 * back button after lock must not resurrect the unlocked dashboard.
 */

const PROTECTED_ROUTES = [
  "/",
  "/send",
  "/receive",
  "/streams",
  "/trustlines",
  "/contracts",
  "/anchors",
  "/status",
];

test("locked: every protected route redirects, renders nothing sensitive, fetches no account data", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin);
  await createWalletViaUi(page);
  await expect(page.getByText("9998.5 XLM")).toBeVisible();

  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page).toHaveURL(/\/unlock$/);

  // Count Horizon account reads from here on: while locked there must be
  // none, on any protected route (asserted, not assumed).
  let accountFetches = 0;
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (
      url.hostname === "horizon-testnet.stellar.org" &&
      url.pathname.startsWith("/accounts/")
    ) {
      accountFetches += 1;
    }
  });

  for (const route of PROTECTED_ROUTES) {
    await page.goto(route);
    await expect(
      page,
      `route ${route}: invariant violated — protected route must redirect to /unlock while locked`
    ).toHaveURL(/\/unlock$/);
    await expect(
      page.getByText("9998.5 XLM"),
      `route ${route}: invariant violated — balance rendered while locked`
    ).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Balance" }),
      `route ${route}: invariant violated — dashboard rendered while locked`
    ).toHaveCount(0);
  }

  expect(
    accountFetches,
    "invariant violated — Horizon account fetch triggered while locked"
  ).toBe(0);
});

test("back button after lock does not resurrect the unlocked view; unlock restores it", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL!).origin);
  await createWalletViaUi(page);
  await expect(page.getByText("9998.5 XLM")).toBeVisible();

  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page).toHaveURL(/\/unlock$/);

  await page.goBack();
  // Wherever history lands, the gate must keep the wallet locked away:
  // no balance, and the unlock screen is what the user ends up on.
  await expect(page).toHaveURL(/\/unlock$/);
  await expect(page.getByText("9998.5 XLM")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Unlock your wallet" })).toBeVisible();

  await unlockViaUi(page);
  await expect(page.getByText("9998.5 XLM")).toBeVisible();
});
