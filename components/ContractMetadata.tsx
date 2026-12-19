"use client";

import { useState, type FormEvent } from "react";

import { fetchSep41Metadata, type MetadataCallResult, type Sep41Metadata } from "../lib/soroban/metadata";
import { isValidContractId } from "../lib/stellar/validation";
import { useWallet } from "./WalletProvider";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { Input } from "./ui/Input";

const CHECKS = [
  { key: "name", label: "name()" },
  { key: "symbol", label: "symbol()" },
  { key: "decimals", label: "decimals()" },
  { key: "total_supply", label: "total_supply()" },
] as const;

function StatusBadge({ result }: { result: MetadataCallResult }) {
  const tone = result.status === "present" ? "success" : result.status === "missing" || result.status === "error" ? "danger" : "neutral";
  return <Badge tone={tone}>{result.status}</Badge>;
}

function MetadataValue({ label, value }: { label: string; value?: string | number }) {
  if (value === undefined) return null;
  return (
    <div className="min-w-0">
      <dt className="text-xs text-dim">{label}</dt>
      <dd title={String(value)} className="max-w-xs truncate text-sm font-medium text-ink">{value}</dd>
    </div>
  );
}

/** Read-only SEP-41 metadata inspection. This component has no signing or submit path. */
export function ContractMetadata() {
  const { publicKey } = useWallet();
  const [contractId, setContractId] = useState("");
  const [contractError, setContractError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [metadata, setMetadata] = useState<Sep41Metadata | null>(null);
  const [copied, setCopied] = useState(false);

  const inspect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError(undefined);
    setMetadata(null);
    setCopied(false);
    if (!isValidContractId(contractId)) {
      setContractError("Enter a valid C-address with a correct checksum.");
      return;
    }
    setContractError(undefined);
    if (!publicKey) {
      setError("Unlock your wallet first. A connected account is needed as the simulation source.");
      return;
    }
    setLoading(true);
    try {
      setMetadata(await fetchSep41Metadata(contractId, publicKey));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not inspect this contract.");
    } finally {
      setLoading(false);
    }
  };

  const copyContractId = async () => {
    if (!metadata) return;
    try {
      await navigator.clipboard.writeText(metadata.contractId);
      setCopied(true);
    } catch {
      setError("Clipboard access was unavailable. Select and copy the contract id instead.");
    }
  };

  return (
    <Card>
      <CardTitle>SEP-41 token metadata</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Inspect metadata methods of a Soroban token contract using read-only simulations.
        No transaction is signed or submitted.
      </p>
      <form onSubmit={(event) => void inspect(event)} className="flex flex-col gap-3">
        <Input
          label="Token contract id"
          value={contractId}
          onChange={(event) => setContractId(event.target.value)}
          placeholder="C…"
          hint="Paste the full Soroban contract address."
          error={contractError}
          autoComplete="off"
          spellCheck={false}
        />
        <div>
          <Button type="submit" disabled={loading}>
            {loading ? "Checking metadata…" : "Inspect token"}
          </Button>
        </div>
      </form>

      {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}

      {metadata && (
        <div className="mt-5 flex flex-col gap-4" aria-live="polite">
          <div className="rounded-xl bg-blush-100 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-dim">Contract-reported, not verified</p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <code className="break-all text-xs text-ink">{metadata.contractId}</code>
              <Button type="button" variant="ghost" onClick={() => void copyContractId()}>
                {copied ? "Copied" : "Copy full id"}
              </Button>
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-3">
            <MetadataValue label="Name" value={metadata.name} />
            <MetadataValue label="Symbol" value={metadata.symbol} />
            <MetadataValue label="Decimals" value={metadata.decimals} />
            <MetadataValue label={metadata.totalSupply === undefined && metadata.totalSupplyRaw !== undefined ? "Total supply (raw units)" : "Total supply"} value={metadata.totalSupply ?? metadata.totalSupplyRaw} />
          </dl>

          {metadata.warnings.map((warning) => (
            <p key={warning} role="status" className="rounded-lg bg-blush-100 px-3 py-2 text-sm text-ink">
              {warning}
            </p>
          ))}

          <div>
            <h3 className="mb-2 text-sm font-semibold text-ink">SEP-41 interface checklist</h3>
            <ul className="divide-y divide-blush-200">
              {CHECKS.map(({ key, label }) => {
                const result = metadata.calls[key];
                return (
                  <li key={key} className="flex flex-wrap items-start justify-between gap-2 py-2">
                    <div>
                      <p className="text-sm font-medium text-ink">{label}</p>
                      {result.error && <p className="mt-1 max-w-prose text-xs text-dim">{result.error}</p>}
                      {result.value && key !== "total_supply" && (
                        <p title={result.value} className="mt-1 max-w-xs truncate text-xs text-dim">{result.value}</p>
                      )}
                    </div>
                    <StatusBadge result={result} />
                  </li>
                );
              })}
            </ul>
          </div>
          <p className="text-xs text-dim">
            These results reflect what the contract returned during simulation on the configured network.
            They do not establish token legitimacy, ownership, or official status.
          </p>
        </div>
      )}
    </Card>
  );
}
