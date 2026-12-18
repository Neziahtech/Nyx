import { explorerTxUrl, stellarConfig } from "../stellar/config";
import type { HistoryEntry } from "../stellar/payments";

/**
 * Plain-text receipt for one history entry.
 *
 * The receipt is bounded on purpose: it proves this one payment and
 * carries nothing else. No balance, no secret material, and no other
 * entry can appear in it, because the formatter only reads the fields
 * below from the single entry it is given.
 */

export interface ReceiptOptions {
  /** The wallet's own public key, used to label self-payments. */
  accountAddress?: string;
  /** Network name for the first line. Defaults to the active config. */
  networkName?: string;
  /** Explorer link for the hash. Defaults to the config-derived URL. */
  explorerUrl?: string;
  /** Locale for the local-time line. Defaults to the runtime locale. */
  locale?: string;
  /** Time zone for the local-time line. Defaults to the runtime zone. */
  timeZone?: string;
}

/** Keep a value on one line so it cannot forge extra receipt fields. */
function singleLine(value: string): string {
  return value.replace(/[\r\n\t]+/g, " ").trim();
}

/**
 * Quote a memo so newlines or receipt-like text inside it stay inside the
 * memo field. JSON string escaping turns a real newline into the two
 * characters `\n`, so a memo can never start a fake `Amount:` line.
 */
function quotedMemo(memo: string): string {
  return JSON.stringify(memo);
}

export function formatHistoryReceipt(
  entry: HistoryEntry,
  options: ReceiptOptions = {}
): string {
  const network = singleLine(options.networkName ?? stellarConfig.name);
  const explorer = options.explorerUrl ?? explorerTxUrl(entry.hash);
  const asset = entry.assetCode === "native" ? "XLM" : singleLine(entry.assetCode);
  const selfPayment =
    options.accountAddress !== undefined && entry.counterparty === options.accountAddress;

  const when = new Date(entry.createdAt);
  const isoTime = Number.isNaN(when.getTime())
    ? singleLine(entry.createdAt)
    : when.toISOString();
  const localTime = Number.isNaN(when.getTime())
    ? singleLine(entry.createdAt)
    : when.toLocaleString(options.locale, {
        timeZone: options.timeZone,
        timeZoneName: "short",
      });

  const direction = selfPayment
    ? "Self-payment"
    : entry.direction === "sent"
      ? "Sent"
      : "Received";
  const counterpartyLabel = selfPayment
    ? "Account"
    : entry.direction === "sent"
      ? "To"
      : "From";

  const lines = [
    entry.successful
      ? `Nyx payment receipt (Stellar ${network})`
      : `FAILED Nyx payment receipt (Stellar ${network})`,
    `Status: ${entry.successful ? "Successful" : "FAILED"}`,
  ];
  if (!entry.successful) {
    lines.push("This payment did not go through. No funds moved for this entry.");
  }
  lines.push(`Direction: ${direction}`, `Amount: ${singleLine(entry.amount)} ${asset}`);
  if (entry.assetCode !== "native" && entry.assetIssuer) {
    lines.push(`Asset issuer: ${singleLine(entry.assetIssuer)}`);
  }
  lines.push(
    `${counterpartyLabel}: ${singleLine(entry.counterparty)}`,
    `Memo: ${entry.memo ? quotedMemo(entry.memo) : "(none)"}`,
    `Time (UTC): ${isoTime}`,
    `Time (local): ${localTime}`,
    `Transaction hash: ${singleLine(entry.hash)}`,
    `Explorer: ${singleLine(explorer)}`
  );
  return lines.join("\n");
}
