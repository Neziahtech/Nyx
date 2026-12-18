import type { Balance, ReserveInfo } from "./stellar/account";
import { isValidAddress, subtractAmounts } from "./stellar/validation";

/**
 * Public account summary export.
 *
 * This module builds the shareable JSON document from an explicit allowlist
 * of public fields. It never spreads a wallet, session, or keystore object,
 * so extra fields on the input cannot leak into the output.
 */

export const ACCOUNT_SUMMARY_SCHEMA_VERSION = 1;

export interface AccountSummaryInput {
  network: string;
  publicKey: string;
  label?: string | null;
  funded: boolean;
  balances: Balance[];
  reserve: ReserveInfo | null;
  /** When the balances were fetched, as an ISO timestamp or epoch ms. */
  balancesAsOf?: string | number | null;
  exportedAt?: Date | string;
  buildCommit?: string | null;
}

export interface AccountSummaryBalance {
  code: string;
  issuer: string | null;
  total: string;
  spendable: string;
  reserve: string | null;
}

export interface AccountSummaryTrustline {
  code: string;
  issuer: string;
  balance: string;
  limit: string | null;
}

export interface AccountSummary {
  schemaVersion: number;
  kind: "nyx-public-account-summary";
  network: string;
  publicKey: string;
  label: string | null;
  funded: boolean;
  balances: AccountSummaryBalance[];
  trustlines: AccountSummaryTrustline[];
  reserve: {
    baseReserveXlm: string;
    perEntryReserveXlm: string;
    subentryCount: number;
    totalReserved: string;
  } | null;
  balancesAsOf: string | null;
  exportedAt: string;
  buildCommit: string | null;
}

const DECIMAL = /^\d+(\.\d{1,7})?$/;

function exactAmount(value: string, field: string): string {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    throw new Error(`Cannot export: ${field} is not an exact decimal amount.`);
  }
  return value;
}

function isoTime(value: Date | string | number): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Cannot export: timestamp is not valid.");
  }
  return date.toISOString();
}

/**
 * Build the versioned public summary. Amounts stay as the exact decimal
 * strings Horizon returned; nothing is converted through a float.
 */
export function buildAccountSummary(input: AccountSummaryInput): AccountSummary {
  if (!isValidAddress(input.publicKey)) {
    throw new Error("Cannot export: public key is not a valid account address.");
  }
  const network = input.network.trim();
  if (!network) throw new Error("Cannot export: network is missing.");

  const balances: AccountSummaryBalance[] = [];
  const trustlines: AccountSummaryTrustline[] = [];

  if (input.funded) {
    for (const balance of input.balances) {
      const total = exactAmount(balance.total, "balance total");
      if (balance.assetCode === "native") {
        const reserve = input.reserve
          ? exactAmount(input.reserve.totalReserved, "reserved XLM")
          : null;
        balances.push({
          code: "XLM",
          issuer: null,
          total,
          spendable: reserve ? subtractAmounts(total, reserve) : total,
          reserve,
        });
        continue;
      }
      if (!balance.assetIssuer || !isValidAddress(balance.assetIssuer)) {
        throw new Error("Cannot export: an issued asset has no valid issuer.");
      }
      const limit =
        balance.limit === undefined
          ? null
          : exactAmount(balance.limit, "trustline limit");
      balances.push({
        code: balance.assetCode,
        issuer: balance.assetIssuer,
        total,
        spendable: total,
        reserve: null,
      });
      trustlines.push({
        code: balance.assetCode,
        issuer: balance.assetIssuer,
        balance: total,
        limit,
      });
    }
  }

  const label = input.label?.trim() ? input.label.trim() : null;
  const buildCommit =
    input.buildCommit && input.buildCommit !== "local" ? input.buildCommit : null;

  return {
    schemaVersion: ACCOUNT_SUMMARY_SCHEMA_VERSION,
    kind: "nyx-public-account-summary",
    network,
    publicKey: input.publicKey,
    label,
    funded: input.funded,
    balances,
    trustlines,
    reserve:
      input.funded && input.reserve
        ? {
            baseReserveXlm: exactAmount(input.reserve.baseReserveXlm, "base reserve"),
            perEntryReserveXlm: exactAmount(
              input.reserve.perEntryReserveXlm,
              "per-entry reserve"
            ),
            subentryCount: input.reserve.subentryCount,
            totalReserved: exactAmount(input.reserve.totalReserved, "reserved XLM"),
          }
        : null,
    balancesAsOf:
      input.funded && input.balancesAsOf != null ? isoTime(input.balancesAsOf) : null,
    exportedAt: isoTime(input.exportedAt ?? new Date()),
    buildCommit,
  };
}

/** Short public fingerprint for filenames. Never contains secret material. */
export function accountSummaryFilename(network: string, publicKey: string): string {
  const safeNetwork = network
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-");
  const fingerprint = `${publicKey.slice(0, 4)}-${publicKey.slice(-4)}`;
  return `nyx-account-summary-${safeNetwork}-${fingerprint}.json`;
}

export function serializeAccountSummary(summary: AccountSummary): string {
  return `${JSON.stringify(summary, null, 2)}\n`;
}
