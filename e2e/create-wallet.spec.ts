import { expect, test } from "@playwright/test";

import { mockHorizon } from "./fixtures/horizon";
import { TEST_PASSWORD, shortAddress } from "./helpers/wallet";

/**
 * Create + backup confirmation (app/create/page.tsx), against mocked
 * Horizon. The secret key shown once on the backup screen is only ever
 * checked as a boolean shape match, so it cannot leak into a failure
 * report, trace, or screenshot assertion message.
 */

test("no stored wallet redirects the dashboard to /create", async ({ page, baseURL }) => {
  await mockHorizon(page, new URL(baseURL!).origin, { account: "unfunded" });
  await page.goto("/");
  await expect(page).toHaveURL(/\/create$/);
  await expect(page.getByRole("heading", { name: "Set up your wallet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create a new wallet" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Import an existing secret key" })
  ).toBeVisible();
});

test("create wallet: backup gate, password rules, encrypted storage", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL!).origin, {
    account: "unfunded",
  });

  await page.goto("/create");
  await page.getByRole("button", { name: "Create a new wallet" }).click();
  await expect(
    page.getByRole("heading", { name: "Your new wallet — write this down now" })
  ).toBeVisible();
  await expect(page.getByText(/only time Nyx will show/)).toBeVisible();

  // Public key first, secret key second (ReadOnlyField order in the page).
  const publicKey = (await page.locator("code").first().textContent())?.trim();
  expect(publicKey).toMatch(/^G[A-Z2-7]{55}$/);
  const secretShapeOk = /^S[A-Z2-7]{55}$/.test(
    ((await page.locator("code").nth(1).textContent()) ?? "").trim()
  );
  expect(secretShapeOk).toBe(true);

  // Backup confirmation gates Continue.
  const continueButton = page.getByRole("button", { name: "Continue" });
  await expect(continueButton).toBeDisabled();
  await page.getByLabel(/I've saved my secret key somewhere safe/).check();
  await expect(continueButton).toBeEnabled();
  await continueButton.click();

  // Guided backup verification (issue #29) sits between backup and
  // password; skipping is explicit and recorded as unverified.
  await expect(page.getByRole("heading", { name: "Verify your backup" })).toBeVisible();
  await page
    .getByRole("button", { name: "Skip for now (backup stays unverified)" })
    .click();

  await expect(page.getByRole("heading", { name: "Choose your password" })).toBeVisible();
  const createButton = page.getByRole("button", { name: "Create wallet" });

  // Short password (< 12) cannot submit.
  await page.getByLabel("Password", { exact: true }).fill("short");
  await page.getByLabel("Confirm password").fill("short");
  await expect(createButton).toBeDisabled();

  // Mismatched confirmation is called out and cannot submit.
  await page.getByLabel("Password", { exact: true }).fill(TEST_PASSWORD);
  await page.getByLabel("Confirm password").fill(`${TEST_PASSWORD}-nope`);
  await expect(page.getByText("The two passwords do not match.")).toBeVisible();
  await expect(createButton).toBeDisabled();

  await page.getByLabel("Confirm password").fill(TEST_PASSWORD);
  await expect(createButton).toBeEnabled();
  await createButton.click();

  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByText(shortAddress(publicKey!), { exact: true })).toBeVisible();
  await expect(page.getByText(/doesn't exist on the testnet network yet/)).toBeVisible();

  // Only the encrypted blob is stored, under the documented key, and its
  // shape is the keystore contract (lib/wallet/storage.ts) — no plaintext.
  const stored = await page.evaluate(() => {
    const raw = localStorage.getItem("nyx.keystore.v1");
    return raw ? JSON.parse(raw) : null;
  });
  expect(stored).not.toBeNull();
  expect(stored.version).toBe(1);
  expect(stored.kdf).toBe("PBKDF2-SHA256");
  expect(stored.cipher).toBe("AES-GCM");
  expect(stored.publicKey).toBe(publicKey);
  expect(Object.keys(stored).sort()).toEqual(
    [
      "cipher",
      "ciphertext",
      "iterations",
      "iv",
      "kdf",
      "publicKey",
      "salt",
      "version",
    ].sort()
  );

  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("import with a malformed secret key stores nothing", async ({ page, baseURL }) => {
  await mockHorizon(page, new URL(baseURL!).origin, { account: "unfunded" });

  await page.goto("/create");
  await page.getByRole("button", { name: "Import an existing secret key" }).click();
  await expect(
    page.getByRole("heading", { name: "Import and protect your key" })
  ).toBeVisible();

  await page.getByLabel("Secret key", { exact: true }).fill("not-a-secret-key");
  await page.getByLabel("Password", { exact: true }).fill(TEST_PASSWORD);
  await page.getByLabel("Confirm password").fill(TEST_PASSWORD);
  await page.getByRole("button", { name: "Create wallet" }).click();

  await expect(page.getByText(/That is not a valid Stellar secret key/)).toBeVisible();
  await expect(page).toHaveURL(/\/create$/);
  const stored = await page.evaluate(() => localStorage.getItem("nyx.keystore.v1"));
  expect(stored).toBeNull();
});
