import { Horizon } from "@stellar/stellar-sdk";

import { horizon, withTimeout } from "./client";
import { describeHorizonReadError, horizonStatus, withReadRetry } from "./retry";
import {
  computeReserveBreakdown,
  ESTIMATED_BASE_RESERVE_STROOPS,
  type NetworkReserveParams,
  type RawReserveAccount,
  type ReserveBreakdown,
} from "./reserves";
import { stroopsToAmount } from "./validation";

/**
 * Loading accounts, balances, and reserve information from Horizon.
 */

/** The raw Horizon account record (what `.accounts().accountId().call()` returns). */
export type AccountRecord = Horizon.ServerApi.AccountRecord;

/** Thrown when the account does not exist on-chain yet. */
export class AccountNotFundedError extends Error {
  constructor(publicKey: string) {
    super(
      `This account (${publicKey.slice(0, 8)}…${publicKey.slice(-4)}) does not ` +
        "exist on the network yet. On testnet, fund it with Friendbot to get started."
    );
    this.name = "AccountNotFundedError";
  }
}

/**
 * Load an account from Horizon.
 *
 * @throws {AccountNotFundedError} If the account does not exist on this network.
 * @throws {Error} If the Horizon request fails or times out.
 */
export async function loadAccount(publicKey: string): Promise<AccountRecord> {
  try {
    // Reads are safe to repeat, so transient 429/5xx failures get retried.
    return await withReadRetry(() =>
      withTimeout(horizon.accounts().accountId(publicKey).call())
    );
  } catch (error) {
    if (horizonStatus(error) === 404) throw new AccountNotFundedError(publicKey);
    throw new Error(describeHorizonReadError(error));
  }
}

/** A display-ready balance row. */
export interface Balance {
  /** "native" for XLM, otherwise the asset code (e.g. "USDC"). */
  assetCode: string;
  /** Issuer address for issued assets; undefined for XLM. */
  assetIssuer?: string;
  /** Total balance held, as a decimal string. */
  total: string;
  /** Trustline limit, as a decimal string; undefined for XLM. */
  limit?: string;
  /** Amount committed to open offers selling this asset. */
  sellingLiabilities?: string;
  /** Amount this account is set to receive from open offers. */
  buyingLiabilities?: string;
  /** Available-to-send after reserves (XLM) and selling liabilities. */
  available?: string;
}

/** Shape shared by the native and issued-asset members of Horizon's balance union. */
interface RawBalanceLine {
  asset_type: string;
  balance: string;
  limit?: string;
  asset_code?: string;
  asset_issuer?: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
}

/**
 * Extract XLM and issued-asset balances from a loaded account.
 * Liquidity-pool share entries are skipped (Nyx does not trade pools yet).
 */
export function getBalances(
  account: AccountRecord,
  breakdown?: ReserveBreakdown
): Balance[] {
  const lines = account.balances as unknown as RawBalanceLine[];
  return lines
    .filter((b) => b.asset_type !== "liquidity_pool")
    .map((b) => {
      const avail = breakdown?.assets.find(
        (a) =>
          a.assetCode === (b.asset_type === "native" ? "native" : b.asset_code) &&
          (a.assetIssuer ?? undefined) === b.asset_issuer
      );
      const common = {
        sellingLiabilities: b.selling_liabilities ?? "0",
        buyingLiabilities: b.buying_liabilities ?? "0",
        available: avail?.available ?? b.balance,
      };
      if (b.asset_type === "native") {
        return { assetCode: "native", total: b.balance, ...common };
      }
      return {
        assetCode: b.asset_code ?? "?",
        assetIssuer: b.asset_issuer,
        total: b.balance,
        limit: b.limit,
        ...common,
      };
    });
}

/**
 * Reserve summary for display. Exact math lives in `reserves.ts`
 * (issue #52): minimum balance = (2 + subentries − sponsored +
 * sponsoring) × base reserve, with the base reserve read from Horizon
 * ledger data. When params are unavailable the breakdown is computed
 * with the labelled estimated fallback — never silently hard-coded.
 */
export interface ReserveInfo {
  /** Account component: 2 × base reserve, in XLM. */
  baseReserveXlm: string;
  /** Reserve per sub-entry (the base reserve), in XLM. */
  perEntryReserveXlm: string;
  subentryCount: number;
  /** Minimum balance locked in reserves, decimal string. */
  totalReserved: string;
  /** True when base reserve is the estimated fallback. */
  estimated?: boolean;
  breakdown?: ReserveBreakdown;
}

/**
 * Compute reserve info. Pass live `params` from
 * `fetchNetworkReserveParams()`; without them the result is estimated
 * and says so.
 */
export function getReserveInfo(
  account: AccountRecord,
  params?: Pick<NetworkReserveParams, "baseReserveStroops" | "estimated">
): ReserveInfo {
  const breakdown = computeReserveBreakdown(
    account as unknown as RawReserveAccount,
    params ?? {
      baseReserveStroops: ESTIMATED_BASE_RESERVE_STROOPS,
      estimated: true,
    }
  );
  return {
    baseReserveXlm: stroopsToAmount(breakdown.accountComponentStroops),
    perEntryReserveXlm: breakdown.baseReserve,
    subentryCount: breakdown.subentryCount,
    totalReserved: breakdown.minimumBalanceStroops
      .toString()
      .padStart(8, "0")
      .replace(/(\d+)(\d{7})$/, "$1.$2"),
    estimated: breakdown.estimated,
    breakdown,
  };
}
