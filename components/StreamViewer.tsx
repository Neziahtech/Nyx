"use client";

import { useMemo, useState } from "react";
import Link from "next/link";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { stellarConfig, streamPayConfig } from "../lib/stellar/config";
import {
  createRpcStreamTransport,
  evaluateClaimReadiness,
  fetchStreamView,
  formatStroops,
  streamPayClaimUrl,
  InvalidStreamReferenceError,
  StreamLookupError,
  StreamNotFoundError,
  WrongStreamContractError,
  type StreamPhase,
  type StreamView,
} from "../lib/stellar/streampay";
import { friendlyErrorMessage } from "../lib/errors";

/**
 * Read-only StreamPay companion panel.
 *
 * Paste a stream id, see exactly what has streamed and what is claimable
 * as-of a stated ledger time, and whether the connected account is the
 * recipient who could claim it. Nyx never signs or submits a claim here —
 * claiming deep-links out to StreamPay until maintainers implement the ADR
 * in docs/architecture.md. Figures refresh only on demand; nothing ticks.
 */

const PHASE_LABEL: Record<StreamPhase, string> = {
  "not-started": "Not started",
  active: "Active",
  paused: "Paused",
  completed: "Completed — fully streamed",
  cancelled: "Cancelled",
  depleted: "Depleted — fully claimed",
};

function formatTimestamp(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 py-2">
      <dt className="text-sm text-dim">{label}</dt>
      <dd className="text-right text-sm font-medium text-ink">{children}</dd>
    </div>
  );
}

export function StreamViewer() {
  const { publicKey, balances } = useWallet();
  const [reference, setReference] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<StreamView | null>(null);

  const transport = useMemo(() => {
    if (stellarConfig.name !== "testnet" || !streamPayConfig.contractId) return null;
    return createRpcStreamTransport({
      rpcUrl: stellarConfig.rpcUrl,
      contractId: streamPayConfig.contractId,
      networkPassphrase: stellarConfig.networkPassphrase,
    });
  }, []);

  if (stellarConfig.name !== "testnet") {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>StreamPay streams</CardTitle>
        <p className="text-sm text-dim">
          The StreamPay companion is testnet-only for now. Switch Nyx to testnet to
          inspect a stream.
        </p>
      </Card>
    );
  }

  if (!transport || !streamPayConfig.contractId) {
    return (
      <Card className="mx-auto max-w-md">
        <CardTitle>StreamPay streams</CardTitle>
        <p className="text-sm text-dim">
          The StreamPay companion is not configured on this deployment yet (no StreamPay
          contract id set), so there is nothing to read streams from.
        </p>
      </Card>
    );
  }

  const lookup = async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await fetchStreamView(transport, reference, {
        configuredContractId: streamPayConfig.contractId,
      });
      setView(next);
    } catch (e) {
      setView(null);
      // Our typed errors are app-authored plain language; anything else goes
      // through the redacting formatter like every other error surface.
      setError(
        e instanceof InvalidStreamReferenceError ||
          e instanceof WrongStreamContractError ||
          e instanceof StreamNotFoundError ||
          e instanceof StreamLookupError
          ? e.message
          : friendlyErrorMessage(e)
      );
    } finally {
      setLoading(false);
    }
  };

  const readiness = view
    ? evaluateClaimReadiness({ view, connectedAccount: publicKey, balances })
    : null;
  const claimUrl = view ? streamPayClaimUrl(streamPayConfig, view.stream.id) : null;
  const asset = view?.stream.asset;

  return (
    <Card className="mx-auto max-w-md">
      <div className="flex items-center justify-between">
        <CardTitle>StreamPay streams</CardTitle>
        <Badge tone="neutral">Read-only</Badge>
      </div>
      <p className="mb-4 text-sm text-dim">
        Inspect a StreamPay stream and check whether anything is claimable. Nyx only reads
        here — claiming happens in StreamPay.
      </p>

      <div className="flex flex-col gap-3">
        <Input
          label="Stream id"
          placeholder="e.g. 42"
          value={reference}
          onChange={(e) => {
            setReference(e.target.value);
            // Editing the id invalidates whatever is displayed: the view
            // and readiness below belong to the previous reference and
            // must not sit under a different stream id.
            setView(null);
            setError(null);
          }}
          hint="The numeric stream id from StreamPay."
        />
        <Button
          onClick={() => void lookup()}
          disabled={loading || reference.trim() === ""}
        >
          {loading ? "Looking up…" : view ? "Refresh" : "Look up stream"}
        </Button>
        {error && (
          <p
            role="alert"
            className="rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger"
          >
            {error}
          </p>
        )}
      </div>

      {view && asset && readiness && (
        <div className="mt-5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-ink">
              Stream #{view.stream.id.toString()}
            </h3>
            <Badge tone={view.phase === "active" ? "success" : "neutral"}>
              {PHASE_LABEL[view.phase]}
              {view.pauseStateUnknown && view.phase === "active"
                ? " (pause state unknown)"
                : ""}
            </Badge>
          </div>

          <dl className="mt-2 divide-y divide-blush-200">
            <Row label="Sender">
              <span className="break-all font-mono text-xs">{view.stream.sender}</span>
            </Row>
            <Row label="Recipient">
              <span className="break-all font-mono text-xs">{view.stream.recipient}</span>
            </Row>
            <Row label="Asset">
              {asset.code}
              {asset.issuer && (
                <span className="block break-all font-mono text-xs font-normal text-dim">
                  {asset.issuer === asset.contractId
                    ? `unverified contract token ${asset.contractId}`
                    : `issuer ${asset.issuer}`}
                </span>
              )}
            </Row>
            <Row label="Total">
              {formatStroops(view.stream.totalStroops, asset.decimals)} {asset.code}
            </Row>
            <Row label="Streamed so far">
              {formatStroops(view.accruedStroops, asset.decimals)} {asset.code}
            </Row>
            <Row label="Already claimed">
              {formatStroops(view.stream.claimedStroops, asset.decimals)} {asset.code}
            </Row>
            <Row label="Claimable now">
              {formatStroops(view.claimableStroops, asset.decimals)} {asset.code}
              {view.pauseStateUnknown && (
                <span role="note" className="mt-1 block text-xs font-normal text-danger">
                  ⚠ Pause state unknown — the contract does not expose whether this stream
                  is paused, so this figure may read high if it is.
                </span>
              )}
            </Row>
            <Row label="Starts">{formatTimestamp(view.stream.startTime)}</Row>
            <Row label="Ends">{formatTimestamp(view.stream.endTime)}</Row>
          </dl>

          <p className="mt-3 text-xs text-dim">
            Figures as of ledger time {formatTimestamp(view.asOfLedgerTime)}
            {view.asOfLedgerSequence !== undefined &&
              ` (ledger ${view.asOfLedgerSequence})`}
            . Refresh to re-read; amounts never tick locally.
          </p>

          <h3 className="mt-5 text-sm font-semibold text-ink">Claim readiness</h3>
          <ul className="mt-2 flex flex-col gap-2">
            {readiness.checks.map((check) => (
              <li key={check.id} className="flex items-start gap-2 text-sm">
                <span
                  aria-hidden
                  className={
                    check.state === "pass"
                      ? "text-success"
                      : check.state === "blocked"
                        ? "text-danger"
                        : "text-dim"
                  }
                >
                  {check.state === "pass" ? "✓" : check.state === "blocked" ? "✕" : "?"}
                </span>
                <span className="text-ink">
                  {check.message}{" "}
                  {check.trustlinesLink && (
                    <Link
                      href="/trustlines"
                      className="font-medium text-blush-500 hover:text-blush-600"
                    >
                      Manage trustlines →
                    </Link>
                  )}
                </span>
              </li>
            ))}
          </ul>

          <div className="mt-5 rounded-xl bg-blush-100 px-4 py-3 text-sm text-ink">
            {readiness.ready ? (
              <>
                Everything checks out. Claiming itself happens in StreamPay — Nyx does not
                sign or submit claims.{" "}
              </>
            ) : (
              <>Resolve the blockers above, then claim in StreamPay. </>
            )}
            {claimUrl ? (
              <a
                href={claimUrl}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-blush-500 hover:text-blush-600"
              >
                Open this stream in StreamPay →
              </a>
            ) : (
              <span>Open StreamPay to claim.</span>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
