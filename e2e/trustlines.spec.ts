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
 *
 * Locators are scoped to their card <section> and use exact names: the
 * page also carries the asset-search card (whose label starts with
 * "Asset code…") and the limits dashboard (which repeats asset codes,
 * issuers, and balances), so unscoped substring locators are ambiguous
 * under Playwright strict mode.
 */

function cardSection(page, heading) {
  return page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: heading, exact: true }) });
}

function existingTrustlines(page) {
  return cardSection(page, "Existing trustlines");
}

function addTrustlineCard(page) {
  return cardSection(page, "Add a trustline");
}

async function openTrustlines(page) {
  await page.getByRole("link", { name: "Trustlines", exact: true }).click();
  await expect(page).toHaveURL(/\/trustlines$/);
  await expect(
    page.getByRole("heading", { name: "Existing trustlines", exact: true })
  ).toBeVisible();
}

test("existing trustline lists code, full issuer, and balance", async ({
  page,
  baseURL,
}) => {
  await mockHorizon(page, new URL(baseURL).origin, { account: "funded" });
  await createWalletViaUi(page);
  await openTrustlines(page);

  const existing = existingTrustlines(page);
  await expect(existing.getByText("TEST", { exact: true })).toBeVisible();
  await expect(existing.getByText(TEST_ISSUER, { exact: true })).toBeVisible();
  await expect(existing.getByText("25.5000000", { exact: true })).toBeVisible();
  // Non-zero balance cannot be removed.
  await expect(existing.getByText("balance > 0", { exact: true })).toBeVisible();
  await expect(existing.getByRole("button", { name: "Remove", exact: true })).toHaveCount(
    0
  );
  await expect(existing.getByText(/Each trustline reserves 0\.5 XLM/)).toBeVisible();
});

test("no trustlines shows the empty state", async ({ page, baseURL }) => {
  await mockHorizon(page, new URL(baseURL).origin, {
    account: "native-only",
  });
  await createWalletViaUi(page);
  await openTrustlines(page);

  await expect(
    existingTrustlines(page).getByText("This account trusts no custom assets yet.", {
      exact: true,
    })
  ).toBeVisible();
});

test("add trustline validation, then mocked success", async ({ page, baseURL }) => {
  const horizon = await mockHorizon(page, new URL(baseURL).origin, {
    account: "native-only",
    submit: "success",
  });
  await createWalletViaUi(page);
  await openTrustlines(page);
  await expect(
    page.getByRole("heading", { name: "Add a trustline", exact: true })
  ).toBeVisible();

  const add = addTrustlineCard(page);
  // Exact labels: the search card's "Asset code, CODE:ISSUER, or issuer
  // address" label would also match a substring "Asset code" lookup.
  await add.getByLabel("Asset code", { exact: true }).fill("BAD CODE!");
  await add.getByLabel("Issuer address", { exact: true }).fill("G123");
  await add.getByRole("button", { name: "Add trustline", exact: true }).click();
  await expect(
    add.getByText("Asset code must be 1-12 alphanumeric characters.", { exact: true })
  ).toBeVisible();
  await expect(
    add.getByText("Issuer must be a valid Stellar account address (G…).", {
      exact: true,
    })
  ).toBeVisible();
  expect(horizon.submissions()).toBe(0);

  await add.getByLabel("Asset code", { exact: true }).fill("NEW");
  await add.getByLabel("Issuer address", { exact: true }).fill(COUNTERPARTY);
  await add.getByRole("button", { name: "Add trustline", exact: true }).click();

  await expect(
    add.getByText(`Trustline added. Tx: ${SUBMITTED_TX_HASH.slice(0, 16)}…`, {
      exact: true,
    })
  ).toBeVisible();
  await expect(add.getByLabel("Asset code", { exact: true })).toHaveValue("");
  await expect(add.getByLabel("Issuer address", { exact: true })).toHaveValue("");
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

  const existing = existingTrustlines(page);
  await expect(existing.getByText("0.0000000", { exact: true })).toBeVisible();
  await existing.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(existing.getByText("Remove for good?", { exact: true })).toBeVisible();
  expect(horizon.submissions()).toBe(0);

  await existing.getByRole("button", { name: "Confirm", exact: true }).click();
  // The result banner renders in the add-trustline card.
  await expect(
    addTrustlineCard(page).getByText(
      `Trustline removed. Tx: ${SUBMITTED_TX_HASH.slice(0, 16)}…`,
      { exact: true }
    )
  ).toBeVisible();
  expect(horizon.submissions()).toBe(1);
});
