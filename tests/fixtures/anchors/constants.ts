/**
 * Shared synthetic constants for offline anchor tests.
 *
 * Rules:
 * - Only RFC 2606 reserved `.test` / `.example` domains are used.
 * - Only Stellar Testnet passphrase is used — never mainnet.
 * - No real anchor domains, no real account secrets (`S...`), and no real JWTs.
 */

export const MOCK_ANCHOR_DOMAIN = "anchor.example.test";
export const MOCK_ANCHOR_ORIGIN = `https://${MOCK_ANCHOR_DOMAIN}`;

export const MOCK_ENDPOINTS = {
  toml: `${MOCK_ANCHOR_ORIGIN}/.well-known/stellar.toml`,
  sep10: `${MOCK_ANCHOR_ORIGIN}/auth`,
  sep24: `${MOCK_ANCHOR_ORIGIN}/sep24`,
  sep6: `${MOCK_ANCHOR_ORIGIN}/sep6`,
  sep38: `${MOCK_ANCHOR_ORIGIN}/sep38`,
} as const;

/** Stellar Testnet passphrase (never mainnet). */
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";

/** Synthetic wrong passphrase for mismatch tests (never mainnet). */
export const WRONG_NETWORK_PASSPHRASE =
  "Synthetic Wrong Network ; Test Fixture Only";

/**
 * Synthetic, CRC16-XModem checksum-valid Stellar public keys (G-addresses only,
 * no secret keys). Derived from deterministic synthetic byte patterns (0x00..0x03).
 */
export const MOCK_SIGNING_KEY =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
export const MOCK_WRONG_SIGNING_KEY =
  "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
export const MOCK_ASSET_ISSUER =
  "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
export const MOCK_CLIENT_ACCOUNT =
  "GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC";

/**
 * Clearly labelled synthetic JWT-shaped placeholder for tests.
 * Uses `alg: "none"` and synthetic payload — never a real credential.
 */
export const MOCK_SYNTHETIC_JWT =
  "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJTWU5USEVUSUNfVEVTVF9BQ0NPVU5UIiwiaXNzIjoiYW5jaG9yLmV4YW1wbGUudGVzdCJ9.synthetic_unsigned_fixture_token";
