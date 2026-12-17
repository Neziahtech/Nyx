import { defineConfig } from "@playwright/test";

/**
 * Playwright configuration for the Nyx core-wallet E2E harness (issue #81).
 *
 * `@playwright/test` 1.66.0 is an exact-pinned devDependency, maintainer-
 * approved on PR #180 (Chromium only; no CI workflow change in that PR —
 * the CI route is a maintainer step after merge). See
 * docs/e2e-playwright.md.
 *
 * The default run is fully offline apart from localhost: every spec routes
 * Horizon (and any other external origin) through deterministic fixtures in
 * e2e/fixtures/horizon.ts, so no live testnet, Friendbot, or real funds or
 * secrets are involved.
 */

// A maintainer-approved local run serves the app itself. Setting
// PLAYWRIGHT_BASE_URL points the suite at an already-running server (for
// example a preview deployment) and disables the managed web server; the
// Horizon fixtures still intercept all Stellar traffic either way.
const externalBaseUrl = process.env.PLAYWRIGHT_BASE_URL;
const baseURL = externalBaseUrl ?? "http://127.0.0.1:3000";

const config = defineConfig({
  testDir: "./e2e",
  // Wallet creation/unlock runs 600k PBKDF2 iterations in the browser, so
  // give each spec generous-but-bounded time instead of fixed sleeps.
  timeout: 60_000,
  expect: {
    // Web-first assertions poll until this budget; never sleep in specs.
    timeout: 10_000,
  },
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  // One CI retry surfaces flake in the report without hiding it locally;
  // a spec that needs the retry is a bug to fix, not a pass to accept.
  retries: process.env.CI ? 1 : 0,
  workers: 2,
  reporter: [["list"], ["html", { open: "never" }]],
  outputDir: "test-results",
  use: {
    baseURL,
    // Failure artefacts: trace + screenshot are kept for failed specs only,
    // so a green run stays clean and a red run is debuggable offline with
    // `npx playwright show-trace <path-to-trace.zip>`.
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
    // Deterministic rendering: fixed viewport/locale/timezone so dates in
    // history rows and responsive nav do not vary between machines.
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    timezoneId: "UTC",
  },
  projects: [
    {
      // Chromium only (issue #81 scope, maintainer-approved).
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  webServer: externalBaseUrl
    ? undefined
    : {
        // NEXT_PUBLIC_STELLAR_NETWORK is required at startup (lib/env.ts)
        // and is inlined by Next, so it must be set before the build.
        // A production server (not `next dev`) keeps runs deterministic:
        // no dev overlay, no on-demand route compilation racing clicks
        // before hydration. Traffic itself is mocked, so nothing leaves
        // localhost.
        command:
          "NEXT_PUBLIC_STELLAR_NETWORK=testnet npm run build && NEXT_PUBLIC_STELLAR_NETWORK=testnet npm run start -- --hostname 127.0.0.1 --port 3000",
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 240_000,
      },
});

export default config;
