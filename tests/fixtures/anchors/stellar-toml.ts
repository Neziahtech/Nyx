/**
 * Synthetic stellar.toml fixtures for SEP-0001 discovery tests.
 *
 * All domains use RFC 2606 reserved `.test` names and synthetic keys.
 */

import {
  MOCK_ANCHOR_DOMAIN,
  MOCK_ASSET_ISSUER,
  MOCK_ENDPOINTS,
  MOCK_SIGNING_KEY,
  TESTNET_PASSPHRASE,
  WRONG_NETWORK_PASSPHRASE,
} from "./constants";

/**
 * SEP-0001 §General Information, §Currency Documentation
 * Valid testnet stellar.toml advertising SEP-10, SEP-24, SEP-6, and SEP-38.
 */
export const STELLAR_TOML_VALID = `# Synthetic fixture — SEP-0001 §General Information & §Currency Documentation
VERSION="2.0.0"
NETWORK_PASSPHRASE="${TESTNET_PASSPHRASE}"
SIGNING_KEY="${MOCK_SIGNING_KEY}"
WEB_AUTH_ENDPOINT="${MOCK_ENDPOINTS.sep10}"
TRANSFER_SERVER="${MOCK_ENDPOINTS.sep6}"
TRANSFER_SERVER_SEP0024="${MOCK_ENDPOINTS.sep24}"
ANCHOR_QUOTE_SERVER="${MOCK_ENDPOINTS.sep38}"

[DOCUMENTATION]
ORG_NAME="Synthetic Example Anchor"
ORG_URL="https://${MOCK_ANCHOR_DOMAIN}"
ORG_DESCRIPTION="Offline synthetic test anchor fixture"

[[CURRENCIES]]
code="USDTEST"
issuer="${MOCK_ASSET_ISSUER}"
display_decimals=2
name="Synthetic Test USD"
desc="Synthetic fiat-backed test asset"
is_asset_anchored=true
anchor_asset_type="fiat"
anchor_asset="USD"
status="test"
`;

/**
 * SEP-0001 §General Information
 * Failure shape: NETWORK_PASSPHRASE does not match expected testnet passphrase.
 */
export const STELLAR_TOML_PASSPHRASE_MISMATCH = `# Synthetic fixture — SEP-0001 §General Information (passphrase mismatch)
VERSION="2.0.0"
NETWORK_PASSPHRASE="${WRONG_NETWORK_PASSPHRASE}"
SIGNING_KEY="${MOCK_SIGNING_KEY}"
WEB_AUTH_ENDPOINT="${MOCK_ENDPOINTS.sep10}"
TRANSFER_SERVER_SEP0024="${MOCK_ENDPOINTS.sep24}"
`;

/**
 * SEP-0001 §General Information / SEP-0024 §Discovery
 * Failure shape: TRANSFER_SERVER_SEP0024 is omitted.
 */
export const STELLAR_TOML_MISSING_SEP24 = `# Synthetic fixture — SEP-0001 / SEP-0024 §Discovery (missing TRANSFER_SERVER_SEP0024)
VERSION="2.0.0"
NETWORK_PASSPHRASE="${TESTNET_PASSPHRASE}"
SIGNING_KEY="${MOCK_SIGNING_KEY}"
WEB_AUTH_ENDPOINT="${MOCK_ENDPOINTS.sep10}"
TRANSFER_SERVER="${MOCK_ENDPOINTS.sep6}"
`;

/**
 * SEP-0001 §Currency Documentation
 * Failure shape: duplicate [[CURRENCIES]] entry with identical code and issuer.
 */
export const STELLAR_TOML_DUPLICATE_CURRENCY = `# Synthetic fixture — SEP-0001 §Currency Documentation (duplicate currency)
VERSION="2.0.0"
NETWORK_PASSPHRASE="${TESTNET_PASSPHRASE}"
SIGNING_KEY="${MOCK_SIGNING_KEY}"
WEB_AUTH_ENDPOINT="${MOCK_ENDPOINTS.sep10}"
TRANSFER_SERVER_SEP0024="${MOCK_ENDPOINTS.sep24}"

[[CURRENCIES]]
code="USDTEST"
issuer="${MOCK_ASSET_ISSUER}"
name="Synthetic Test USD"

[[CURRENCIES]]
code="USDTEST"
issuer="${MOCK_ASSET_ISSUER}"
name="Synthetic Test USD Duplicate"
`;
