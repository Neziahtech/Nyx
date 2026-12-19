/**
 * Synthetic SEP-0006 Deposit and Withdrawal API fixtures.
 *
 * Models SEP-0006 §Info, §Deposit, §Withdraw, and §Error Responses.
 */

import { MOCK_ASSET_ISSUER } from "./constants";

/**
 * SEP-0006 §Info (GET /sep6/info)
 */
export const SEP6_INFO_VALID = {
  deposit: {
    USDTEST: {
      enabled: true,
      authentication_required: true,
      min_amount: 10,
      max_amount: 5000,
      fee_fixed: 1,
      fee_percent: 0.25,
      fields: {
        type: {
          description: "Synthetic deposit rail type",
          choices: ["bank_account"],
        },
      },
    },
  },
  withdraw: {
    USDTEST: {
      enabled: true,
      authentication_required: true,
      min_amount: 10,
      max_amount: 5000,
      fee_fixed: 1,
      fee_percent: 0.25,
      types: {
        bank_account: {
          fields: {
            dest: { description: "Synthetic destination account reference" },
          },
        },
      },
    },
  },
  fee: {
    enabled: false,
  },
  transactions: {
    enabled: true,
    authentication_required: true,
  },
  transaction: {
    enabled: true,
    authentication_required: true,
  },
} as const;

/**
 * SEP-0006 §Deposit (GET /sep6/deposit)
 * Synthetic deposit instructions without any real banking details or PII.
 */
export const SEP6_DEPOSIT_INSTRUCTIONS = {
  how: "SYNTHETIC-BANK-REF-0001",
  id: "tx_sep6_dep_001",
  eta: 600,
  min_amount: 10,
  max_amount: 5000,
  fee_fixed: 1,
  fee_percent: 0.25,
  extra_info: {
    message:
      "Synthetic test deposit instructions only. Do not send real funds.",
  },
} as const;

/**
 * SEP-0006 §Withdraw (GET /sep6/withdraw)
 * Synthetic withdrawal instructions pointing to a synthetic anchor account.
 */
export const SEP6_WITHDRAW_INSTRUCTIONS = {
  account_id: MOCK_ASSET_ISSUER,
  memo_type: "text",
  memo: "SYNTHETIC-WDR-0001",
  id: "tx_sep6_wdr_001",
  eta: 600,
  min_amount: 10,
  max_amount: 5000,
  fee_fixed: 1,
  fee_percent: 0.25,
  extra_info: {
    message: "Synthetic test withdrawal instructions only.",
  },
} as const;

/**
 * SEP-0006 §Error Responses
 */
export const SEP6_ERROR_PAYLOADS = {
  badRequest: { error: "Invalid asset_code or amount" },
  authenticationRequired: { type: "authentication_required" },
  customerInfoNeeded: {
    type: "non_interactive_customer_info_needed",
    fields: ["first_name", "last_name"],
  },
  customerInfoStatus: {
    type: "customer_info_status",
    status: "pending",
    more_info_url: "https://anchor.example.test/kyc/status/synthetic",
  },
} as const;
