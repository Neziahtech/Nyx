/**
 * Synthetic SEP-0024 Hosted Deposit and Withdrawal fixtures.
 *
 * Models SEP-0024 §Info, §Deposit, §Withdraw, §Single Historical Transaction,
 * §Transaction Statuses, and §Error Responses.
 */

import { MOCK_ANCHOR_ORIGIN, MOCK_CLIENT_ACCOUNT } from "./constants";

/**
 * SEP-0024 §Transaction Statuses
 * Full union of SEP-0024 transaction status values.
 */
export const SEP24_STATUS_VALUES = [
  "incomplete",
  "pending_user_transfer_start",
  "pending_user_transfer_complete",
  "pending_external",
  "pending_anchor",
  "pending_stellar",
  "pending_trust",
  "pending_user",
  "completed",
  "refunded",
  "expired",
  "no_market",
  "too_small",
  "too_large",
  "error",
] as const;

export type Sep24TransactionStatus = (typeof SEP24_STATUS_VALUES)[number];

/**
 * SEP-0024 §Info (GET /sep24/info)
 */
export const SEP24_INFO_VALID = {
  deposit: {
    USDTEST: {
      enabled: true,
      min_amount: 10,
      max_amount: 10000,
      fee_fixed: 1.5,
      fee_percent: 0.5,
    },
  },
  withdraw: {
    USDTEST: {
      enabled: true,
      min_amount: 10,
      max_amount: 10000,
      fee_fixed: 1.5,
      fee_percent: 0.5,
    },
  },
  fee: {
    enabled: false,
  },
  features: {
    account_creation: false,
    claimable_balances: false,
  },
} as const;

/**
 * SEP-0024 §Deposit (POST /sep24/transactions/deposit/interactive)
 */
export const SEP24_INTERACTIVE_DEPOSIT_VALID = {
  type: "interactive_customer_info_needed",
  url: `${MOCK_ANCHOR_ORIGIN}/sep24/interactive/deposit?tx=tx_dep_001`,
  id: "tx_dep_001",
} as const;

/**
 * SEP-0024 §Withdraw (POST /sep24/transactions/withdraw/interactive)
 */
export const SEP24_INTERACTIVE_WITHDRAW_VALID = {
  type: "interactive_customer_info_needed",
  url: `${MOCK_ANCHOR_ORIGIN}/sep24/interactive/withdraw?tx=tx_wdr_001`,
  id: "tx_wdr_001",
} as const;

export interface Sep24TransactionPayload {
  transaction: {
    id: string;
    kind: "deposit" | "withdrawal";
    status: Sep24TransactionStatus;
    status_eta?: number;
    more_info_url: string;
    amount_in?: string;
    amount_out?: string;
    amount_fee?: string;
    started_at: string;
    completed_at?: string;
    stellar_transaction_id?: string;
    to?: string;
    message?: string;
  };
}

/**
 * SEP-0024 §Single Historical Transaction (GET /sep24/transaction)
 * Payloads covering every status in the SEP-0024 status union.
 */
export const SEP24_STATUS_PAYLOADS: Record<
  Sep24TransactionStatus,
  Sep24TransactionPayload
> = Object.fromEntries(
  SEP24_STATUS_VALUES.map((status) => [
    status,
    {
      transaction: {
        id: `tx_sep24_${status}`,
        kind: "deposit" as const,
        status,
        more_info_url: `${MOCK_ANCHOR_ORIGIN}/sep24/tx/tx_sep24_${status}`,
        amount_in: "100.00",
        amount_out: "98.00",
        amount_fee: "2.00",
        started_at: "2026-01-01T00:00:00Z",
        ...(status === "completed"
          ? {
              completed_at: "2026-01-01T00:05:00Z",
              stellar_transaction_id:
                "0000000000000000000000000000000000000000000000000000000000000001",
              to: MOCK_CLIENT_ACCOUNT,
            }
          : {}),
        ...(status === "error"
          ? { message: "Synthetic anchor processing error." }
          : {}),
      },
    },
  ]),
) as Record<Sep24TransactionStatus, Sep24TransactionPayload>;

/**
 * SEP-0024 §Error Responses
 */
export const SEP24_ERROR_PAYLOADS = {
  badRequest: { error: "Unsupported asset_code" },
  unauthorized: { error: "Authentication required (SEP-10 JWT missing)" },
  notFound: { error: "Transaction not found" },
} as const;
