// @ts-nocheck -- remove once a maintainer approves and installs
// @playwright/test (issue #81 approval gate). See docs/e2e-playwright.md.
import { expect, test } from "@playwright/test";

import {
  COUNTERPARTY,
  SUBMITTED_TX_HASH,
  TEST_ISSUER,
  mockHorizon,
} from "./fixtures/horizon";
import { createWalletViaUi } from "./helpers/wallet";

/**
 * Send validation, review, and mocked submission (components/SendForm.tsx).
 * Fixture account: 10,000 XLM total, 9,998.5 spendable after reserves,
 * 25.5 TEST. Submission is intercepted by the Horizon fixture; the signed
 * throwaway transaction never leaves the browser.
 */

async function openSend(page) {
  await page.getByRole("link", { name: "Send" }).click();
  await expect(page).toHaveURL(/\/send$/);
  await expect(page.getByRole("heading", { name: "Send on testnet" })).toBeVisible();
  // Spendable hint proves the mocked account loaded before validating.
  await expect(page.getByText("Spendable: 9998.5")).toBeVisible();
}

test("send validation errors block review", async ({ page, baseURL }) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin);
  await createWalletViaUi(page);
  await openSend(page);

  // Bad destination + 8-decimal amount + 29-byte memo: all reported at once.
  await page.getByLabel("Destination address").fill("g-not-an-address");
  await page.getByLabel("Amount").fill("1.12345678");
  await page.getByLabel("Memo (optional)").fill("x".repeat(29));
  await page.getByRole("button", { name: "Review payment" }).click();

  await expect(
    page.getByText(
      // Exact current SendForm string (components/SendForm.tsx), including
      // the federated-address alternative.
      "Enter a valid Stellar account address (starts with G, 56 characters), or a federated name*domain address."
    )
  ).toBeVisible();
  await expect(
    page.getByText("Enter a positive amount with at most 7 decimal places.")
  ).toBeVisible();
  await expect(page.getByText("Memo must be at most 28 bytes.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review payment" })).toHaveCount(0);

  // Zero amount is not a payment.
  await page.getByLabel("Destination address").fill(COUNTERPARTY);
  await page.getByLabel("Memo (optional)").fill("");
  await page.getByLabel("Amount").fill("0");
  await page.getByRole("button", { name: "Review payment" }).click();
  await expect(
    page.getByText("Enter a positive amount with at most 7 decimal places.")
  ).toBeVisible();

  // Above spendable (but below total) names the spendable amount.
  await page.getByLabel("Amount").fill("9999");
  await page.getByRole("button", { name: "Review payment" }).click();
  await expect(
    page.getByText("Amount exceeds your spendable balance (9998.5 after reserves).")
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Review payment" })).toHaveCount(0);

  expect(horizon.submissions()).toBe(0);
});

test("review shows fee, back keeps the form, confirm submits (mocked)", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    submit: "success",
  });
  await createWalletViaUi(page);
  await openSend(page);

  await page.getByLabel("Destination address").fill(COUNTERPARTY);
  await page.getByLabel("Amount").fill("25");
  await page.getByLabel("Memo (optional)").fill("hello nyx");
  await page.getByRole("button", { name: "Review payment" }).click();

  await expect(page.getByRole("heading", { name: "Review payment" })).toBeVisible();
  await expect(page.getByText(COUNTERPARTY)).toBeVisible();
  await expect(page.getByText("XLM (lumens)")).toBeVisible();
  await expect(page.getByText("25", { exact: true })).toBeVisible();
  await expect(page.getByText("hello nyx")).toBeVisible();
  // Fixture fee_stats: 100 stroops base fee for one operation.
  await expect(page.getByText("0.0000100 XLM")).toBeVisible();
  expect(horizon.submissions()).toBe(0);

  // Nothing is signed until confirm; Back returns with the form intact.
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByLabel("Destination address")).toHaveValue(COUNTERPARTY);
  await expect(page.getByLabel("Amount")).toHaveValue("25");
  await expect(page.getByLabel("Memo (optional)")).toHaveValue("hello nyx");

  await page.getByRole("button", { name: "Review payment" }).click();
  await page.getByRole("button", { name: "Confirm and send on testnet" }).click();

  await expect(page.getByRole("heading", { name: "Payment sent" })).toBeVisible();
  await expect(page.getByText(SUBMITTED_TX_HASH)).toBeVisible();
  await expect(page.getByRole("link", { name: /View in explorer/ })).toHaveAttribute(
    "href",
    `https://stellar.expert/explorer/testnet/tx/${SUBMITTED_TX_HASH}`
  );
  expect(horizon.submissions()).toBe(1);
  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("Horizon op_no_trust_line is explained, not shown raw", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    submit: "no-trustline",
  });
  await createWalletViaUi(page);
  await openSend(page);

  await page.getByLabel("Destination address").fill(COUNTERPARTY);
  await page.getByLabel("Asset").selectOption(`TEST:${TEST_ISSUER}`);
  await expect(page.getByText("Spendable: 25.5000000")).toBeVisible();
  await page.getByLabel("Amount").fill("1");
  await page.getByRole("button", { name: "Review payment" }).click();
  await page.getByRole("button", { name: "Confirm and send on testnet" }).click();

  await expect(
    page.getByText(
      "The recipient does not have a trustline for this asset. Ask them to add a trustline for it first, then send again."
    )
  ).toBeVisible();
  // Still on review so the user can correct and retry; exactly one submit.
  await expect(page.getByRole("heading", { name: "Review payment" })).toBeVisible();
  expect(horizon.submissions()).toBe(1);
});
