/**
 * Nyx Next.js configuration.
 *
 * Note: Next 14 loads config only from `next.config.js`/`.mjs`, so this file
 * stays JavaScript even though the app itself is strict TypeScript.
 *
 * The app runs against Horizon over HTTPS and holds only an encrypted
 * keystore blob in localStorage, so the production CSP is strict: no
 * remote scripts, no frames, no form targets. `connect-src` is the one
 * deliberate exception: SEP-0002 federation resolves `name*domain` by
 * fetching that domain's stellar.toml and federation server, which are
 * arbitrary HTTPS origins by design, so connect-src allows https: while
 * script-src stays locked to 'self'. See docs/security.md (federation
 * threat notes) for the tradeoff.
 *
 * 'unsafe-inline' for scripts and styles is required by Next.js itself: it
 * injects inline bootstrap scripts and optimizes Tailwind's single
 * stylesheet into inline form. There is no dangerouslySetInnerHTML anywhere
 * in the app, so inline-script capability is the residual risk rather than
 * app-generated markup.
 *
 * A per-request nonce would remove 'unsafe-inline', but every route here is
 * prerendered at build time; a build-time nonce baked into the static HTML
 * will not match the per-request header, which blocks the bundle and renders
 * a blank page. That upgrade needs dynamic rendering first — tracked in
 * docs/security.md rather than half-done here.
 *
 * In development 'unsafe-eval' is added because the Next dev server
 * evaluates scripts at runtime for HMR; without it the dev experience breaks.
 */

const IS_PROD = process.env.NODE_ENV === "production";

/** Origins the client is allowed to fetch from. */
const CONNECT_SRC = [
  "'self'",
  // Horizon + Friendbot, both networks so a mainnet deploy needs no CSP edit.
  "https://horizon-testnet.stellar.org",
  "https://horizon.stellar.org",
  "https://friendbot.stellar.org",
  // SEP-0002 federation: stellar.toml and federation servers live on
  // arbitrary user-entered domains, HTTPS only. The resolver binds every
  // answer to the exact domain typed (no cross-host or http redirects).
  "https:",
].join(" ");

const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${IS_PROD ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  `connect-src ${CONNECT_SRC}`,
  "manifest-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

/**
 * Applied to every response. The CSP is the control docs/security.md leans on
 * for XSS; the rest is baseline hygiene that costs nothing. These are also
 * applied by the Netlify Next.js runtime — if this site is ever switched to a
 * static export, move them to host-level headers and verify on the deployed
 * document, because `headers()` does not run for `output: "export"`.
 */
const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains; preload",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  {
    key: "Permissions-Policy",
    // Allow camera on same-origin pages so /send QR scanning works (including
    // after client-side navigation from /); third-party frames stay blocked.
    value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
  },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  { key: "X-Frame-Options", value: "DENY" },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Do not advertise the framework version.
  poweredByHeader: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
