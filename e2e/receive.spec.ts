// @ts-nocheck -- remove once a maintainer approves and installs
// @playwright/test (issue #81 approval gate). See docs/e2e-playwright.md.
import { expect, test } from "@playwright/test";

import { mockHorizon } from "./fixtures/horizon";
import { createWalletViaUi } from "./helpers/wallet";

/**
 * Receive address + QR (components/ReceiveCard.tsx).
 *
 * The QR is an inline SVG (qrcode.react) with no accessible name or data
 * attribute carrying its payload, so a spec cannot decode what it encodes
 * from the DOM. This spec proves the QR renders alongside the exact address
 * and that Copy puts that address on the clipboard; decoding the QR image
 * itself would need an app-side label/test hook (maintainer decision, noted
 * in docs/e2e-playwright.md) or an image-decoding dependency.
 */

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

test("receive shows the wallet address, QR, and copy works", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL).origin);
  const publicKey = await createWalletViaUi(page);

  await page.getByRole("link", { name: "Receive" }).click();
  await expect(page).toHaveURL(/\/receive$/);
  await expect(page.getByRole("heading", { name: "Receive on testnet" })).toBeVisible();

  // Full address, exactly the one created and shown in the header short form.
  await expect(page.getByText(publicKey, { exact: true })).toBeVisible();

  // QR code SVG renders (the only inline SVG on this screen).
  const qr = page.locator("main svg");
  await expect(qr).toHaveCount(1);
  await expect(qr).toBeVisible();

  const explorer = page.getByRole("link", { name: /View account/ });
  await expect(explorer).toHaveAttribute(
    "href",
    `https://stellar.expert/explorer/testnet/account/${publicKey}`
  );

  await page.getByRole("button", { name: "Copy address" }).click();
  await expect(page.getByRole("button", { name: "Copied!" })).toBeVisible();
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard).toBe(publicKey);

  await expect(page.getByText(/Only send/)).toBeVisible();
  await expect(page.getByText("Stellar assets")).toBeVisible();
});
