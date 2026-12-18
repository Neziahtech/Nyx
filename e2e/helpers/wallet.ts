import { expect, type Page } from "@playwright/test";

/**
 * Wallet setup for E2E specs.
 *
 * Seeding decision (issue #81): specs drive the real create flow instead of
 * planting a keystore blob in localStorage. A planted blob would need a
 * pre-encrypted fixture for a known secret + password — effectively secret
 * material in the repo, however throwaway — and would bypass the exact
 * create/backup/encrypt path the suite exists to prove. Creating through
 * the UI generates a fresh random throwaway keypair per spec; the Horizon
 * fixtures echo back whatever address was created, so assertions stay
 * deterministic without any seeded secret. The only cost is the real
 * 600k-iteration PBKDF2 on create/unlock, which the config timeout covers.
 *
 * Callers must install mockHorizon() before calling these helpers.
 * Selectors use roles/labels/text from the real components; the app has no
 * data-testid attributes, and adding them is app-code change outside this
 * issue's scope.
 */

/** Throwaway password for the throwaway wallet each spec creates. */
export const TEST_PASSWORD = "e2e-throwaway-password";
export const WRONG_PASSWORD = "e2e-wrong-password";

/** Header truncation: first 6 … last 6 (components/Header.tsx). */
export function shortAddress(publicKey: string): string {
  return `${publicKey.slice(0, 6)}…${publicKey.slice(-6)}`;
}

/**
 * Create a wallet through the UI and land on the dashboard.
 * Returns the new public key. The secret key is never read, returned, or
 * logged here — backup-screen assertions live in create-wallet.spec.ts.
 */
export async function createWalletViaUi(page: Page): Promise<string> {
  await page.goto("/create");
  await expect(page.getByRole("heading", { name: "Set up your wallet" })).toBeVisible();

  await page.getByRole("button", { name: "Create a new wallet" }).click();
  await expect(
    page.getByRole("heading", { name: "Your new wallet — write this down now" })
  ).toBeVisible();

  // Backup screen renders public key then secret key as <code> blocks
  // (app/create/page.tsx ReadOnlyField); only the public key is read.
  const publicKey = (await page.locator("code").first().textContent())?.trim();
  expect(publicKey).toMatch(/^G[A-Z2-7]{55}$/);

  const continueButton = page.getByRole("button", { name: "Continue" });
  await expect(continueButton).toBeDisabled();
  await page.getByLabel(/I've saved my secret key somewhere safe/).check();
  await expect(continueButton).toBeEnabled();
  await continueButton.click();

  // Backup verification step (issue #29): helpers skip it explicitly —
  // typing the secret would mean reading it, which helpers never do.
  await expect(page.getByRole("heading", { name: "Verify your backup" })).toBeVisible();
  await page
    .getByRole("button", { name: "Skip for now (backup stays unverified)" })
    .click();

  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(TEST_PASSWORD);
  await page.getByLabel("Confirm password").fill(TEST_PASSWORD);
  await page.getByRole("button", { name: "Create wallet" }).click();

  // finalizeWallet encrypts (PBKDF2) then routes to the dashboard, which
  // loads balances from the mocked Horizon account fixture.
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Balance" })).toBeVisible();
  return publicKey as string;
}

/** Unlock from /unlock with the throwaway password; lands on dashboard. */
export async function unlockViaUi(page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: "Unlock your wallet" })).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill(TEST_PASSWORD);
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Balance" })).toBeVisible();
}
