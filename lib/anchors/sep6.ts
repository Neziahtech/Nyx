import { authenticateWithAnchor, isSafeAnchorUrl, safeAnchorText } from "./auth";
import {
  AnchorError,
  savePendingRecord,
  safeAnchorText as safeText,
  validateAnchorConfig,
  type AnchorConfig,
  type AnchorDirection,
  type Sep24Deps,
} from "./sep24";
import { isValidAmount, isValidMemo } from "../stellar/validation";

/**
 * SEP-6 API deposit/withdraw (issue #61).
 *
 * Non-interactive path for anchors that allowlist TRANSFER_SERVER (SEP-6):
 * the same SEP-10 JWT authenticates the request, Nyx POSTs the transaction
 * fields, and the anchor returns a transaction id and status. Nothing is
 * hosted by Nyx and the transaction id is persisted locally with the same
 * recovery rules as SEP-24, so a reload never loses a transfer in flight.
 */

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface Sep6Transaction {
  id: string;
  status: string;
  kind?: string;
  moreInfoUrl?: string;
}

export interface Sep6StartRequest {
  direction: AnchorDirection;
  assetCode: string;
  account: string;
  amount?: string;
  memo?: string;
}

function sep6Base(config: AnchorConfig): URL {
  validateAnchorConfig(config);
  if (!config.sep6TransferServer) {
    throw new AnchorError(
      "sep6_unavailable",
      "This anchor does not offer the SEP-6 API flow in Nyx."
    );
  }
  let url: URL;
  try {
    url = new URL(config.sep6TransferServer);
  } catch {
    throw new AnchorError(
      "invalid_config",
      "The anchor SEP-6 server is not a valid URL."
    );
  }
  if (!isSafeAnchorUrl(url) || url.username || url.password) {
    throw new AnchorError(
      "invalid_config",
      "The anchor SEP-6 server must be an https URL without embedded credentials."
    );
  }
  return url;
}

function parseTransaction(raw: unknown, idHint?: string): Sep6Transaction {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  const body = raw as Record<string, unknown>;
  const tx =
    typeof body.transaction === "object" && body.transaction !== null
      ? (body.transaction as Record<string, unknown>)
      : body;
  const id = typeof tx.id === "string" ? tx.id.trim() : (idHint ?? "");
  if (!SAFE_ID.test(id)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor did not return a valid transaction id."
    );
  }
  const status = typeof tx.status === "string" ? safeText(tx.status, 64) : "";
  if (!status) {
    throw new AnchorError(
      "invalid_response",
      "The anchor did not return a transaction status."
    );
  }
  const moreInfoUrl =
    typeof tx.more_info_url === "string" && /^https?:\/\//i.test(tx.more_info_url)
      ? tx.more_info_url
      : undefined;
  return {
    id,
    status,
    kind: typeof tx.kind === "string" ? safeAnchorText(tx.kind, 32) : undefined,
    moreInfoUrl,
  };
}

async function sep6Fetch(
  deps: Sep24Deps,
  url: string,
  init: RequestInit,
  unreachable: string
): Promise<Record<string, unknown>> {
  const fetchFn = deps.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url, { ...init, redirect: "error", signal: deps.signal });
  } catch {
    throw new AnchorError("network", unreachable);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new AnchorError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new AnchorError(
      "invalid_response",
      "The anchor returned a response Nyx could not read."
    );
  }
  const record = body as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof record.error === "string" ? safeAnchorText(record.error) : "";
    throw new AnchorError("anchor_error", message || "The anchor refused the request.");
  }
  return record;
}

export class Sep6Client {
  private readonly config: AnchorConfig;
  private readonly deps: Sep24Deps;

  constructor(config: AnchorConfig, deps: Sep24Deps = {}) {
    this.config = config;
    this.deps = deps;
  }

  private token(account: string): Promise<string> {
    if (this.deps.getToken) return this.deps.getToken(account);
    return authenticateWithAnchor(this.config, account, {
      fetchFn: this.deps.fetchFn,
      sign: this.deps.sign,
      signal: this.deps.signal,
    });
  }

  async start(
    req: Sep6StartRequest
  ): Promise<{ transaction: Sep6Transaction; recordId: string }> {
    const base = sep6Base(this.config);
    if (req.direction !== "deposit" && req.direction !== "withdraw") {
      throw new AnchorError("invalid_request", "Choose deposit or withdraw.");
    }
    if (!this.config.assets.some((a) => a.code === req.assetCode)) {
      throw new AnchorError(
        "invalid_request",
        "That asset is not allowlisted for this anchor in Nyx."
      );
    }
    if (req.amount !== undefined && req.amount !== "" && !isValidAmount(req.amount)) {
      throw new AnchorError(
        "invalid_request",
        "Enter a positive amount with at most 7 decimal places."
      );
    }
    if (req.memo !== undefined && req.memo !== "" && !isValidMemo(req.memo)) {
      throw new AnchorError("invalid_request", "Memo must be at most 28 bytes.");
    }

    const token = await this.token(req.account);
    const form = new URLSearchParams();
    form.set("asset_code", req.assetCode);
    form.set("account", req.account);
    if (req.amount) form.set("amount", req.amount.trim());
    if (req.memo) {
      form.set("memo", req.memo);
      form.set("memo_type", "text");
    }
    const url = `${base.toString().replace(/\/+$/, "")}/transactions/${req.direction}`;
    const body = await sep6Fetch(
      this.deps,
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      },
      "Nyx could not reach the anchor to start the transfer. Check your connection and try again."
    );
    const transaction = parseTransaction(body);
    const asset = this.config.assets.find((a) => a.code === req.assetCode);
    const nowMs = this.deps.now?.() ?? Date.now();
    savePendingRecord(
      {
        id: transaction.id,
        anchorId: this.config.id,
        anchorName: this.config.name,
        assetCode: req.assetCode,
        assetIssuer: asset?.issuer,
        direction: req.direction,
        account: req.account,
        amount: req.amount?.trim() ? req.amount.trim() : null,
        memo: req.memo ? req.memo : null,
        createdAt: new Date(nowMs).toISOString(),
        state: "pending",
        protocol: "sep6",
        status: transaction.status,
      },
      [this.config],
      this.deps.storage,
      nowMs
    );
    return { transaction, recordId: transaction.id };
  }

  async transactionStatus(id: string, account: string): Promise<Sep6Transaction> {
    const base = sep6Base(this.config);
    if (!SAFE_ID.test(id)) {
      throw new AnchorError("invalid_request", "That transaction id is not valid.");
    }
    const token = await this.token(account);
    const url = new URL(`${base.toString().replace(/\/+$/, "")}/transaction`);
    url.searchParams.set("id", id);
    const body = await sep6Fetch(
      this.deps,
      url.toString(),
      {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      },
      "Nyx could not reach the anchor to check the transaction status."
    );
    return parseTransaction(body, id);
  }
}
