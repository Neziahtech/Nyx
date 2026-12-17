/**
 * Playwright configuration for the Nyx core-wallet E2E harness (issue #81).
 *
 * APPROVAL GATE: `@playwright/test` is intentionally NOT a devDependency yet.
 * Adding it (and any CI workflow) is maintainer-only, and no maintainer
 * approval is recorded on #81, so this file must not import the package.
 * It is a plain object export, which Playwright accepts as a config; once a
 * maintainer approves and installs `@playwright/test`, this can optionally
 * switch to `defineConfig`/`devices` from the package for typed config.
 * See docs/e2e-playwright.md for the full gate and local-run steps.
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

const config = {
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
  workers: process.env.CI ? 2 : undefined,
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
      // Chromium only for now (issue #81 scope). `browserName` is used
      // instead of `devices["Desktop Chrome"]` because that helper lives
      // in the not-yet-approved @playwright/test package.
      name: "chromium",
      use: { browserName: "chromium" },
    },
  ],
  webServer: externalBaseUrl
    ? undefined
    : {
        // NEXT_PUBLIC_STELLAR_NETWORK is required at startup (lib/env.ts)
        // and is inlined by Next, so it must be set before `next dev`.
        // testnet keeps Friendbot/explorer links in their testnet shape;
        // the traffic itself is mocked, so nothing leaves localhost.
        command:
          "NEXT_PUBLIC_STELLAR_NETWORK=testnet npm run dev -- --hostname 127.0.0.1 --port 3000",
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
      },
};

export default config;
