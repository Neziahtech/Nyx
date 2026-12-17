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
 * Trustline list, add validation, mocked add/remove
 * (components/TrustlineManager.tsx). Submissions are intercepted by the
 * Horizon fixture; the account fixture is static, so after a mocked
 * add/remove the list re-renders from the same fixture data — the result
 * banner and submission count are the assertions, not list mutation.
 */

async function openTrustlines(page) {
  await page.getByRole("link", { name: "Trustlines" }).click();
  await expect(page).toHaveURL(/\/trustlines$/);
  await expect(page.getByRole("heading", { name: "Existing trustlines" })).toBeVisible();
}

test("existing trustline lists code, full issuer, and balance", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL).origin, { account: "funded" });
  await createWalletViaUi(page);
  await openTrustlines(page);

  await expect(page.getByText("TEST", { exact: true })).toBeVisible();
  await expect(page.getByText(TEST_ISSUER)).toBeVisible();
  await expect(page.getByText("25.5000000")).toBeVisible();
  // Non-zero balance cannot be removed.
  await expect(page.getByText("balance > 0")).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove" })).toHaveCount(0);
  await expect(page.getByText(/Each trustline reserves 0\.5 XLM/)).toBeVisible();
});

test("no trustlines shows the empty state", async ({ page, baseURL }) => {
  await mockHorizon(page, new URL(baseURL).origin, {
    account: "native-only",
  });
  await createWalletViaUi(page);
  await openTrustlines(page);

  await expect(page.getByText("This account trusts no custom assets yet.")).toBeVisible();
});

test("add trustline validation, then mocked success", async ({ page, baseURL }) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    account: "native-only",
    submit: "success",
  });
  await createWalletViaUi(page);
  await openTrustlines(page);
  await expect(page.getByRole("heading", { name: "Add a trustline" })).toBeVisible();

  await page.getByLabel("Asset code").fill("BAD CODE!");
  await page.getByLabel("Issuer address").fill("G123");
  await page.getByRole("button", { name: "Add trustline" }).click();
  await expect(
    page.getByText("Asset code must be 1-12 alphanumeric characters.")
  ).toBeVisible();
  await expect(
    page.getByText("Issuer must be a valid Stellar account address (G…).")
  ).toBeVisible();
  expect(horizon.submissions()).toBe(0);

  await page.getByLabel("Asset code").fill("NEW");
  await page.getByLabel("Issuer address").fill(COUNTERPARTY);
  await page.getByRole("button", { name: "Add trustline" }).click();

  await expect(
    page.getByText(`Trustline added. Tx: ${SUBMITTED_TX_HASH.slice(0, 16)}…`)
  ).toBeVisible();
  await expect(page.getByLabel("Asset code")).toHaveValue("");
  await expect(page.getByLabel("Issuer address")).toHaveValue("");
  expect(horizon.submissions()).toBe(1);
  expect(horizon.unexpectedHorizon).toEqual([]);
});

test("zero-balance trustline can be removed after confirmation", async ({
  page,
  baseURL,
}) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    account: "zero-trustline",
    submit: "success",
  });
  await createWalletViaUi(page);
  await openTrustlines(page);

  await expect(page.getByText("0.0000000")).toBeVisible();
  await page.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("Remove for good?")).toBeVisible();
  expect(horizon.submissions()).toBe(0);

  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(
    page.getByText(`Trustline removed. Tx: ${SUBMITTED_TX_HASH.slice(0, 16)}…`)
  ).toBeVisible();
  expect(horizon.submissions()).toBe(1);
});
