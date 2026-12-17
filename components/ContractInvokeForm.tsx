"use client";

import { useEffect, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import { Badge } from "./ui/Badge";
import { useWallet } from "./WalletProvider";
import { friendlyErrorMessage } from "../lib/errors";
import { isValidContractId } from "../lib/stellar/validation";
import {
  ARG_TYPES,
  ARG_TYPE_INFO,
  isValidFunctionName,
  MAX_ARGS,
  validateArgs,
  type ArgType,
} from "../lib/soroban/args";
import {
  simulateContractCall,
  type FootprintEntry,
  type SimulationPreview,
} from "../lib/soroban/rpc";
import {
  buildContractDeepLink,
  clearRecentCalls,
  loadRecentCalls,
  recordRecentCall,
  type RecentCall,
} from "../lib/soroban/recent";

/**
 * Contract invocation form, simulation only.
 *
 * A user enters a contract id, a function name, and typed arguments, then
 * explicitly clicks Simulate. The call is built unsigned in memory and sent
 * to the read-only RPC simulation endpoint; the preview explains the result,
 * footprint, resource fee, and authorization requirements in plain language.
 *
 * There is deliberately no sign or submit action anywhere in this component
 * — not disabled, absent — and nothing auto-runs from a deep link.
 */

interface ArgRow {
  id: number;
  type: ArgType;
  value: string;
}

let nextRowId = 1;
function emptyRow(): ArgRow {
  return { id: nextRowId++, type: "symbol", value: "" };
}

function shortAddress(address: string): string {
  return address.length > 14 ? `${address.slice(0, 8)}…${address.slice(-4)}` : address;
}

function FootprintList({ title, entries }: { title: string; entries: FootprintEntry[] }) {
  return (
    <div>
      <h3 className="text-sm font-medium text-ink">
        {title} ({entries.length})
      </h3>
      {entries.length === 0 ? (
        <p className="mt-1 text-sm text-dim">Nothing.</p>
      ) : (
        <ul className="mt-1 flex flex-col gap-1">
          {entries.map((entry, index) => (
            <li key={index} className="text-sm text-ink">
              <span className="font-medium">{entry.label}</span> — {entry.detail}
              {entry.liveUntilLedgerSeq !== undefined && (
                <span className="text-dim">
                  {" "}
                  · expires at ledger {entry.liveUntilLedgerSeq}
                  {entry.ledgersRemaining !== undefined &&
                    ` (${entry.ledgersRemaining} ledgers from now)`}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ContractInvokeForm({
  initialContractId = "",
  initialFunctionName = "",
  invalidDeepLinkParams = [],
}: {
  initialContractId?: string;
  initialFunctionName?: string;
  invalidDeepLinkParams?: string[];
}) {
  const { publicKey } = useWallet();
  const [contractId, setContractId] = useState(initialContractId);
  const [functionName, setFunctionName] = useState(initialFunctionName);
  const [rows, setRows] = useState<ArgRow[]>([]);
  const [contractError, setContractError] = useState<string | undefined>();
  const [functionError, setFunctionError] = useState<string | undefined>();
  const [argErrors, setArgErrors] = useState<(string | null)[]>([]);
  const [simulating, setSimulating] = useState(false);
  const [preview, setPreview] = useState<SimulationPreview | null>(null);
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentCall[]>([]);

  useEffect(() => {
    // Recent calls live in localStorage (external system), so they load
    // after mount, mirroring WalletProvider's session sync.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRecent(loadRecentCalls());
  }, []);

  const updateRow = (id: number, patch: Partial<ArgRow>) => {
    setRows((current) =>
      current.map((row) => (row.id === id ? { ...row, ...patch } : row))
    );
  };

  const validate = (): boolean => {
    const nextContractError = isValidContractId(contractId)
      ? undefined
      : "Enter a valid contract id (starts with C, 56 characters, checksum included).";
    const nextFunctionError = isValidFunctionName(functionName)
      ? undefined
      : "Function names are 1–32 letters, digits, or underscores.";
    const nextArgErrors = validateArgs(rows);
    setContractError(nextContractError);
    setFunctionError(nextFunctionError);
    setArgErrors(nextArgErrors);
    return (
      !nextContractError &&
      !nextFunctionError &&
      nextArgErrors.every((error) => error === null)
    );
  };

  const simulate = async () => {
    setSimulationError(null);
    setPreview(null);
    if (!validate()) return;
    if (!publicKey) {
      setSimulationError("Unlock your wallet first — simulation needs a source account.");
      return;
    }
    setSimulating(true);
    try {
      const result = await simulateContractCall({
        source: publicKey,
        contractId: contractId.trim(),
        functionName: functionName.trim(),
        args: rows.map(({ type, value }) => ({ type, value })),
      });
      setPreview(result);
      setRecent(
        recordRecentCall({
          contractId: contractId.trim(),
          functionName: functionName.trim(),
        })
      );
      // Make the current call shareable (contract + function only, no args).
      window.history.replaceState(
        null,
        "",
        buildContractDeepLink(contractId, functionName)
      );
    } catch (e) {
      // Unexpected errors go through friendlyErrorMessage so nothing raw
      // (secrets, oversized payloads) reaches the UI.
      setSimulationError(friendlyErrorMessage(e, "Simulation failed. Try again."));
    } finally {
      setSimulating(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardTitle>Simulate a contract call</CardTitle>
        <p className="mb-4 rounded-xl bg-blush-100 px-3 py-2 text-sm font-medium text-blush-600">
          Simulation only — Nyx cannot submit contract calls yet. Nothing here is signed,
          and there is no submit action.
        </p>

        {invalidDeepLinkParams.length > 0 && (
          <p role="alert" className="mb-4 text-sm text-danger">
            The link you followed had an invalid {invalidDeepLinkParams.join(" and ")}{" "}
            value, so it was ignored. Check the contract id and function name before
            simulating.
          </p>
        )}

        <form
          onSubmit={(event) => {
            event.preventDefault();
            void simulate();
          }}
          className="flex flex-col gap-4"
        >
          <Input
            label="Contract id"
            value={contractId}
            onChange={(event) => setContractId(event.target.value)}
            placeholder="C…"
            hint="The testnet contract to call. Recent ids are kept on this device only."
            error={contractError}
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Function name"
            value={functionName}
            onChange={(event) => setFunctionName(event.target.value)}
            placeholder="e.g. balance"
            error={functionError}
            autoComplete="off"
            spellCheck={false}
          />

          <fieldset className="flex flex-col gap-3">
            <legend className="text-sm font-medium text-ink">Arguments</legend>
            {rows.length === 0 && (
              <p className="text-sm text-dim">
                No arguments. Add one if the function takes parameters.
              </p>
            )}
            {rows.map((row, index) => (
              <div
                key={row.id}
                className="flex flex-col gap-2 rounded-xl border border-blush-200 p-3"
              >
                <div className="flex items-end gap-2">
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`arg-type-${row.id}`}
                      className="text-sm font-medium text-ink"
                    >
                      Argument {index + 1} type
                    </label>
                    <select
                      id={`arg-type-${row.id}`}
                      value={row.type}
                      onChange={(event) =>
                        updateRow(row.id, {
                          type: event.target.value as ArgType,
                          value: event.target.value === "bool" ? "true" : row.value,
                        })
                      }
                      className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
                    >
                      {ARG_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {ARG_TYPE_INFO[type].label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() =>
                      setRows((current) => current.filter((r) => r.id !== row.id))
                    }
                    aria-label={`Remove argument ${index + 1}`}
                  >
                    Remove
                  </Button>
                </div>
                {row.type === "bool" ? (
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={`arg-value-${row.id}`}
                      className="text-sm font-medium text-ink"
                    >
                      Argument {index + 1} value
                    </label>
                    <select
                      id={`arg-value-${row.id}`}
                      value={row.value === "false" ? "false" : "true"}
                      onChange={(event) =>
                        updateRow(row.id, { value: event.target.value })
                      }
                      className="rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400"
                    >
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  </div>
                ) : (
                  <Input
                    label={`Argument ${index + 1} value`}
                    value={row.value}
                    onChange={(event) => updateRow(row.id, { value: event.target.value })}
                    hint={ARG_TYPE_INFO[row.type].hint}
                    error={argErrors[index] ?? undefined}
                    autoComplete="off"
                    spellCheck={false}
                  />
                )}
                {row.type === "bool" && argErrors[index] && (
                  <p role="alert" className="text-xs text-danger">
                    {argErrors[index]}
                  </p>
                )}
              </div>
            ))}
            <div>
              <Button
                type="button"
                variant="secondary"
                disabled={rows.length >= MAX_ARGS}
                onClick={() => setRows((current) => [...current, emptyRow()])}
              >
                Add argument
              </Button>
            </div>
          </fieldset>

          <div>
            <Button type="submit" disabled={simulating}>
              {simulating ? "Simulating…" : "Simulate"}
            </Button>
          </div>
        </form>

        {recent.length > 0 && (
          <div className="mt-6 border-t border-blush-200 pt-4">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-medium text-ink">Recent simulations</h3>
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  clearRecentCalls();
                  setRecent([]);
                }}
              >
                Clear
              </Button>
            </div>
            <p className="mt-1 text-xs text-dim">
              Stored on this device only — contract and function, never arguments.
            </p>
            <ul className="mt-2 flex flex-col gap-1">
              {recent.map((call) => (
                <li key={`${call.contractId}:${call.functionName}`}>
                  <button
                    type="button"
                    className="text-left text-sm text-blush-600 underline-offset-2 hover:underline"
                    onClick={() => {
                      setContractId(call.contractId);
                      setFunctionName(call.functionName);
                      setPreview(null);
                      setSimulationError(null);
                    }}
                  >
                    {call.functionName} on {shortAddress(call.contractId)}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <div aria-live="polite">
        {simulationError && (
          <Card>
            <p role="alert" className="text-sm text-danger">
              {simulationError}
            </p>
          </Card>
        )}

        {preview && (
          <Card>
            <div className="mb-3 flex items-center gap-2">
              <CardTitle>Simulation preview</CardTitle>
              <Badge tone="neutral">ledger {preview.latestLedger}</Badge>
            </div>

            {preview.warnings.map((warning) => (
              <p
                key={warning}
                role="alert"
                className="mb-3 rounded-xl bg-danger/10 px-3 py-2 text-sm text-danger"
              >
                {warning}
              </p>
            ))}

            <div className="flex flex-col gap-4">
              <div>
                <h3 className="text-sm font-medium text-ink">Result</h3>
                {preview.result ? (
                  <p className="mt-1 break-words text-sm text-ink">
                    {preview.result.display}{" "}
                    <span className="text-dim">({preview.result.typeLabel})</span>
                  </p>
                ) : (
                  <p className="mt-1 text-sm text-dim">The call returned no value.</p>
                )}
              </div>

              <div>
                <h3 className="text-sm font-medium text-ink">Resource fee</h3>
                <p className="mt-1 text-sm text-ink">
                  {preview.resourceFeeXlm} XLM{" "}
                  <span className="text-dim">
                    ({preview.resourceFeeStroops} stroops, if this were ever submitted)
                  </span>
                </p>
              </div>

              <FootprintList title="Reads" entries={preview.footprint.readOnly} />
              <FootprintList title="Writes" entries={preview.footprint.readWrite} />

              <div>
                <h3 className="text-sm font-medium text-ink">Authorization required</h3>
                {preview.auth.length === 0 ? (
                  <p className="mt-1 text-sm text-dim">
                    None beyond the transaction source account.
                  </p>
                ) : (
                  <ul className="mt-1 flex flex-col gap-2">
                    {preview.auth.map((auth, index) => (
                      <li key={index} className="text-sm text-ink">
                        {auth.explanation}
                        {auth.subInvocations > 0 && (
                          <span className="text-dim">
                            {" "}
                            Includes {auth.subInvocations} nested call
                            {auth.subInvocations === 1 ? "" : "s"}.
                          </span>
                        )}
                        {auth.signatureExpirationLedger !== undefined && (
                          <span className="text-dim">
                            {" "}
                            Authorization would expire at ledger{" "}
                            {auth.signatureExpirationLedger}.
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <p className="text-xs text-dim">
                This preview is a simulation against ledger {preview.latestLedger}.
                Footprints and fees go stale as the network moves, and Nyx cannot sign or
                submit this call.
              </p>
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
