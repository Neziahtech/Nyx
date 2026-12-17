// @ts-nocheck -- remove once a maintainer approves and installs
// @playwright/test (issue #81 approval gate). See docs/e2e-playwright.md.
import { expect, test } from "@playwright/test";

import { mockHorizon } from "./fixtures/horizon";
import { WRONG_PASSWORD, createWalletViaUi, unlockViaUi } from "./helpers/wallet";

/**
 * Lock / unlock / auto-lock surface (components/WalletGate.tsx,
 * app/unlock/page.tsx, lib/wallet/session.ts 5-minute inactivity timer).
 */

test("lock routes to /unlock; wrong password is generic; correct unlocks", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL).origin);
  const publicKey = await createWalletViaUi(page);

  await page.getByRole("button", { name: "Lock", exact: true }).click();
  await expect(page).toHaveURL(/\/unlock$/);
  await expect(page.getByRole("heading", { name: "Unlock your wallet" })).toBeVisible();
  // Stored account identified by first 8 … last 8, never the full key.
  await expect(
    page.getByText(`${publicKey.slice(0, 8)}…${publicKey.slice(-8)}`, {
      exact: true,
    })
  ).toBeVisible();
  // Auto-lock surface: the inactivity policy is stated on the unlock screen.
  await expect(
    page.getByText(/locks itself after 5 minutes of inactivity/)
  ).toBeVisible();

  // Protected routes bounce back to /unlock while locked.
  await page.goto("/send");
  await expect(page).toHaveURL(/\/unlock$/);

  await page.getByLabel("Password", { exact: true }).fill(WRONG_PASSWORD);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(
    page.getByText("Could not unlock this wallet with that password.")
  ).toBeVisible();
  await expect(page).toHaveURL(/\/unlock$/);

  await unlockViaUi(page);
  await expect(page.getByText("9998.5 XLM")).toBeVisible();
});

test("reload locks the wallet again (key is memory-only)", async ({ page, baseURL }) => {
  await mockHorizon(page, new URL(baseURL).origin);
  await createWalletViaUi(page);

  await page.reload();
  await expect(page).toHaveURL(/\/unlock$/);
  await expect(page.getByRole("heading", { name: "Unlock your wallet" })).toBeVisible();

  await unlockViaUi(page);
});

test("auto-lock after 5 idle minutes routes to /unlock", async ({ page, baseURL }) => {
  // Fake clock installed before any app code runs, so the session's
  // inactivity setTimeout (lib/wallet/session.ts) is driven by
  // fastForward instead of a real 5-minute wait. No fixed sleeps.
  await page.clock.install({ time: new Date("2026-01-03T10:00:00Z") });
  await mockHorizon(page, new URL(baseURL).origin);
  await createWalletViaUi(page);
  await expect(page.getByText("No transactions yet on this account.")).toBeVisible();

  await page.clock.fastForward("05:01");

  await expect(page).toHaveURL(/\/unlock$/);
  await expect(page.getByRole("heading", { name: "Unlock your wallet" })).toBeVisible();
});
