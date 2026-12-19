/** Safe, plain-language guidance for common Stellar transaction result codes. */
export interface HistoryFailureExplanation { cause: string; nextStep: string; }
const EXPLANATIONS: Record<string, HistoryFailureExplanation> = {
  tx_failed: { cause: "One or more operations in this transaction failed.", nextStep: "Review the operation details and try again after correcting the issue." },
  tx_insufficient_balance: { cause: "The account did not have enough XLM for the payment, network fee, and reserve.", nextStep: "Add XLM or reduce the amount, then try again." },
  tx_bad_seq: { cause: "The account sequence changed before the transaction was accepted.", nextStep: "Refresh your account activity and prepare the transaction again." },
  tx_insufficient_fee: { cause: "The offered network fee was too low.", nextStep: "Wait briefly and submit again with the current network fee." },
  tx_too_late: { cause: "The transaction expired before it was included in the ledger.", nextStep: "Prepare and confirm a fresh transaction." },
  tx_bad_auth: { cause: "The network rejected the transaction signature or authorization.", nextStep: "Unlock the correct account and authorize a new transaction." },
  tx_no_source_account: { cause: "The source account was not found on this network.", nextStep: "Check that the wallet is connected to the intended Stellar network and that the account is funded." },
  tx_too_early: { cause: "The transaction's time bounds did not allow it to be processed yet.", nextStep: "Wait until its valid time window or prepare a new transaction." },
};
export function explainHistoryFailure(code?: string): HistoryFailureExplanation {
  if (!code || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) return { cause: "The network did not provide a recognized failure reason.", nextStep: "Check the transaction in the explorer before trying again." };
  return EXPLANATIONS[code] ?? { cause: "The network rejected this transaction for a reason Nyx does not yet recognize.", nextStep: "Check the transaction in the explorer or share its result code with support." };
}
