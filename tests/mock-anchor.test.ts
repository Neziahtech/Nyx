import { beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_JSON_BODY_RESPONSE,
  MALFORMED_JSON_RESPONSE,
  MOCK_ANCHOR_ORIGIN,
  MOCK_ASSET_ISSUER,
  MOCK_CLIENT_ACCOUNT,
  MOCK_ENDPOINTS,
  MOCK_SIGNING_KEY,
  MOCK_SYNTHETIC_JWT,
  MOCK_WRONG_SIGNING_KEY,
  SEP10_CHALLENGE_EXPIRED_TIMEBOUNDS,
  SEP10_CHALLENGE_VALID,
  SEP10_CHALLENGE_WRONG_SIGNING_KEY,
  SEP10_ERROR_INVALID_SIGNATURE,
  SEP24_ERROR_PAYLOADS,
  SEP24_INFO_VALID,
  SEP24_INTERACTIVE_DEPOSIT_VALID,
  SEP24_STATUS_PAYLOADS,
  SEP24_STATUS_VALUES,
  SEP38_INDICATIVE_PRICE_DRAFT,
  SEP38_INDICATIVE_QUOTE_DRAFT,
  SEP6_DEPOSIT_INSTRUCTIONS,
  SEP6_ERROR_PAYLOADS,
  SEP6_INFO_VALID,
  SEP6_WITHDRAW_INSTRUCTIONS,
  STELLAR_TOML_DUPLICATE_CURRENCY,
  STELLAR_TOML_MISSING_SEP24,
  STELLAR_TOML_PASSPHRASE_MISMATCH,
  STELLAR_TOML_VALID,
  TESTNET_PASSPHRASE,
  WRONG_CONTENT_TYPE_HTML_RESPONSE,
  WRONG_CONTENT_TYPE_PLAIN_RESPONSE,
} from "./fixtures/anchors";
import { createMockAnchor, type MockAnchorServer } from "./helpers/mock-anchor";

/**
 * Minimal stub anchor client interface used to demonstrate how future
 * `lib/anchors/` clients consume the offline mock anchor harness.
 */
interface StubAnchorClient {
  fetchToml(): Promise<string>;
  getSep10Challenge(account: string): Promise<{
    transaction: string;
    network_passphrase: string;
  }>;
  startSep24Deposit(
    assetCode: string,
    jwt: string,
  ): Promise<{ id: string; url: string }>;
  getSep24Status(id: string, jwt: string): Promise<{ status: string }>;
}

function createStubAnchorClient(
  origin: string,
  fetchImpl: typeof globalThis.fetch,
): StubAnchorClient {
  return {
    async fetchToml() {
      const res = await fetchImpl(`${origin}/.well-known/stellar.toml`);
      if (!res.ok) throw new Error(`TOML fetch failed: ${res.status}`);
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.includes("text/plain")) {
        throw new Error(`Unexpected TOML content-type: ${contentType}`);
      }
      const text = await res.text();
      if (!text.includes(`NETWORK_PASSPHRASE="${TESTNET_PASSPHRASE}"`)) {
        throw new Error("Network passphrase mismatch");
      }
      return text;
    },

    async getSep10Challenge(account: string) {
      const res = await fetchImpl(
        `${origin}/auth?account=${encodeURIComponent(account)}`,
      );
      if (!res.ok) throw new Error(`SEP-10 challenge failed: ${res.status}`);
      return (await res.json()) as {
        transaction: string;
        network_passphrase: string;
      };
    },

    async startSep24Deposit(assetCode: string, jwt: string) {
      const res = await fetchImpl(
        `${origin}/sep24/transactions/deposit/interactive`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${jwt}`,
          },
          body: JSON.stringify({ asset_code: assetCode }),
        },
      );
      if (!res.ok) throw new Error(`SEP-24 deposit failed: ${res.status}`);
      return (await res.json()) as { id: string; url: string };
    },

    async getSep24Status(id: string, jwt: string) {
      const res = await fetchImpl(
        `${origin}/sep24/transaction?id=${encodeURIComponent(id)}`,
        {
          headers: {
            authorization: `Bearer ${jwt}`,
          },
        },
      );
      if (!res.ok) throw new Error(`SEP-24 status failed: ${res.status}`);
      const data = (await res.json()) as { transaction: { status: string } };
      return { status: data.transaction.status };
    },
  };
}

describe("MockAnchorServer harness", () => {
  let mock: MockAnchorServer;

  beforeEach(() => {
    mock = createMockAnchor();
  });

  it("routes default SEP-1, SEP-10, SEP-24, SEP-6, and SEP-38 endpoints offline", async () => {
    const tomlRes = await mock.fetch(MOCK_ENDPOINTS.toml);
    expect(tomlRes.status).toBe(200);
    expect(await tomlRes.text()).toBe(STELLAR_TOML_VALID);

    const challengeRes = await mock.fetch(
      `${MOCK_ENDPOINTS.sep10}?account=${MOCK_CLIENT_ACCOUNT}`,
    );
    expect(challengeRes.status).toBe(200);
    expect(await challengeRes.json()).toEqual(SEP10_CHALLENGE_VALID);

    const sep24InfoRes = await mock.fetch(`${MOCK_ENDPOINTS.sep24}/info`);
    expect(await sep24InfoRes.json()).toEqual(SEP24_INFO_VALID);

    const sep6InfoRes = await mock.fetch(`${MOCK_ENDPOINTS.sep6}/info`);
    expect(await sep6InfoRes.json()).toEqual(SEP6_INFO_VALID);

    const sep6DepRes = await mock.fetch(`${MOCK_ENDPOINTS.sep6}/deposit`);
    expect(await sep6DepRes.json()).toEqual(SEP6_DEPOSIT_INSTRUCTIONS);

    const sep6WdrRes = await mock.fetch(`${MOCK_ENDPOINTS.sep6}/withdraw`);
    expect(await sep6WdrRes.json()).toEqual(SEP6_WITHDRAW_INSTRUCTIONS);

    const sep38PriceRes = await mock.fetch(`${MOCK_ENDPOINTS.sep38}/price`);
    expect(await sep38PriceRes.json()).toEqual(SEP38_INDICATIVE_PRICE_DRAFT);

    const sep38QuoteRes = await mock.fetch(`${MOCK_ENDPOINTS.sep38}/quote`, {
      method: "POST",
    });
    expect(sep38QuoteRes.status).toBe(201);
    expect(await sep38QuoteRes.json()).toEqual(SEP38_INDICATIVE_QUOTE_DRAFT);
  });

  it("returns 404 for unknown routes or mismatched HTTP methods", async () => {
    const unknownRes = await mock.fetch(`${MOCK_ANCHOR_ORIGIN}/does-not-exist`);
    expect(unknownRes.status).toBe(404);

    const wrongMethodRes = await mock.fetch(`${MOCK_ENDPOINTS.sep24}/info`, {
      method: "POST",
    });
    expect(wrongMethodRes.status).toBe(404);
  });

  it("supports per-test route overrides and reset()", async () => {
    mock.override("GET", "/.well-known/stellar.toml", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: STELLAR_TOML_MISSING_SEP24,
    });

    const overridden = await mock.fetch(MOCK_ENDPOINTS.toml);
    expect(await overridden.text()).toBe(STELLAR_TOML_MISSING_SEP24);

    mock.reset();

    const restored = await mock.fetch(MOCK_ENDPOINTS.toml);
    expect(await restored.text()).toBe(STELLAR_TOML_VALID);
    expect(mock.getRequests()).toHaveLength(1);
  });

  it("injects latency and respects AbortSignal", async () => {
    mock.override("GET", "/sep24/info", {
      status: 200,
      body: SEP24_INFO_VALID,
      delayMs: 200,
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 15);

    await expect(
      mock.fetch(`${MOCK_ENDPOINTS.sep24}/info`, { signal: controller.signal }),
    ).rejects.toThrow(/aborted/i);
  });

  it("injects network errors and HTTP error payloads", async () => {
    mock.failWithNetworkError("GET", "/auth", "ECONNRESET synthetic");
    await expect(mock.fetch(MOCK_ENDPOINTS.sep10)).rejects.toThrow(
      "ECONNRESET synthetic",
    );

    mock.override("POST", "/auth", {
      status: 400,
      body: SEP10_ERROR_INVALID_SIGNATURE,
    });
    const badAuth = await mock.fetch(MOCK_ENDPOINTS.sep10, { method: "POST" });
    expect(badAuth.status).toBe(400);
    expect(await badAuth.json()).toEqual(SEP10_ERROR_INVALID_SIGNATURE);

    mock.override("GET", "/sep6/deposit", {
      status: 403,
      body: SEP6_ERROR_PAYLOADS.customerInfoNeeded,
    });
    const kycNeeded = await mock.fetch(`${MOCK_ENDPOINTS.sep6}/deposit`);
    expect(kycNeeded.status).toBe(403);
    expect(await kycNeeded.json()).toEqual(
      SEP6_ERROR_PAYLOADS.customerInfoNeeded,
    );
  });

  it("supports malformed JSON and wrong Content-Type first-class fixtures", async () => {
    mock.overrideRaw("GET", "/sep24/info", MALFORMED_JSON_RESPONSE);
    const malformed = await mock.fetch(`${MOCK_ENDPOINTS.sep24}/info`);
    expect(malformed.status).toBe(200);
    await expect(malformed.json()).rejects.toThrow();

    mock.overrideRaw(
      "GET",
      "/.well-known/stellar.toml",
      WRONG_CONTENT_TYPE_HTML_RESPONSE,
    );
    const htmlRes = await mock.fetch(MOCK_ENDPOINTS.toml);
    expect(htmlRes.headers.get("content-type")).toContain("text/html");

    mock.overrideRaw("GET", "/sep6/info", WRONG_CONTENT_TYPE_PLAIN_RESPONSE);
    const plainRes = await mock.fetch(`${MOCK_ENDPOINTS.sep6}/info`);
    expect(plainRes.headers.get("content-type")).toContain("text/plain");

    mock.overrideRaw("GET", "/sep24/transaction", EMPTY_JSON_BODY_RESPONSE);
    const emptyRes = await mock.fetch(`${MOCK_ENDPOINTS.sep24}/transaction`);
    expect(await emptyRes.text()).toBe("");
  });

  it("records Authorization header presence and redacts headers, URL query, query map, and body", async () => {
    const rawSecretBody = JSON.stringify({
      asset_code: "USDTEST",
      signed_xdr: "SYNTHETIC_SENSITIVE_BODY_VALUE",
    });
    await mock.fetch(
      `${MOCK_ENDPOINTS.sep24}/transactions/deposit/interactive?token=SENSITIVE_QUERY_TOKEN`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${MOCK_SYNTHETIC_JWT}`,
          "x-custom-trace": "trace-123",
        },
        body: rawSecretBody,
      },
    );

    const [recorded] = mock.getRequests({
      method: "POST",
      path: "/sep24/transactions/deposit/interactive",
    });

    expect(recorded).toBeDefined();
    expect(recorded.hasAuthorizationHeader).toBe(true);
    expect(recorded.authScheme).toBe("Bearer");
    expect(recorded.headers.authorization).toBe("[REDACTED]");
    expect(recorded.headers["x-custom-trace"]).toBe("trace-123");
    expect(recorded.url).toBe(
      `${MOCK_ENDPOINTS.sep24}/transactions/deposit/interactive?token=[REDACTED]`,
    );
    expect(recorded.query).toEqual({ token: "[REDACTED]" });
    expect(recorded.hasBody).toBe(true);
    expect(recorded.body).toBe("[REDACTED]");

    // Raw JWT, query values, and body must never appear in serialized recorded requests
    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain(MOCK_SYNTHETIC_JWT);
    expect(serialized).not.toContain("SENSITIVE_QUERY_TOKEN");
    expect(serialized).not.toContain("SYNTHETIC_SENSITIVE_BODY_VALUE");

    // Helper assertion succeeds for Bearer and fails cleanly without leaking tokens
    expect(() => mock.assertAuthorizationHeader(recorded, "Bearer")).not.toThrow();
    expect(() => mock.assertAuthorizationHeader(recorded, "Basic")).toThrow(
      /Expected Authorization scheme "Basic"/,
    );
  });
});

describe("Stub anchor client consumer tests", () => {
  it("completes a happy-path SEP-1 -> SEP-10 -> SEP-24 deposit and status flow offline", async () => {
    const mock = createMockAnchor();
    const client = createStubAnchorClient(MOCK_ANCHOR_ORIGIN, mock.fetch);

    const toml = await client.fetchToml();
    expect(toml).toContain(MOCK_SIGNING_KEY);

    const challenge = await client.getSep10Challenge(MOCK_CLIENT_ACCOUNT);
    expect(challenge.network_passphrase).toBe(TESTNET_PASSPHRASE);

    const deposit = await client.startSep24Deposit(
      "USDTEST",
      MOCK_SYNTHETIC_JWT,
    );
    expect(deposit.id).toBe(SEP24_INTERACTIVE_DEPOSIT_VALID.id);

    const status = await client.getSep24Status(
      "tx_sep24_pending_anchor",
      MOCK_SYNTHETIC_JWT,
    );
    expect(status.status).toBe("pending_anchor");

    const authRequests = mock.getRequests({ path: "/sep24/transaction" });
    expect(authRequests).toHaveLength(1);
    mock.assertAuthorizationHeader(authRequests[0], "Bearer");
  });

  it("rejects passphrase-mismatched stellar.toml and malformed JSON responses", async () => {
    const mock = createMockAnchor();
    const client = createStubAnchorClient(MOCK_ANCHOR_ORIGIN, mock.fetch);

    mock.override("GET", "/.well-known/stellar.toml", {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
      body: STELLAR_TOML_PASSPHRASE_MISMATCH,
    });
    await expect(client.fetchToml()).rejects.toThrow(
      "Network passphrase mismatch",
    );

    mock.overrideRaw("GET", "/sep24/transaction", MALFORMED_JSON_RESPONSE);
    await expect(
      client.getSep24Status("tx_sep24_completed", MOCK_SYNTHETIC_JWT),
    ).rejects.toThrow();
  });
});

describe("Anchor fixture invariants", () => {
  it("covers every status in the SEP-24 status union", () => {
    for (const status of SEP24_STATUS_VALUES) {
      expect(SEP24_STATUS_PAYLOADS[status].transaction.status).toBe(status);
    }
  });

  it("labels SEP-38 quote fixtures as draft/indicative", () => {
    expect(SEP38_INDICATIVE_PRICE_DRAFT._fixtureStatus).toBe("draft-indicative");
    expect(SEP38_INDICATIVE_PRICE_DRAFT.indicative).toBe(true);
    expect(SEP38_INDICATIVE_QUOTE_DRAFT._fixtureStatus).toBe("draft-indicative");
    expect(SEP38_INDICATIVE_QUOTE_DRAFT.indicative).toBe(true);
  });

  it("includes all required failure-shape fixtures", () => {
    expect(STELLAR_TOML_PASSPHRASE_MISMATCH).not.toContain(TESTNET_PASSPHRASE);
    expect(STELLAR_TOML_MISSING_SEP24).not.toMatch(/^TRANSFER_SERVER_SEP0024=/m);
    expect(
      STELLAR_TOML_DUPLICATE_CURRENCY.match(/\[\[CURRENCIES\]\]/g)?.length,
    ).toBe(2);
    expect(SEP10_CHALLENGE_WRONG_SIGNING_KEY._meta.signingKey).not.toBe(
      MOCK_SIGNING_KEY,
    );
    expect(SEP10_CHALLENGE_EXPIRED_TIMEBOUNDS._meta.maxTime).toBeLessThan(
      Math.floor(Date.now() / 1000),
    );
    expect(SEP24_ERROR_PAYLOADS.badRequest.error).toBeTruthy();
  });

  it("uses CRC16-XModem checksum-valid StrKey public keys (G-addresses)", () => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const isValidEd25519PublicKey = (address: string): boolean => {
      if (address.length !== 56 || !address.startsWith("G")) return false;
      const bytes: number[] = [];
      let bits = 0;
      let value = 0;
      for (const ch of address) {
        const idx = alphabet.indexOf(ch);
        if (idx === -1) return false;
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
          bytes.push((value >>> (bits - 8)) & 0xff);
          bits -= 8;
        }
      }
      if (bytes.length !== 35 || bytes[0] !== 48) return false;
      let crc = 0;
      for (let i = 0; i < 33; i++) {
        crc ^= bytes[i] << 8;
        for (let b = 0; b < 8; b++) {
          crc =
            crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
        }
      }
      const expected = bytes[33] | (bytes[34] << 8);
      return crc === expected;
    };

    for (const key of [
      MOCK_SIGNING_KEY,
      MOCK_WRONG_SIGNING_KEY,
      MOCK_ASSET_ISSUER,
      MOCK_CLIENT_ACCOUNT,
    ]) {
      expect(isValidEd25519PublicKey(key)).toBe(true);
    }
  });

  it("contains no mainnet passphrase and no Stellar secret keys (S...)", () => {
    const serialized = JSON.stringify({
      STELLAR_TOML_VALID,
      STELLAR_TOML_PASSPHRASE_MISMATCH,
      STELLAR_TOML_MISSING_SEP24,
      STELLAR_TOML_DUPLICATE_CURRENCY,
      SEP10_CHALLENGE_VALID,
      SEP10_CHALLENGE_WRONG_SIGNING_KEY,
      SEP10_CHALLENGE_EXPIRED_TIMEBOUNDS,
      SEP24_INFO_VALID,
      SEP24_INTERACTIVE_DEPOSIT_VALID,
      SEP24_STATUS_PAYLOADS,
      SEP6_INFO_VALID,
      SEP6_DEPOSIT_INSTRUCTIONS,
      SEP6_WITHDRAW_INSTRUCTIONS,
      SEP38_INDICATIVE_PRICE_DRAFT,
      SEP38_INDICATIVE_QUOTE_DRAFT,
    });

    expect(serialized).not.toContain("Public Global Stellar Network");
    expect(serialized).not.toMatch(/\bS[A-Z2-7]{55}\b/);
  });
});
