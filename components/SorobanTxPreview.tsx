"use client";

import { useMemo, useState } from "react";
import { Asset } from "@stellar/stellar-sdk";

import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { useWallet } from "./WalletProvider";
import { stellarConfig } from "../lib/stellar/config";
import {
  inspectSorobanTransaction,
  type InspectedDelegate,
  type InspectedInvocation,
  type SorobanInspection,
} from "../lib/soroban/inspect";

/**
 * Paste-XDR Soroban transaction inspector (issue #69).
 *
 * Read-only by construction: it decodes locally via
 * `lib/soroban/inspect.ts`, offers no signing/submission affordance, and
 * makes no network calls. When the envelope cannot be fully decoded it
 * shows an explicit cannot-review state instead of a partial preview.
 */
export function SorobanTxPreview({
  initialXdr = "",
  signerAddress,
  currentLedger,
  userAssetContractIds,
}: {
  initialXdr?: string;
  signerAddress?: string;
  currentLedger?: number;
  userAssetContractIds?: string[];
}) {
  const { publicKey, balances } = useWallet();
  const [xdrText, setXdrText] = useState(initialXdr);
  // Default risk context from the unlocked wallet: signer = connected
  // account, held assets = their SAC contract ids. Explicit props win
  // (tests, future signing surface).
  const effectiveSigner = signerAddress ?? publicKey ?? undefined;
  const effectiveAssetContracts = useMemo(() => {
    if (userAssetContractIds) return userAssetContractIds;
    return balances.flatMap((b) => {
      try {
        const asset =
          b.assetCode === "native"
            ? Asset.native()
            : b.assetIssuer
              ? new Asset(b.assetCode, b.assetIssuer)
              : null;
        return asset ? [asset.contractId(stellarConfig.networkPassphrase)] : [];
      } catch {
        return [];
      }
    });
  }, [userAssetContractIds, balances]);
  const [copied, setCopied] = useState(false);

  const inspection: SorobanInspection | null = useMemo(() => {
    if (!xdrText.trim()) return null;
    return inspectSorobanTransaction(xdrText, {
      signerAddress: effectiveSigner,
      currentLedger,
      userAssetContractIds: effectiveAssetContracts,
    });
  }, [xdrText, effectiveSigner, currentLedger, effectiveAssetContracts]);

  const copyRaw = () => {
    void navigator.clipboard
      .writeText(xdrText.trim())
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => setCopied(false));
  };

  return (
    <Card>
      <CardTitle>Inspect a Soroban transaction</CardTitle>
      <p className="text-sm text-dim">
        Paste a transaction envelope XDR to see exactly what it would do — the contract
        call, who must authorise it, what it reads and writes, and what it costs.
        Inspection is local and read-only: Nyx does not sign, submit, or send anything to
        the network from here.
      </p>
      <label
        htmlFor="soroban-inspect-xdr"
        className="mt-4 block text-sm font-medium text-ink"
      >
        Transaction envelope XDR
      </label>
      <textarea
        id="soroban-inspect-xdr"
        value={xdrText}
        onChange={(e) => setXdrText(e.target.value)}
        rows={4}
        spellCheck={false}
        autoComplete="off"
        placeholder="AAAAAgAAAAA…"
        className="mt-1 w-full break-all rounded-xl border border-blush-200 bg-white px-3 py-2 font-mono text-xs text-ink outline-none placeholder:text-dim/60 focus:ring-2 focus:ring-blush-400"
      />

      {inspection && !inspection.canReview && (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-danger/30 bg-danger/5 p-4"
        >
          <p className="text-sm font-medium text-danger">
            Cannot fully decode — do not sign this
          </p>
          <p className="mt-1 text-sm text-ink">{inspection.cannotReviewReason}</p>
          <p className="mt-1 text-xs text-dim">
            There is deliberately no approve action here, and a transaction Nyx cannot
            fully explain must never get one.
          </p>
        </div>
      )}

      {inspection?.warnings.map((warning) => (
        <div
          key={`${warning.code}-${warning.detail}`}
          role="alert"
          className={`mt-3 rounded-xl border p-3 ${
            warning.severity === "danger"
              ? "border-danger/30 bg-danger/5"
              : "border-blush-200 bg-blush-50"
          }`}
        >
          <p className="text-sm font-medium text-ink">{warning.title}</p>
          <p className="mt-0.5 text-sm text-dim">{warning.detail}</p>
        </div>
      ))}

      {inspection?.canReview && inspection.call && (
        <div className="mt-4 flex flex-col gap-2">
          <Section title="Call" defaultOpen>
            <p className="text-sm text-ink">{inspection.call.summary}</p>
            {inspection.sourceAccount && (
              <Detail label="Source account" value={inspection.sourceAccount} mono />
            )}
            {inspection.feeBumpSourceAccount && (
              <Detail
                label="Fee-bump payer"
                value={inspection.feeBumpSourceAccount}
                mono
              />
            )}
            {inspection.call.args.length > 0 && (
              <ul className="mt-2 space-y-1">
                {inspection.call.args.map((arg, i) => (
                  <li key={i} className="text-sm text-dim">
                    Argument {i + 1} ({arg.typeLabel}):{" "}
                    <span className="break-all font-mono text-xs text-ink">
                      {arg.display}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {inspection.otherOperations.length > 0 && (
            <Section
              title={`Other operations in this transaction (${inspection.otherOperations.length})`}
              defaultOpen
            >
              <p className="text-sm text-dim">
                Signing executes these together with the contract call — they are part of
                what you would approve.
              </p>
              <ul className="mt-2 space-y-2">
                {inspection.otherOperations.map((op) => (
                  <li key={op.index} className="text-sm text-ink">
                    <Badge tone="danger">{op.type}</Badge> <span>{op.summary}</span>
                    {op.sourceAccount && (
                      <Detail label="Operation source" value={op.sourceAccount} mono />
                    )}
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title={`Authorisations (${inspection.authEntries.length})`}>
            {inspection.authEntries.length === 0 ? (
              <p className="text-sm text-dim">
                No authorisation entries are attached to this invocation.
              </p>
            ) : (
              <ul className="space-y-3">
                {inspection.authEntries.map((entry, i) => (
                  <li key={i}>
                    <p className="text-sm text-ink">{entry.explanation}</p>
                    <Detail label="Authoriser" value={entry.authorizer} mono />
                    {entry.nonce !== undefined && (
                      <Detail label="Nonce" value={entry.nonce} />
                    )}
                    {entry.signatureExpirationLedger !== undefined && (
                      <Detail
                        label="Signature expiry"
                        value={`ledger ${entry.signatureExpirationLedger}${
                          entry.ledgersUntilExpiry !== undefined
                            ? ` (${entry.ledgersUntilExpiry} ledgers from now)`
                            : ""
                        }${
                          entry.estimatedExpiryAt
                            ? ` · ≈ ${new Date(entry.estimatedExpiryAt).toLocaleString()}`
                            : ""
                        }`}
                      />
                    )}
                    {entry.delegates.length > 0 && (
                      <div className="mt-1">
                        <p className="text-sm font-medium text-danger">
                          Delegate authorisers
                        </p>
                        <DelegateTree delegates={entry.delegates} depth={0} />
                      </div>
                    )}
                    <InvocationTree invocation={entry.rootInvocation} depth={0} />
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title={`Footprint (${inspection.footprint.length})`}>
            {inspection.footprint.length === 0 ? (
              <p className="text-sm text-dim">Empty footprint.</p>
            ) : (
              <ul className="space-y-2">
                {inspection.footprint.map((entry, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm">
                    <Badge tone={entry.access === "write" ? "danger" : "neutral"}>
                      {entry.access}
                    </Badge>
                    <span className="text-ink">
                      {entry.label}{" "}
                      <span className="break-all text-dim">— {entry.detail}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {inspection.fees && (
            <Section title="Fees">
              <Detail
                label="Total fee"
                value={`${inspection.fees.totalFeeXlm} XLM (${inspection.fees.totalFeeStroops} stroops)`}
              />
              <Detail
                label="Resource fee"
                value={`${inspection.fees.resourceFeeXlm} XLM (${inspection.fees.resourceFeeStroops} stroops)`}
              />
              <Detail
                label="Inclusion fee"
                value={`${inspection.fees.inclusionFeeStroops} stroops`}
              />
              {inspection.fees.feeBumpFeeStroops && (
                <Detail
                  label="Fee-bump outer fee"
                  value={`${inspection.fees.feeBumpFeeStroops} stroops`}
                />
              )}
              <Detail
                label="Resources"
                value={`${inspection.fees.instructions} instructions · ${inspection.fees.diskReadBytes} read bytes · ${inspection.fees.writeBytes} write bytes`}
              />
            </Section>
          )}
        </div>
      )}

      {xdrText.trim() && (
        <details className="mt-4">
          <summary className="cursor-pointer text-sm font-medium text-ink">
            Raw XDR
          </summary>
          <p className="mt-2 break-all rounded-xl border border-blush-200 bg-blush-50 p-3 font-mono text-xs text-dim">
            {xdrText.trim()}
          </p>
          <div className="mt-2">
            <Button variant="ghost" onClick={copyRaw}>
              {copied ? "Copied" : "Copy raw XDR"}
            </Button>
          </div>
        </details>
      )}
    </Card>
  );
}

function Section({
  title,
  defaultOpen = false,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  return (
    <details open={defaultOpen} className="rounded-xl border border-blush-200 px-3 py-2">
      <summary className="cursor-pointer text-sm font-medium text-ink">{title}</summary>
      <div className="mt-2">{children}</div>
    </details>
  );
}

function Detail({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <p className="mt-1 text-sm text-dim">
      {label}:{" "}
      <span className={`break-all text-ink ${mono ? "font-mono text-xs" : ""}`}>
        {value}
      </span>
    </p>
  );
}

function InvocationTree({
  invocation,
  depth,
}: {
  invocation: InspectedInvocation;
  depth: number;
}) {
  const label = invocation.functionName
    ? `${invocation.functionName}(${invocation.args.map((a) => a.display).join(", ")})`
    : "(authorised call)";
  return (
    <div style={{ marginLeft: depth * 16 }} className="mt-1">
      <p className="break-all text-xs text-dim">
        {"→ "}
        <span className="font-mono text-ink">{label}</span>
        {invocation.contractId && (
          <span className="font-mono"> on {invocation.contractId}</span>
        )}
      </p>
      {invocation.truncated && (
        <p className="text-xs text-danger">
          Deeper sub-invocations are not shown (depth bound reached).
        </p>
      )}
      {invocation.subInvocations.map((sub, i) => (
        <InvocationTree key={i} invocation={sub} depth={depth + 1} />
      ))}
    </div>
  );
}

function DelegateTree({
  delegates,
  depth,
}: {
  delegates: InspectedDelegate[];
  depth: number;
}) {
  return (
    <div style={{ marginLeft: depth * 16 }}>
      {delegates.map((delegate, i) => (
        <div key={i} className="mt-1">
          <p className="break-all text-xs text-dim">
            {"→ delegate "}
            <span className="font-mono text-ink">{delegate.address}</span>
          </p>
          {delegate.truncated && (
            <p className="text-xs text-danger">
              Deeper nested delegates are not shown (depth bound reached).
            </p>
          )}
          <DelegateTree delegates={delegate.nestedDelegates} depth={depth + 1} />
        </div>
      ))}
    </div>
  );
}
