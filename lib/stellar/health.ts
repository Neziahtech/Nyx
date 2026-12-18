import { stellarConfig } from "./config";

export type RpcHealthStatus = "healthy" | "lagging" | "unreachable" | "wrong-network" | "unknown";
export interface RpcHealthResult {
  status: RpcHealthStatus;
  checkedAt: number | null;
  ledger?: number;
  ledgerCloseTime?: number;
  network?: string;
  error?: string;
}
type RpcTransport = (method: string) => Promise<unknown>;
async function defaultTransport(method: string): Promise<unknown> {
  const response = await fetch(stellarConfig.rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [] }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error("RPC endpoint returned an HTTP error.");
  const payload: unknown = await response.json();
  if (!payload || typeof payload !== "object" || !("result" in payload)) throw new Error("RPC endpoint returned an invalid response.");
  return (payload as { result: unknown }).result;
}
export async function pollSorobanHealth(transport: RpcTransport = defaultTransport, now = Date.now()): Promise<RpcHealthResult> {
  try {
    const [health, ledger, network] = await Promise.all([
      transport("getHealth"), transport("getLatestLedger"), transport("getNetwork"),
    ]);
    if (!health || typeof health !== "object" || (health as { status?: unknown }).status !== "healthy") throw new Error("RPC health check did not report healthy.");
    if (!ledger || typeof ledger !== "object" || typeof (ledger as { sequence?: unknown }).sequence !== "number" || !Number.isFinite((ledger as { sequence: number }).sequence)) throw new Error("RPC returned an invalid latest-ledger response.");
    const networkInfo = network && typeof network === "object" ? network as { passphrase?: unknown } : {};
    if (typeof networkInfo.passphrase !== "string") throw new Error("RPC did not report its network passphrase.");
    if (networkInfo.passphrase !== stellarConfig.networkPassphrase) return { status: "wrong-network", checkedAt: now, ledger: (ledger as { sequence: number }).sequence, network: "Passphrase mismatch", error: "This RPC endpoint is configured for a different Stellar network." };
    const ledgerInfo = ledger as { sequence: number; closeTime?: unknown };
    const close = typeof ledgerInfo.closeTime === "string" ? Date.parse(ledgerInfo.closeTime) / 1000 : NaN;
    const closeTime = Number.isFinite(close) ? close : undefined;
    const age = closeTime === undefined ? null : Math.max(0, now / 1000 - closeTime);
    // Soroban getLatestLedger commonly omits closeTime. Do not label an endpoint
    // healthy when freshness cannot actually be established.
    const status: RpcHealthStatus =
      age === null ? "unknown" : age > 60 ? "lagging" : "healthy";
    return {
      status,
      checkedAt: now,
      ledger: ledgerInfo.sequence,
      ledgerCloseTime: closeTime,
      network: stellarConfig.name,
      ...(age === null ? { error: "The RPC did not provide a ledger close time; freshness cannot be verified." } : {}),
    };
  } catch (error) {
    return { status: "unreachable", checkedAt: now, error: error instanceof Error ? error.message : "RPC endpoint could not be reached." };
  }
}
