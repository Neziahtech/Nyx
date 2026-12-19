"use client";

import { useEffect, useState } from "react";
import { stellarConfig } from "../lib/stellar/config";
import { pollSorobanHealth, type RpcHealthResult } from "../lib/stellar/health";

const LABELS: Record<RpcHealthResult["status"], string> = {
  healthy: "RPC healthy", lagging: "RPC lagging", unreachable: "RPC unreachable",
  "wrong-network": "Wrong network", unknown: "Freshness unknown",
};
const TONES: Record<RpcHealthResult["status"], string> = {
  healthy: "bg-green-50 text-green-700", lagging: "bg-amber-50 text-amber-700",
  unreachable: "bg-red-50 text-red-700", "wrong-network": "bg-red-100 text-red-800",
  unknown: "bg-amber-50 text-amber-700",
};

export function RpcHealthBadge() {
  const [result, setResult] = useState<RpcHealthResult>({
    status: "unreachable", checkedAt: null, error: "Not checked yet",
  });
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    const schedule = (delay: number) => {
      if (!stopped && document.visibilityState === "visible") {
        timer = setTimeout(() => void check(), delay);
      }
    };
    const check = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const next = await pollSorobanHealth();
      if (stopped) return;
      setResult(next);
      failures = next.status === "unreachable" ? failures + 1 : 0;
      const base = failures ? Math.min(120_000, 10_000 * 2 ** Math.min(failures, 4)) : 10_000;
      schedule(Math.round(base * (0.9 + Math.random() * 0.2)));
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        if (timer) clearTimeout(timer);
        void check();
      } else if (timer) {
        clearTimeout(timer);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    void check();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // checkedAt is captured when the poll completes, keeping render pure while
  // showing the ledger age relative to the same observation.
  const age = result.ledgerCloseTime !== undefined && result.checkedAt !== null
    ? Math.max(0, Math.floor(result.checkedAt / 1000 - result.ledgerCloseTime))
    : null;

  return (
    <div className="relative">
      <button type="button" aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${TONES[result.status]}`}>
        {LABELS[result.status]}
      </button>
      {expanded && (
        <div className="absolute right-0 z-20 mt-2 w-64 rounded-xl border border-blush-200 bg-white p-3 text-xs shadow-lg">
          <p><span className="font-medium">Endpoint:</span> {new URL(stellarConfig.rpcUrl).host}</p>
          <p className="mt-1"><span className="font-medium">Latest ledger:</span> {result.ledger ?? "Unavailable"}</p>
          <p className="mt-1"><span className="font-medium">Ledger age:</span> {age === null ? "Unavailable" : `${age}s at last check`}</p>
          <p className="mt-1"><span className="font-medium">Network:</span> {result.network ?? "Unverified"} / {stellarConfig.name}</p>
          <p className="mt-1 text-dim">Last checked: {result.checkedAt ? new Date(result.checkedAt).toLocaleTimeString() : "Not yet checked"}</p>
          {result.error && <p className="mt-1 text-danger">{result.error}</p>}
        </div>
      )}
      <span className="sr-only" aria-live="polite">{LABELS[result.status]}. {result.error ?? ""}</span>
    </div>
  );
}
