import { expect, test, type Page } from "@playwright/test";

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

async function openSend(page: Page) {
  await page.getByRole("link", { name: "Send" }).click();
  await expect(page).toHaveURL(/\/send$/);
  await expect(page.getByRole("heading", { name: "Send on testnet" })).toBeVisible();
  // Spendable hint proves the mocked account loaded before validating.
  await expect(page.getByText("Spendable: 9998.5")).toBeVisible();
}

test("send validation errors block review", async ({ page, baseURL }) => {
  const horizon = await mockHorizon(page, new URL(baseURL!).origin);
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
  const horizon = await mockHorizon(page, new URL(baseURL!).origin, {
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
  const horizon = await mockHorizon(page, new URL(baseURL!).origin, {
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

test("QR scan degrades cleanly when BarcodeDetector is unavailable", async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  });
  await mockHorizon(page, new URL(baseURL!).origin);
  await createWalletViaUi(page);
  await openSend(page);

  await expect(
    page.getByRole("button", { name: "Scan QR code for destination address" })
  ).toHaveCount(0);
  await expect(
    page.getByText("QR camera scan is not supported in this browser")
  ).toBeVisible();

  // Existing paste path remains untouched.
  await page.getByLabel("Destination address").fill(COUNTERPARTY);
  await expect(page.getByLabel("Destination address")).toHaveValue(COUNTERPARTY);
});

test("QR scan fills destination on 320px mobile without auto-submitting and stops camera tracks", async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.addInitScript((targetAddress) => {
    const state = { trackStopped: false, getUserMediaCalls: 0 };
    (window as unknown as { __qrTestState: typeof state }).__qrTestState = state;

    class MockBarcodeDetector {
      static async getSupportedFormats() {
        return ["qr_code"];
      }
      async detect() {
        return [{ rawValue: `  ${targetAddress}\n` }];
      }
    }
    (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector =
      MockBarcodeDetector;

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          state.getUserMediaCalls += 1;
          return {
            getTracks: () => [
              {
                stop: () => {
                  state.trackStopped = true;
                },
              },
            ],
          };
        },
      },
    });

    Object.defineProperty(HTMLMediaElement.prototype, "readyState", {
      configurable: true,
      get: () => 4,
    });
    Object.defineProperty(HTMLVideoElement.prototype, "videoWidth", {
      configurable: true,
      get: () => 640,
    });
    HTMLMediaElement.prototype.play = async () => {};
  }, COUNTERPARTY);

  const horizon = await mockHorizon(page, new URL(baseURL!).origin);
  await createWalletViaUi(page);
  await openSend(page);

  const scanButton = page.getByRole("button", {
    name: "Scan QR code for destination address",
  });
  await expect(scanButton).toBeVisible();

  // Camera permission is not requested until user taps Scan QR.
  const beforeTap = await page.evaluate(
    () =>
      (window as unknown as { __qrTestState: { getUserMediaCalls: number } })
        .__qrTestState.getUserMediaCalls
  );
  expect(beforeTap).toBe(0);

  // No horizontal overflow at 320px.
  const hasOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth
  );
  expect(hasOverflow).toBe(false);

  await scanButton.click();

  // Destination is filled, modal closes, tracks are stopped, and form does NOT auto-submit.
  await expect(page.getByLabel("Destination address")).toHaveValue(COUNTERPARTY);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Review payment" })).toHaveCount(0);
  expect(horizon.submissions()).toBe(0);

  const afterScan = await page.evaluate(
    () =>
      (
        window as unknown as {
          __qrTestState: { trackStopped: boolean; getUserMediaCalls: number };
        }
      ).__qrTestState
  );
  expect(afterScan.getUserMediaCalls).toBe(1);
  expect(afterScan.trackStopped).toBe(true);
});

test("QR scan shows permission-denied message and keeps paste working", async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => {
    class MockBarcodeDetector {
      static async getSupportedFormats() {
        return ["qr_code"];
      }
      async detect() {
        return [];
      }
    }
    (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector =
      MockBarcodeDetector;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const err = new Error("Permission denied");
          err.name = "NotAllowedError";
          throw err;
        },
      },
    });
  });

  await mockHorizon(page, new URL(baseURL!).origin);
  await createWalletViaUi(page);
  await openSend(page);

  await page
    .getByRole("button", { name: "Scan QR code for destination address" })
    .click();
  await expect(page.getByText(/Camera permission was denied/)).toBeVisible();
  await page.getByRole("button", { name: "Use paste instead" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByLabel("Destination address").fill(COUNTERPARTY);
  await expect(page.getByLabel("Destination address")).toHaveValue(COUNTERPARTY);
});
