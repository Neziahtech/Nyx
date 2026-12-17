/**
 * Deterministic offline mock anchor harness for Vitest.
 *
 * Provides an injectable `fetch`-compatible transport routed by HTTP method
 * and pathname, with per-test overrides, latency/error injection, and
 * redacted request recording (never logs or stores raw JWT/Authorization tokens).
 */

import {
  SEP10_CHALLENGE_VALID,
  SEP10_TOKEN_RESPONSE,
  SEP24_INFO_VALID,
  SEP24_INTERACTIVE_DEPOSIT_VALID,
  SEP24_INTERACTIVE_WITHDRAW_VALID,
  SEP24_STATUS_PAYLOADS,
  SEP24_STATUS_VALUES,
  SEP38_INDICATIVE_PRICE_DRAFT,
  SEP38_INDICATIVE_QUOTE_DRAFT,
  SEP6_DEPOSIT_INSTRUCTIONS,
  SEP6_INFO_VALID,
  SEP6_WITHDRAW_INSTRUCTIONS,
  STELLAR_TOML_VALID,
  type RawHttpFixture,
  type Sep24TransactionStatus,
} from "../fixtures/anchors";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RecordedRequest {
  method: string;
  /**
   * Request URL with query parameter values redacted (`?key=[REDACTED]`)
   * so tokens, signed XDRs, or sensitive parameters never appear in logs.
   */
  url: string;
  path: string;
  /**
   * Query parameter keys mapped to `[REDACTED]` so raw query values are never
   * retained in recorded requests or assertion output.
   */
  query: Record<string, string>;
  /**
   * Request headers with sensitive credentials redacted.
   * `authorization` is replaced with `[REDACTED]` so raw JWTs never appear
   * in snapshots, logs, or assertion failures.
   */
  headers: Record<string, string>;
  /** Whether a non-empty `Authorization` header was sent on the request. */
  hasAuthorizationHeader: boolean;
  /** Auth scheme (e.g. `"Bearer"`) if an `Authorization` header was present; never the token itself. */
  authScheme?: string;
  /** Whether a non-empty request body was sent. */
  hasBody: boolean;
  /** Redacted placeholder (`[REDACTED]`) when a body was sent, otherwise `undefined`. */
  body?: string;
}

export interface MockRouteResponse {
  status?: number;
  headers?: Record<string, string>;
  /** JSON-serializable object or raw string body. */
  body?: unknown;
  /** Optional simulated network latency in milliseconds. */
  delayMs?: number;
  /** Optional error to reject the fetch promise with (simulates network failure). */
  networkError?: Error;
}

export interface MockRouteContext {
  /** Unredacted query parameters available strictly inside route handlers. */
  query: Record<string, string>;
}

export type MockRouteHandler = (
  req: RecordedRequest,
  ctx: MockRouteContext,
) => MockRouteResponse | Response | Promise<MockRouteResponse | Response>;

export interface MockAnchorOptions {
  /** Global default latency in milliseconds applied to every request. */
  defaultDelayMs?: number;
  /** Optional initial route overrides keyed as `"METHOD /path"`. */
  routes?: Record<string, MockRouteResponse | MockRouteHandler>;
}

const REDACTED_VALUE = "[REDACTED]";
const SENSITIVE_HEADERS = new Set(["authorization", "proxy-authorization"]);

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${path}`;
}

function toRawResponse(fixture: RawHttpFixture): MockRouteResponse {
  return {
    status: fixture.status,
    headers: { "content-type": fixture.contentType },
    body: fixture.body,
  };
}

function buildDefaultRoutes(): Map<string, MockRouteResponse | MockRouteHandler> {
  const routes = new Map<string, MockRouteResponse | MockRouteHandler>();

  // SEP-0001 stellar.toml
  routes.set(routeKey("GET", "/.well-known/stellar.toml"), {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: STELLAR_TOML_VALID,
  });

  // SEP-0010 Web Authentication
  routes.set(routeKey("GET", "/auth"), {
    status: 200,
    body: SEP10_CHALLENGE_VALID,
  });
  routes.set(routeKey("POST", "/auth"), {
    status: 200,
    body: SEP10_TOKEN_RESPONSE,
  });

  // SEP-0024 Hosted Deposit & Withdrawal
  routes.set(routeKey("GET", "/sep24/info"), {
    status: 200,
    body: SEP24_INFO_VALID,
  });
  routes.set(routeKey("POST", "/sep24/transactions/deposit/interactive"), {
    status: 200,
    body: SEP24_INTERACTIVE_DEPOSIT_VALID,
  });
  routes.set(routeKey("POST", "/sep24/transactions/withdraw/interactive"), {
    status: 200,
    body: SEP24_INTERACTIVE_WITHDRAW_VALID,
  });
  routes.set(routeKey("GET", "/sep24/transaction"), (_req, ctx) => {
    const id = ctx.query.id ?? "";
    const matchedStatus = SEP24_STATUS_VALUES.find(
      (s) => id === `tx_sep24_${s}`,
    ) as Sep24TransactionStatus | undefined;
    return {
      status: 200,
      body: SEP24_STATUS_PAYLOADS[matchedStatus ?? "completed"],
    };
  });

  // SEP-0006 Deposit & Withdrawal API
  routes.set(routeKey("GET", "/sep6/info"), {
    status: 200,
    body: SEP6_INFO_VALID,
  });
  routes.set(routeKey("GET", "/sep6/deposit"), {
    status: 200,
    body: SEP6_DEPOSIT_INSTRUCTIONS,
  });
  routes.set(routeKey("GET", "/sep6/withdraw"), {
    status: 200,
    body: SEP6_WITHDRAW_INSTRUCTIONS,
  });

  // SEP-0038 Quotes (draft/indicative fixtures)
  routes.set(routeKey("GET", "/sep38/price"), {
    status: 200,
    body: SEP38_INDICATIVE_PRICE_DRAFT,
  });
  routes.set(routeKey("POST", "/sep38/quote"), {
    status: 201,
    body: SEP38_INDICATIVE_QUOTE_DRAFT,
  });

  return routes;
}

function delayWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError"),
      );
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function extractHeaders(
  input: RequestInfo | URL,
  init?: RequestInit,
): {
  sanitized: Record<string, string>;
  hasAuthorizationHeader: boolean;
  authScheme?: string;
} {
  const raw = new Headers(
    input instanceof Request ? input.headers : undefined,
  );
  if (init?.headers) {
    new Headers(init.headers).forEach((value, key) => {
      raw.set(key, value);
    });
  }

  const sanitized: Record<string, string> = {};
  let hasAuthorizationHeader = false;
  let authScheme: string | undefined;

  raw.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "authorization") {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        hasAuthorizationHeader = true;
        const spaceIdx = trimmed.indexOf(" ");
        authScheme = spaceIdx > 0 ? trimmed.slice(0, spaceIdx) : undefined;
      }
      sanitized[lower] = REDACTED_VALUE;
    } else if (SENSITIVE_HEADERS.has(lower)) {
      sanitized[lower] = REDACTED_VALUE;
    } else {
      sanitized[lower] = value;
    }
  });

  return { sanitized, hasAuthorizationHeader, authScheme };
}

function buildResponse(spec: MockRouteResponse): Response {
  const status = spec.status ?? 200;
  const headers = new Headers(spec.headers);

  if (spec.body === undefined || spec.body === null) {
    return new Response(null, { status, headers });
  }

  if (typeof spec.body === "string") {
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/plain; charset=utf-8");
    }
    return new Response(spec.body, { status, headers });
  }

  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json; charset=utf-8");
  }
  return new Response(JSON.stringify(spec.body), { status, headers });
}

export class MockAnchorServer {
  private defaultRoutes = buildDefaultRoutes();
  private overrides = new Map<string, MockRouteResponse | MockRouteHandler>();
  private recorded: RecordedRequest[] = [];
  private defaultDelayMs: number;

  constructor(options: MockAnchorOptions = {}) {
    this.defaultDelayMs = options.defaultDelayMs ?? 0;
    if (options.routes) {
      for (const [key, handler] of Object.entries(options.routes)) {
        this.overrides.set(key, handler);
      }
    }
  }

  /**
   * Override a route by HTTP method and pathname for the current test.
   */
  override(
    method: HttpMethod,
    path: string,
    responseOrHandler: MockRouteResponse | MockRouteHandler,
  ): this {
    this.overrides.set(routeKey(method, path), responseOrHandler);
    return this;
  }

  /**
   * Convenience helper to override a route with a first-class raw HTTP fixture
   * (e.g. malformed JSON or wrong Content-Type).
   */
  overrideRaw(method: HttpMethod, path: string, fixture: RawHttpFixture): this {
    return this.override(method, path, toRawResponse(fixture));
  }

  /**
   * Convenience helper to inject a network error on a specific route.
   */
  failWithNetworkError(
    method: HttpMethod,
    path: string,
    message = "Synthetic network failure",
  ): this {
    return this.override(method, path, { networkError: new TypeError(message) });
  }

  /**
   * Clear per-test overrides and recorded requests, restoring default fixtures.
   */
  reset(): void {
    this.overrides.clear();
    this.recorded = [];
  }

  /**
   * Clear only recorded requests while keeping active overrides.
   */
  clearRequests(): void {
    this.recorded = [];
  }

  /**
   * Return recorded requests (optionally filtered by method and/or path).
   */
  getRequests(filter?: { method?: HttpMethod; path?: string }): RecordedRequest[] {
    if (!filter) return [...this.recorded];
    return this.recorded.filter((req) => {
      if (filter.method && req.method !== filter.method.toUpperCase()) {
        return false;
      }
      if (filter.path && req.path !== filter.path) {
        return false;
      }
      return true;
    });
  }

  /**
   * Assert that a recorded request included an `Authorization` header (and
   * optionally a specific scheme such as `"Bearer"`), without ever printing
   * or exposing the token value in assertion output.
   */
  assertAuthorizationHeader(
    req: RecordedRequest,
    expectedScheme = "Bearer",
  ): void {
    if (!req.hasAuthorizationHeader) {
      throw new Error(
        `Expected Authorization header on ${req.method} ${req.path}, but none was sent.`,
      );
    }
    if (expectedScheme && req.authScheme !== expectedScheme) {
      throw new Error(
        `Expected Authorization scheme "${expectedScheme}" on ${req.method} ${req.path}, received "${req.authScheme ?? "(none)"}".`,
      );
    }
  }

  /**
   * Injectable `fetch`-compatible function for anchor clients under test.
   */
  fetch: typeof globalThis.fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsed = new URL(rawUrl);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();

    const rawQuery: Record<string, string> = {};
    const redactedQuery: Record<string, string> = {};
    const redactedParams: string[] = [];
    parsed.searchParams.forEach((value, key) => {
      rawQuery[key] = value;
      redactedQuery[key] = REDACTED_VALUE;
      redactedParams.push(`${encodeURIComponent(key)}=${REDACTED_VALUE}`);
    });
    const redactedUrl =
      redactedParams.length > 0
        ? `${parsed.origin}${parsed.pathname}?${redactedParams.join("&")}`
        : `${parsed.origin}${parsed.pathname}`;

    const { sanitized, hasAuthorizationHeader, authScheme } = extractHeaders(
      input,
      init,
    );

    const hasBody =
      init?.body !== undefined &&
      init?.body !== null &&
      !(typeof init.body === "string" && init.body.length === 0);

    const record: RecordedRequest = {
      method,
      url: redactedUrl,
      path: parsed.pathname,
      query: redactedQuery,
      headers: sanitized,
      hasAuthorizationHeader,
      authScheme,
      hasBody,
      body: hasBody ? REDACTED_VALUE : undefined,
    };
    this.recorded.push(record);

    const key = routeKey(method, parsed.pathname);
    const matched = this.overrides.get(key) ?? this.defaultRoutes.get(key);

    if (!matched) {
      await delayWithAbort(this.defaultDelayMs, init?.signal);
      return buildResponse({
        status: 404,
        body: { error: `Mock anchor route not found: ${key}` },
      });
    }

    const result =
      typeof matched === "function"
        ? await matched(record, { query: rawQuery })
        : matched;
    if (result instanceof Response) {
      await delayWithAbort(this.defaultDelayMs, init?.signal);
      return result;
    }

    const delayMs = result.delayMs ?? this.defaultDelayMs;
    await delayWithAbort(delayMs, init?.signal);

    if (result.networkError) {
      throw result.networkError;
    }

    return buildResponse(result);
  };
}

/**
 * Factory helper for creating a fresh offline `MockAnchorServer` per test.
 */
export function createMockAnchor(
  options?: MockAnchorOptions,
): MockAnchorServer {
  return new MockAnchorServer(options);
}
