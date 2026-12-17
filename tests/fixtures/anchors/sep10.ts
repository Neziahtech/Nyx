/**
 * Synthetic SEP-0010 Web Authentication fixtures.
 *
 * Models SEP-0010 §Challenge, §Verification, §Token, and §Error Responses.
 */

import {
  MOCK_ANCHOR_DOMAIN,
  MOCK_CLIENT_ACCOUNT,
  MOCK_SIGNING_KEY,
  MOCK_SYNTHETIC_JWT,
  MOCK_WRONG_SIGNING_KEY,
  TESTNET_PASSPHRASE,
} from "./constants";

export interface Sep10ChallengeFixture {
  /** Base64 placeholder representing a synthetic challenge transaction envelope. */
  transaction: string;
  network_passphrase: string;
  /** Test-only metadata describing the fixture's modelled envelope properties. */
  _meta: {
    sepSection: string;
    signingKey: string;
    clientAccount: string;
    homeDomain: string;
    minTime: number;
    maxTime: number;
  };
}

/**
 * SEP-0010 §Challenge (GET /auth)
 * Happy path: valid challenge shape signed by the anchor's SIGNING_KEY with active timebounds.
 */
export const SEP10_CHALLENGE_VALID: Sep10ChallengeFixture = {
  transaction:
    "AAAAAgAAAABTWU5USEVUSUNfU0VQMTBfVkFMSURfQ0hBTExFTkdFX1hEUg==",
  network_passphrase: TESTNET_PASSPHRASE,
  _meta: {
    sepSection: "SEP-0010 §Challenge",
    signingKey: MOCK_SIGNING_KEY,
    clientAccount: MOCK_CLIENT_ACCOUNT,
    homeDomain: MOCK_ANCHOR_DOMAIN,
    minTime: 1_700_000_000,
    maxTime: 4_102_444_800, // 2100-01-01T00:00:00Z
  },
};

/**
 * SEP-0010 §Verification
 * Failure shape: challenge signed by a key that does not match stellar.toml SIGNING_KEY.
 */
export const SEP10_CHALLENGE_WRONG_SIGNING_KEY: Sep10ChallengeFixture = {
  transaction:
    "AAAAAgAAAABTWU5USEVUSUNfU0VQMTBfV1JPTkdfU0lHTklOR19LRVlfWERS",
  network_passphrase: TESTNET_PASSPHRASE,
  _meta: {
    sepSection: "SEP-0010 §Verification (wrong signing key)",
    signingKey: MOCK_WRONG_SIGNING_KEY,
    clientAccount: MOCK_CLIENT_ACCOUNT,
    homeDomain: MOCK_ANCHOR_DOMAIN,
    minTime: 1_700_000_000,
    maxTime: 4_102_444_800,
  },
};

/**
 * SEP-0010 §Verification
 * Failure shape: challenge whose timebounds have already expired.
 */
export const SEP10_CHALLENGE_EXPIRED_TIMEBOUNDS: Sep10ChallengeFixture = {
  transaction:
    "AAAAAgAAAABTWU5USEVUSUNfU0VQMTBfRVhQSVJFRF9USU1FQk9VTkRTX1hEUg==",
  network_passphrase: TESTNET_PASSPHRASE,
  _meta: {
    sepSection: "SEP-0010 §Verification (expired timebounds)",
    signingKey: MOCK_SIGNING_KEY,
    clientAccount: MOCK_CLIENT_ACCOUNT,
    homeDomain: MOCK_ANCHOR_DOMAIN,
    minTime: 1_577_836_800, // 2020-01-01T00:00:00Z
    maxTime: 1_577_837_700, // 2020-01-01T00:15:00Z (expired)
  },
};

/**
 * SEP-0010 §Token (POST /auth)
 * Happy path: returns a synthetic non-real JWT placeholder.
 */
export const SEP10_TOKEN_RESPONSE = {
  token: MOCK_SYNTHETIC_JWT,
} as const;

/**
 * SEP-0010 §Error Responses
 */
export const SEP10_ERROR_INVALID_SIGNATURE = {
  error: "The provided transaction is not properly signed.",
} as const;
