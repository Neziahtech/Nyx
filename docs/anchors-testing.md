# Anchor Client Testing Harness

All Stellar anchor clients (`lib/anchors/`) must be tested **fully offline** in Vitest without hitting live anchors, testnet endpoints, or credentialed partner sandboxes.

## Quick start

Use `createMockAnchor()` from `tests/helpers/mock-anchor.ts` and inject `mock.fetch` into the anchor client under test:

```ts
import { beforeEach, describe, expect, it } from "vitest";
import {
  MOCK_ANCHOR_ORIGIN,
  MOCK_SYNTHETIC_JWT,
  MALFORMED_JSON_RESPONSE,
} from "./fixtures/anchors";
import { createMockAnchor, type MockAnchorServer } from "./helpers/mock-anchor";

describe("my anchor client", () => {
  let mock: MockAnchorServer;

  beforeEach(() => {
    mock = createMockAnchor();
  });

  it("handles happy-path requests", async () => {
    const res = await mock.fetch(`${MOCK_ANCHOR_ORIGIN}/sep24/info`);
    expect(res.ok).toBe(true);
  });

  it("handles malformed JSON", async () => {
    mock.overrideRaw("GET", "/sep24/info", MALFORMED_JSON_RESPONSE);
    const res = await mock.fetch(`${MOCK_ANCHOR_ORIGIN}/sep24/info`);
    await expect(res.json()).rejects.toThrow();
  });
});
```

## Capabilities

- **Method + path routing**: Default routes are pre-wired for SEP-1 (`/.well-known/stellar.toml`), SEP-10 (`/auth`), SEP-24 (`/sep24/*`), SEP-6 (`/sep6/*`), and SEP-38 (`/sep38/*`). Unknown routes return `404`.
- **Per-test overrides**: Call `mock.override(method, path, responseOrHandler)` or `mock.overrideRaw(method, path, rawFixture)`. Call `mock.reset()` to restore defaults and clear recorded requests.
- **Latency & error injection**: Pass `delayMs` on a route (or `defaultDelayMs` in `createMockAnchor`) to test timeouts with `AbortSignal`, or call `mock.failWithNetworkError(method, path)` to simulate transport failures.
- **Redacted request recording**: `mock.getRequests({ method, path })` records outgoing requests with `authorization` / `proxy-authorization` headers, URL query parameter values, `query` values, and request `body` replaced by `[REDACTED]`. Use `mock.assertAuthorizationHeader(req, "Bearer")` to assert that a SEP-10 JWT was sent without ever printing token values in test output.

## Fixture layout (`tests/fixtures/anchors/`)

| File | Models |
| --- | --- |
| `constants.ts` | Reserved `.test` domains (`anchor.example.test`), testnet passphrase, synthetic public keys, synthetic unsigned JWT placeholder |
| `stellar-toml.ts` | SEP-0001 valid TOML, passphrase mismatch, missing `TRANSFER_SERVER_SEP0024`, duplicate `[[CURRENCIES]]` |
| `sep10.ts` | SEP-0010 valid challenge, wrong signing key, expired timebounds, token response, error payload |
| `sep24.ts` | SEP-0024 `/info`, interactive deposit/withdraw, full status union (`SEP24_STATUS_VALUES`), error payloads |
| `sep6.ts` | SEP-0006 `/info`, deposit/withdraw instructions, error payloads |
| `sep38.ts` | SEP-0038 `/price` and `/quote` — explicitly labelled `draft-indicative` (`indicative: true`) so tests never treat them as firm quotes |
| `malformed.ts` | Truncated JSON, HTML error page, plain-text response, and empty `200` body |

## Fixture safety rules

1. **No real credentials or JWTs**: Never commit real tokens, API keys, or Stellar secret keys (`S...`).
2. **No real partner endpoints or mainnet**: Only use RFC 2606 reserved domains (`.test`, `.example`) and the Stellar Testnet passphrase (`Test SDF Network ; September 2015`).
3. **No personal data (PII)**: Any future SEP-12 KYC fixtures must use clearly synthetic placeholders only.
4. **Prevent fixture drift**: Every fixture must cite the SEP number and section it models in a JSDoc or file comment.

## Extending the harness

1. Add new synthetic payloads to the appropriate module under `tests/fixtures/anchors/` and re-export them from `tests/fixtures/anchors/index.ts`.
2. If the endpoint is part of the default happy path, register it in `buildDefaultRoutes()` inside `tests/helpers/mock-anchor.ts`.
3. Add or update assertions in `tests/mock-anchor.test.ts` to cover the new route or failure shape.
