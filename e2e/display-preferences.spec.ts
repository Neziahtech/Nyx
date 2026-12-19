import { expect, test } from "@playwright/test";

import { mockHorizon } from "./fixtures/horizon";
import { createWalletViaUi, unlockViaUi } from "./helpers/wallet";

/**
 * Display preferences (issue #147): every text-size/density combination
 * on dashboard and send at 320px, with screenshots for the PR. Compact
 * must keep touch targets at 44px or more, and large + comfortable must
 * not scroll sideways or clip primary actions.
 */

const COMBINATIONS = [
  { textSize: "default", density: "comfortable" },
  { textSize: "default", density: "compact" },
  { textSize: "large", density: "comfortable" },
  { textSize: "large", density: "compact" },
] as const;

test("display preferences matrix at 320px", async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await mockHorizon(page, new URL(baseURL!).origin, { account: "funded" });
  await createWalletViaUi(page);

  for (const combo of COMBINATIONS) {
    await page.evaluate((prefs) => {
      window.localStorage.setItem(
        "nyx.display-preferences.v1",
        JSON.stringify({ version: 1, ...prefs })
      );
    }, combo);

    for (const screen of [
      { path: "/", name: "dashboard" },
      { path: "/send", name: "send" },
    ]) {
      // A full reload locks the wallet (session is memory-only), so
      // unlock first, then move client-side to the target screen.
      await page.goto("/");
      await expect(
        page.getByRole("heading", { name: /Unlock your wallet|Balance/ })
      ).toBeVisible();
      if (
        await page
          .getByRole("heading", { name: "Unlock your wallet" })
          .isVisible()
          .catch(() => false)
      ) {
        await unlockViaUi(page);
      }
      if (screen.path !== "/") {
        await page.evaluate(() => {
          const links = Array.from(
            document.querySelectorAll<HTMLAnchorElement>('a[href="/send"]')
          );
          const visible = links.find((a) => a.getBoundingClientRect().width > 0);
          visible?.click();
        });
        await expect(page).toHaveURL(/\/send$/);
      }
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.textSize))
        .toBe(combo.textSize);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.density))
        .toBe(combo.density);

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      expect(
        overflow,
        `${screen.name} ${combo.textSize}/${combo.density}`
      ).toBeLessThanOrEqual(0);

      if (combo.density === "compact") {
        const smallTargets = await page.evaluate(() => {
          const els = Array.from(
            document.querySelectorAll<HTMLElement>(
              "button, input, select, textarea, a[href]"
            )
          ).filter((el) => {
            const rect = el.getBoundingClientRect();
            const style = window.getComputedStyle(el);
            return (
              rect.width > 0 &&
              rect.height > 0 &&
              style.visibility !== "hidden" &&
              style.display !== "none" &&
              !(el as HTMLInputElement).disabled &&
              // Radio/checkbox inputs sit inside a 44px label row, which
              // is the actual touch target.
              !["radio", "checkbox"].includes((el as HTMLInputElement).type ?? "")
            );
          });
          return els
            .map((el) => ({
              label: (el.textContent ?? el.tagName).trim().slice(0, 40),
              height: Math.round(el.getBoundingClientRect().height),
            }))
            .filter((t) => t.height < 44);
        });
        expect(smallTargets, `${screen.name} compact targets under 44px`).toEqual([]);
      }

      await page.screenshot({
        path: `docs/screenshots/display-${screen.name}-${combo.textSize}-${combo.density}.png`,
        fullPage: true,
      });
    }
  }
});
