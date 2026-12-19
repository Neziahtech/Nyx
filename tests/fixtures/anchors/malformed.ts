/**
 * First-class malformed and wrong-content-type response fixtures.
 *
 * Used to verify anchor clients fail safely when an upstream anchor or proxy
 * returns truncated JSON, an HTML error page, plain text, or an empty body.
 */

export interface RawHttpFixture {
  status: number;
  contentType: string;
  body: string;
  /** Documents the failure mode and relevant SEP expectation. */
  description: string;
}

/**
 * Edge case: Truncated/malformed JSON body with `application/json` header.
 * Models transport corruption across SEP-10 / SEP-24 / SEP-6 / SEP-38 JSON endpoints.
 */
export const MALFORMED_JSON_RESPONSE: RawHttpFixture = {
  status: 200,
  contentType: "application/json; charset=utf-8",
  body: '{"transaction": {"id": "tx_truncated", "status": "pend',
  description: "Truncated JSON payload claiming application/json",
};

/**
 * Edge case: HTML error page returned instead of JSON or TOML (e.g. CDN/WAF 502 or 200 captive portal).
 * Models wrong Content-Type on SEP-1 stellar.toml or SEP-10/24/6/38 API endpoints.
 */
export const WRONG_CONTENT_TYPE_HTML_RESPONSE: RawHttpFixture = {
  status: 200,
  contentType: "text/html; charset=utf-8",
  body: "<!doctype html><html><body><h1>Synthetic Anchor Maintenance</h1></body></html>",
  description: "HTML document returned with 200 OK where JSON/TOML was expected",
};

/**
 * Edge case: Plain text response where JSON was expected.
 */
export const WRONG_CONTENT_TYPE_PLAIN_RESPONSE: RawHttpFixture = {
  status: 200,
  contentType: "text/plain; charset=utf-8",
  body: "OK - synthetic plain text response",
  description: "Plain text body returned where application/json was expected",
};

/**
 * Edge case: Empty 200 response with `application/json` content-type.
 */
export const EMPTY_JSON_BODY_RESPONSE: RawHttpFixture = {
  status: 200,
  contentType: "application/json",
  body: "",
  description: "Empty body with 200 OK and application/json header",
};
