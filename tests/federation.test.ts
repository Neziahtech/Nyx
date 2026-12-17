import { beforeEach, describe, expect, it } from "vitest";
import { StrKey } from "@stellar/stellar-sdk";

import {
  clearFederationCache,
  extractFederationServer,
  FederationError,
  isFederatedAddress,
  isResolutionFresh,
  parseFederatedAddress,
  resolutionChanged,
  resolveFederatedAddress,
  type FederationResolution,
} from "../lib/stellar/federation";

// Real, checksum-valid strkeys.
const VALID_ACCOUNT = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(7));
const CORRUPT_ACCOUNT =
  VALID_ACCOUNT.slice(0, -1) + (VALID_ACCOUNT.slice(-1) === "A" ? "B" : "A");
const MUXED_ACCOUNT = StrKey.encodeMed25519PublicKey(new Uint8Array(40).fill(9));

const TOML_URL = "https://example.com/.well-known/stellar.toml";
const ENDPOINT = "https://example.com/federation";
const GOOD_TOML = `FEDERATION_SERVER = "${ENDPOINT}"\n`;

interface FakeInit {
  status?: number;
  url?: string;
  body?: string;
  headers?: Record<string, string>;
}

function fakeResponse(url: string, init: FakeInit): Response {
  const status = init.status ?? 200;
  const headers = init.headers ?? {};
  return {
    ok: status >= 200 && status < 300,
    status,
    url: init.url ?? url,
    headers: {
      get: (name: string) => headers[name.toLowerCase()] ?? null,
    },
    body: null,
    text: async () => init.body ?? "",
  } as unknown as Response;
}

type Route = (url: string) => FakeInit | Error;

/** Mock fetch routing toml vs federation query, recording every call. */
function mockFetch(toml: Route, query: Route) {
  const calls: string[] = [];
  const fetchFn = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    const init = url === TOML_URL ? toml(url) : query(url);
    if (init instanceof Error) throw init;
    return fakeResponse(url, init);
  }) as typeof fetch;
  return { fetchFn, calls };
}

const goodToml: Route = () => ({ body: GOOD_TOML });
const goodQuery =
  (payload: Record<string, unknown>): Route =>
  () => ({ body: JSON.stringify(payload) });
const alicePayload = {
  stellar_address: "alice*example.com",
  account_id: VALID_ACCOUNT,
  memo_type: "text",
  memo: "rent-42",
};

async function expectCode(promise: Promise<unknown>, code: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(FederationError);
  expect((error as FederationError).code).toBe(code);
  // Messages are for users: specific, but no HTTP jargon or status codes.
  expect((error as FederationError).message).not.toMatch(/\b(HTTP|404|500)\b/);
  return error as FederationError;
}

beforeEach(() => {
  clearFederationCache();
});

describe("parseFederatedAddress", () => {
  it("parses name*domain and lowercases the domain", () => {
    expect(parseFederatedAddress("alice*Example.COM")).toEqual({
      name: "alice",
      domain: "example.com",
    });
    expect(parseFederatedAddress("  alice.smith+rent*sub.example.co.uk. ")).toEqual({
      name: "alice.smith+rent",
      domain: "sub.example.co.uk",
    });
    expect(parseFederatedAddress("alice*xn--nxasmq6b.example")).toEqual({
      name: "alice",
      domain: "xn--nxasmq6b.example",
    });
  });

  it("rejects missing or extra separators and empty parts", () => {
    for (const bad of ["aliceexample.com", "a*b*example.com", "*example.com", "alice*"]) {
      expect(() => parseFederatedAddress(bad)).toThrowError(FederationError);
    }
  });

  it("rejects whitespace, controls, and over-long names", () => {
    expect(() => parseFederatedAddress("alice smith*example.com")).toThrowError(
      /name part/
    );
    expect(() => parseFederatedAddress(`${"a".repeat(129)}*example.com`)).toThrowError(
      /name part/
    );
  });

  it("rejects homograph (non-ASCII) domains with their own message", () => {
    // Cyrillic а in "example" — the classic lookalike.
    const error = (() => {
      try {
        parseFederatedAddress("alice*exаmple.com");
      } catch (e) {
        return e as FederationError;
      }
      throw new Error("did not throw");
    })();
    expect(error.code).toBe("homograph-domain");
    expect(error.message).toMatch(/lookalike/);
  });

  it("rejects ports, credentials, underscores, IPs, and broken labels", () => {
    const badDomains = [
      "example.com:8443",
      "user:pass@example.com",
      "exam_ple.com",
      "127.0.0.1",
      "localhost",
      "-example.com",
      "example-.com",
      "example..com",
      "example.c",
      "example.123",
      "exam ple.com",
      "example.com/path",
    ];
    for (const domain of badDomains) {
      const error = (() => {
        try {
          parseFederatedAddress(`alice*${domain}`);
        } catch (e) {
          return e as FederationError;
        }
        throw new Error(`did not throw for ${domain}`);
      })();
      expect(error.code, domain).toBe("invalid-domain");
    }
  });

  it("isFederatedAddress only checks for the separator", () => {
    expect(isFederatedAddress("alice*example.com")).toBe(true);
    expect(isFederatedAddress(VALID_ACCOUNT)).toBe(false);
    expect(isFederatedAddress("")).toBe(false);
  });
});

describe("extractFederationServer", () => {
  it("extracts a top-level double-quoted value", () => {
    expect(extractFederationServer(GOOD_TOML, "example.com")).toBe(ENDPOINT);
    expect(
      extractFederationServer(
        `# comment\nVERSION = "2.0.0"\nFEDERATION_SERVER="${ENDPOINT}" # trailing\n[DOCUMENTATION]\nORG_NAME = "x"\n`,
        "example.com"
      )
    ).toBe(ENDPOINT);
    expect(
      extractFederationServer(`FEDERATION_SERVER = '${ENDPOINT}'\n`, "example.com")
    ).toBe(ENDPOINT);
  });

  it("returns null when absent or only inside a section", () => {
    expect(extractFederationServer(`VERSION = "2.0.0"\n`, "example.com")).toBeNull();
    expect(
      extractFederationServer(
        `[FEDERATION]\nFEDERATION_SERVER = "${ENDPOINT}"\n`,
        "example.com"
      )
    ).toBeNull();
  });

  it("rejects duplicate, unquoted, unterminated, and trailing-junk values", () => {
    const bad = [
      `FEDERATION_SERVER = "${ENDPOINT}"\nFEDERATION_SERVER = "https://evil.example/fed"\n`,
      `FEDERATION_SERVER = ${ENDPOINT}\n`,
      `FEDERATION_SERVER = "${ENDPOINT}\n`,
      `FEDERATION_SERVER = "${ENDPOINT}" junk\n`,
      `FEDERATION_SERVER = ["${ENDPOINT}"]\n`,
    ];
    for (const toml of bad) {
      expect(() => extractFederationServer(toml, "example.com")).toThrowError(
        /malformed/
      );
    }
  });
});

describe("resolveFederatedAddress success", () => {
  it("resolves with a required text memo and explicit freshness", async () => {
    const { fetchFn, calls } = mockFetch(goodToml, goodQuery(alicePayload));
    const result = await resolveFederatedAddress("alice*example.com", {
      fetchFn,
      now: () => 1_000_000,
    });
    expect(result).toMatchObject({
      federatedAddress: "alice*example.com",
      name: "alice",
      domain: "example.com",
      accountId: VALID_ACCOUNT,
      memo: "rent-42",
      resolvedAt: 1_000_000,
    });
    expect(result.expiresAt).toBeGreaterThan(result.resolvedAt);
    expect(isResolutionFresh(result, result.expiresAt - 1)).toBe(true);
    expect(isResolutionFresh(result, result.expiresAt)).toBe(false);
    expect(calls[0]).toBe(TOML_URL);
    expect(calls[1]).toContain("q=alice*example.com");
    expect(calls[1]).toContain("type=name");
  });

  it("resolves without a memo and without an echoed stellar_address", async () => {
    const { fetchFn } = mockFetch(goodToml, goodQuery({ account_id: VALID_ACCOUNT }));
    const result = await resolveFederatedAddress("alice*example.com", { fetchFn });
    expect(result.accountId).toBe(VALID_ACCOUNT);
    expect(result.memo).toBeUndefined();
  });

  it("allows the endpoint on a subdomain of the toml domain", async () => {
    const { fetchFn } = mockFetch(
      () => ({
        body: `FEDERATION_SERVER = "https://federation.example.com/lookup?tenant=1"\n`,
      }),
      goodQuery(alicePayload)
    );
    const result = await resolveFederatedAddress("alice*example.com", { fetchFn });
    expect(result.accountId).toBe(VALID_ACCOUNT);
  });

  it("caches briefly, re-resolves after expiry, and honours forceRefresh", async () => {
    const { fetchFn, calls } = mockFetch(goodToml, goodQuery(alicePayload));
    let clock = 0;
    const now = () => clock;

    await resolveFederatedAddress("alice*example.com", { fetchFn, now });
    await resolveFederatedAddress("alice*example.com", { fetchFn, now });
    expect(calls).toHaveLength(2); // toml + query, then cache

    clock = 61_000; // past the 60s trust window
    await resolveFederatedAddress("alice*example.com", { fetchFn, now });
    expect(calls).toHaveLength(4);

    await resolveFederatedAddress("alice*example.com", {
      fetchFn,
      now,
      forceRefresh: true,
    });
    expect(calls).toHaveLength(6);
  });

  it("resolutionChanged detects account and memo changes", () => {
    const base: FederationResolution = {
      federatedAddress: "alice*example.com",
      name: "alice",
      domain: "example.com",
      accountId: VALID_ACCOUNT,
      memo: "rent-42",
      resolvedAt: 0,
      expiresAt: 60_000,
    };
    expect(resolutionChanged(base, { ...base })).toBe(false);
    expect(
      resolutionChanged(base, {
        ...base,
        accountId: StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(3)),
      })
    ).toBe(true);
    expect(resolutionChanged(base, { ...base, memo: "other" })).toBe(true);
    expect(resolutionChanged(base, { ...base, memo: undefined })).toBe(true);
  });
});

describe("resolveFederatedAddress hostile fixtures", () => {
  it("rejects a missing toml and a toml server error distinctly", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(() => ({ status: 404 }), goodQuery(alicePayload)).fetchFn,
      }),
      "no-toml"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(() => ({ status: 500 }), goodQuery(alicePayload)).fetchFn,
      }),
      "toml-unreachable"
    );
  });

  it("rejects network failure and timeouts without technical language", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(() => new Error("ECONNRESET"), goodQuery(alicePayload))
          .fetchFn,
      }),
      "toml-unreachable"
    );

    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      })) as unknown as typeof fetch;
    const error = await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: hanging,
        timeoutMs: 5,
      }),
      "federation-unreachable"
    );
    expect(error.message).toMatch(/too long/);
  });

  it("rejects redirect to http and redirect to a different domain", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({
            status: 302,
            headers: { location: "http://example.com/.well-known/stellar.toml" },
          }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "insecure-redirect"
    );
    const wrongDomain = await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({
            status: 302,
            headers: { location: "https://evil.example/.well-known/stellar.toml" },
          }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "wrong-domain"
    );
    expect(wrongDomain.message).toContain("evil.example");
  });

  it("rejects a cross-host intermediate hop even if it redirects back", async () => {
    // example.com -> evil.example -> example.com: the final URL looks
    // clean, but the answer transited another domain. Per-hop
    // validation must block it at the first hop, before evil is fetched.
    const fetched: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      fetched.push(url);
      if (url === TOML_URL) {
        return fakeResponse(url, {
          status: 302,
          headers: { location: "https://evil.example/stellar.toml" },
        });
      }
      if (url.startsWith("https://evil.example/")) {
        return fakeResponse(url, {
          status: 302,
          headers: { location: TOML_URL },
        });
      }
      return fakeResponse(url, { body: GOOD_TOML });
    }) as typeof fetch;
    await expectCode(
      resolveFederatedAddress("alice*example.com", { fetchFn }),
      "wrong-domain"
    );
    expect(fetched).toEqual([TOML_URL]); // evil.example never fetched
  });

  it("follows a same-host https redirect hop by hop", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url === TOML_URL) {
        return fakeResponse(url, {
          status: 301,
          headers: { location: "/.well-known/stellar.toml?v=2" },
        });
      }
      if (url === `${TOML_URL}?v=2`) return fakeResponse(url, { body: GOOD_TOML });
      return fakeResponse(url, { body: JSON.stringify(alicePayload) });
    }) as typeof fetch;
    const result = await resolveFederatedAddress("alice*example.com", { fetchFn });
    expect(result.accountId).toBe(VALID_ACCOUNT);
  });

  it("rejects an opaque (browser-hidden) redirect as unverifiable", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      return {
        ok: false,
        status: 0,
        type: "opaqueredirect",
        url: "",
        headers: { get: () => null },
        body: null,
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;
    await expectCode(
      resolveFederatedAddress("alice*example.com", { fetchFn }),
      "insecure-redirect"
    );
  });

  it("times out a slow-drip body as a typed error, not a hang", async () => {
    // Headers arrive instantly; the body then drips forever. The
    // deadline must stay armed while the body streams.
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: () =>
              new Promise((_resolve, reject) => {
                signal?.addEventListener("abort", () => {
                  const error = new Error("aborted");
                  error.name = "AbortError";
                  reject(error);
                });
              }),
            cancel: async () => undefined,
          }),
          cancel: async () => undefined,
        },
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;
    const error = await expectCode(
      resolveFederatedAddress("alice*example.com", { fetchFn, timeoutMs: 20 }),
      "federation-unreachable"
    );
    expect(error.message).toMatch(/too long/);
  });

  it("wraps a body read failure as a typed error, never raw", async () => {
    const fetchFn = (async (input: string | URL | Request) => {
      const url = String(input);
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: () => null },
        body: {
          getReader: () => ({
            read: async () => {
              throw new Error("ECONNRESET mid-body");
            },
            cancel: async () => undefined,
          }),
          cancel: async () => undefined,
        },
        text: async () => "",
      } as unknown as Response;
    }) as typeof fetch;
    await expectCode(
      resolveFederatedAddress("alice*example.com", { fetchFn }),
      "toml-unreachable"
    );
  });

  it("rejects federation endpoints on localhost or IP literals", async () => {
    for (const endpoint of [
      "https://localhost/federation",
      "https://sub.localhost/federation",
      "https://127.0.0.1/federation",
      "https://[::1]/federation",
      "https://2130706433/federation", // integer form of 127.0.0.1
    ]) {
      clearFederationCache();
      await expectCode(
        resolveFederatedAddress("alice*example.com", {
          fetchFn: mockFetch(
            () => ({ body: `FEDERATION_SERVER = "${endpoint}"\n` }),
            goodQuery(alicePayload)
          ).fetchFn,
        }),
        "insecure-endpoint"
      );
    }
  });

  it("cache returns defensive copies and stays bounded", async () => {
    const { fetchFn, calls } = mockFetch(goodToml, goodQuery(alicePayload));
    const first = await resolveFederatedAddress("alice*example.com", { fetchFn });
    // Mutating the returned object must not poison the cached entry.
    (first as { accountId: string }).accountId = CORRUPT_ACCOUNT;
    const second = await resolveFederatedAddress("alice*example.com", { fetchFn });
    expect(second.accountId).toBe(VALID_ACCOUNT);
    expect(calls).toHaveLength(2); // second answer came from cache
    (second as { accountId: string }).accountId = CORRUPT_ACCOUNT;
    const third = await resolveFederatedAddress("alice*example.com", { fetchFn });
    expect(third.accountId).toBe(VALID_ACCOUNT);

    // Fill past the bound: the oldest entry is evicted and re-fetched.
    clearFederationCache();
    const many = mockFetch(goodToml, (url) => {
      const name = decodeURIComponent(url.split("q=")[1]?.split("*")[0] ?? "alice");
      return {
        body: JSON.stringify({ ...alicePayload, stellar_address: `${name}*example.com` }),
      };
    });
    for (let i = 0; i < 40; i += 1) {
      await resolveFederatedAddress(`user${i}*example.com`, {
        fetchFn: many.fetchFn,
      });
    }
    const callsBefore = many.calls.length;
    await resolveFederatedAddress("user39*example.com", { fetchFn: many.fetchFn });
    expect(many.calls).toHaveLength(callsBefore); // newest still cached
    await resolveFederatedAddress("user0*example.com", { fetchFn: many.fetchFn });
    expect(many.calls.length).toBeGreaterThan(callsBefore); // oldest evicted
  });

  it("rejects malformed toml, missing endpoint, and insecure endpoints", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({ body: `FEDERATION_SERVER = "https://example.com/fed\n` }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "toml-malformed"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({ body: `VERSION = "2.0.0"\n` }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "no-federation-endpoint"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({ body: `FEDERATION_SERVER = "http://example.com/federation"\n` }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "insecure-endpoint"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({
            body: `FEDERATION_SERVER = "https://user:pass@example.com/federation"\n`,
          }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "insecure-endpoint"
    );
  });

  it("rejects an oversized toml body", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          () => ({ body: `#${"x".repeat(70 * 1024)}\n${GOOD_TOML}` }),
          goodQuery(alicePayload)
        ).fetchFn,
      }),
      "toml-unreachable"
    );
  });

  it("rejects unknown names and federation server errors distinctly", async () => {
    const notFound = await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, () => ({ status: 404 })).fetchFn,
      }),
      "name-not-found"
    );
    expect(notFound.message).toContain('"alice"');
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, () => ({ status: 503 })).fetchFn,
      }),
      "federation-unreachable"
    );
  });

  it("rejects invalid JSON and non-object payloads", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, () => ({ body: "<html>nope</html>" })).fetchFn,
      }),
      "invalid-payload"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, () => ({ body: `["alice"]` })).fetchFn,
      }),
      "invalid-payload"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, goodQuery({ memo_type: "text", memo: "x" })).fetchFn,
      }),
      "invalid-payload"
    );
  });

  it("rejects bad-checksum and muxed account ids, never truncating", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, goodQuery({ account_id: CORRUPT_ACCOUNT })).fetchFn,
      }),
      "invalid-account"
    );
    const muxed = await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(goodToml, goodQuery({ account_id: MUXED_ACCOUNT })).fetchFn,
      }),
      "muxed-account"
    );
    expect(muxed.message).toMatch(/muxed/);
  });

  it("rejects oversized, id, hash, and malformed memos", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [
        { account_id: VALID_ACCOUNT, memo_type: "text", memo: "x".repeat(29) },
        "oversized-memo",
      ],
      [{ account_id: VALID_ACCOUNT, memo_type: "id", memo: "12345" }, "unsupported-memo"],
      [
        { account_id: VALID_ACCOUNT, memo_type: "hash", memo: "ab".repeat(32) },
        "unsupported-memo",
      ],
      [{ account_id: VALID_ACCOUNT, memo: "rent-42" }, "invalid-payload"],
      [
        { account_id: VALID_ACCOUNT, memo_type: "MEMO_TEXT", memo: "rent-42" },
        "invalid-payload",
      ],
      [{ account_id: VALID_ACCOUNT, memo_type: "text", memo: "" }, "invalid-payload"],
    ];
    for (const [payload, code] of cases) {
      clearFederationCache();
      await expectCode(
        resolveFederatedAddress("alice*example.com", {
          fetchFn: mockFetch(goodToml, goodQuery(payload)).fetchFn,
        }),
        code
      );
    }
  });

  it("rejects answers bound to a different name or domain", async () => {
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          goodToml,
          goodQuery({ ...alicePayload, stellar_address: "alice*evil.example" })
        ).fetchFn,
      }),
      "binding-mismatch"
    );
    await expectCode(
      resolveFederatedAddress("alice*example.com", {
        fetchFn: mockFetch(
          goodToml,
          goodQuery({ ...alicePayload, stellar_address: "bob*example.com" })
        ).fetchFn,
      }),
      "binding-mismatch"
    );
  });

  it("never falls back: invalid federated input throws before any fetch", async () => {
    const { fetchFn, calls } = mockFetch(goodToml, goodQuery(alicePayload));
    await expectCode(
      resolveFederatedAddress("alice*exam_ple.com", { fetchFn }),
      "invalid-domain"
    );
    expect(calls).toHaveLength(0);
  });
});
