"use client";

import { useEffect, useMemo, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Input } from "./ui/Input";
import {
  buildFeeRows,
  feeAssetKey,
  formatFieldAmount,
  normalizeAnchorInfo,
  type AnchorAssetFee,
  type AnchorInfoSnapshot,
  type FeeDirection,
  type FeeResult,
  type FieldValue,
  type LimitStatus,
} from "../lib/anchors/fees";
import { safeAnchorText } from "../lib/anchors/auth";
import type { Rational } from "../lib/stellar/rational";
import { isValidAmount, toStroops } from "../lib/stellar/validation";

/**
 * Anchor fee and limits comparison (issue #123), over an injected data
 * source. It makes no network calls itself: today a fixture source feeds
 * it, later the anchor registry client will.
 *
 * Everything shown is what each anchor ADVERTISED in its /info. Fields an
 * anchor did not send read "Not advertised", never 0, and unknown fees never
 * rank as the cheapest. Final fees are set by the anchor at transaction time.
 */

/** Where the table gets its anchor /info snapshots from. */
export interface AnchorFeeSource {
  load(): Promise<readonly AnchorInfoSnapshot[]>;
}

/** A source over snapshots that are already in hand (fixtures, tests). */
export function staticFeeSource(
  snapshots: readonly AnchorInfoSnapshot[]
): AnchorFeeSource {
  return { load: async () => snapshots };
}

/** Advertised fee data older than this is labelled stale. */
const DEFAULT_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

type LoadState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; snapshots: readonly AnchorInfoSnapshot[] };

function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function Field({
  field,
  suffix = "",
  unit = "",
}: {
  field: FieldValue<Rational>;
  suffix?: string;
  unit?: string;
}) {
  const shown = formatFieldAmount(field);
  if (shown !== null) {
    return (
      <>
        {shown}
        {suffix} {unit}
      </>
    );
  }
  return (
    <span className="text-dim">
      {field.kind === "invalid" ? "Invalid data" : "Not advertised"}
    </span>
  );
}

function TotalCell({ fee, code }: { fee: FeeResult | null; code: string }) {
  if (!fee) return <span className="text-dim">Enter an amount</span>;
  switch (fee.kind) {
    case "exact":
      return (
        <>
          <span className="font-medium">
            {fee.fee} {code}
          </span>
          {!fee.exact && (
            <span className="block text-xs text-dim">rounded up to a stroop</span>
          )}
        </>
      );
    case "partial":
      return (
        <>
          <span className="font-medium">
            At least {fee.known} {code}
          </span>
          <span className="block text-xs text-dim">
            {fee.missing === "fee_fixed" ? "Fixed fee" : "Percent fee"} not advertised
          </span>
        </>
      );
    case "unknown":
      return (
        <span className="text-dim">
          {fee.reason === "invalid" ? "Invalid fee data" : "Not advertised"}
        </span>
      );
    case "disabled":
      return <span className="text-dim">Not available</span>;
  }
}

function LimitCell({
  status,
  disabled,
}: {
  status: LimitStatus | null;
  disabled: boolean;
}) {
  if (disabled) return <span className="text-dim">Disabled by anchor</span>;
  if (!status) return <span className="text-dim">—</span>;
  switch (status.kind) {
    case "below-min":
      return (
        <span className="font-medium text-danger">⚠ Below minimum ({status.min})</span>
      );
    case "above-max":
      return (
        <span className="font-medium text-danger">⚠ Above maximum ({status.max})</span>
      );
    case "not-advertised":
      return <span className="text-dim">Limits not advertised</span>;
    case "ok":
      return <span>Within limits</span>;
  }
}

export function AnchorFeeTable({
  source,
  now,
  staleAfterMs = DEFAULT_STALE_AFTER_MS,
}: {
  source: AnchorFeeSource;
  /** Clock override for tests; defaults to the time the component mounted. */
  now?: number;
  staleAfterMs?: number;
}) {
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [mountedAt] = useState(() => Date.now());
  const clock = now ?? mountedAt;
  const [assetChoice, setAssetChoice] = useState("");
  const [direction, setDirection] = useState<FeeDirection>("deposit");
  const [amount, setAmount] = useState("");

  useEffect(() => {
    let cancelled = false;
    source.load().then(
      (snapshots) => {
        if (!cancelled) setLoad({ status: "ready", snapshots });
      },
      (e: unknown) => {
        if (!cancelled) {
          setLoad({
            status: "error",
            message: e instanceof Error ? e.message : "Could not load anchor fee data.",
          });
        }
      }
    );
    return () => {
      cancelled = true;
    };
  }, [source]);

  const normalized = useMemo(() => {
    if (load.status !== "ready") return null;
    const results = load.snapshots.map(normalizeAnchorInfo);
    return {
      entries: results.flatMap((r) => r.entries),
      unresolved: results.reduce((n, r) => n + r.unresolved.length, 0),
      warnings: results.flatMap((r) => r.warnings),
    };
  }, [load]);

  const assetOptions = useMemo(() => {
    const seen = new Map<string, AnchorAssetFee["asset"]>();
    for (const entry of normalized?.entries ?? []) {
      seen.set(feeAssetKey(entry.asset), entry.asset);
    }
    return [...seen.entries()]
      .map(([key, asset]) => ({ key, asset }))
      .sort((a, b) =>
        a.asset.code === b.asset.code
          ? (a.asset.issuer ?? "").localeCompare(b.asset.issuer ?? "")
          : a.asset.code.localeCompare(b.asset.code)
      );
  }, [normalized]);

  const assetKey = assetOptions.some((o) => o.key === assetChoice)
    ? assetChoice
    : (assetOptions[0]?.key ?? "");
  const selected = assetOptions.find((o) => o.key === assetKey)?.asset ?? null;

  const amountValid = isValidAmount(amount);
  const rows = useMemo(() => {
    const matching = (normalized?.entries ?? []).filter(
      (e) => feeAssetKey(e.asset) === assetKey && e.direction === direction
    );
    return buildFeeRows(matching, amountValid ? toStroops(amount) : null);
  }, [normalized, assetKey, direction, amount, amountValid]);

  const code = selected?.code ?? "";
  const selectClass =
    "rounded-xl border border-blush-200 bg-white px-3 py-2 text-sm text-ink outline-none focus:ring-2 focus:ring-blush-400";

  return (
    <Card>
      <CardTitle>Anchor fees and limits</CardTitle>
      <p className="mb-4 text-sm text-dim" role="note">
        These are the fees and limits each anchor advertises in its public info. Final
        fees are set by the anchor at transaction time and can differ. Any quote shown
        elsewhere is indicative only. Missing fields are shown as &quot;Not
        advertised&quot;, not as zero.
      </p>

      {load.status === "loading" ? (
        <p className="text-sm text-dim" role="status">
          Loading anchor fee data…
        </p>
      ) : load.status === "error" ? (
        <p className="text-sm text-danger" role="alert">
          {safeAnchorText(load.message)}
        </p>
      ) : assetOptions.length === 0 ? (
        <p className="text-sm text-dim" role="status">
          No anchor fee data is available yet.
        </p>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="fees-asset" className="text-sm font-medium text-ink">
                Asset
              </label>
              <select
                id="fees-asset"
                value={assetKey}
                onChange={(e) => setAssetChoice(e.target.value)}
                className={selectClass}
              >
                {assetOptions.map(({ key, asset }) => (
                  <option key={key} value={key}>
                    {asset.issuer
                      ? `${asset.code} — ${asset.issuer.slice(0, 8)}…`
                      : "XLM (native)"}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="fees-direction" className="text-sm font-medium text-ink">
                Direction
              </label>
              <select
                id="fees-direction"
                value={direction}
                onChange={(e) => setDirection(e.target.value as FeeDirection)}
                className={selectClass}
              >
                <option value="deposit">Deposit</option>
                <option value="withdraw">Withdraw</option>
              </select>
            </div>
            <div className="w-40">
              <Input
                label={`Amount (${code})`}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
                autoComplete="off"
                error={
                  amount.trim() !== "" && !amountValid
                    ? "Enter a positive amount with up to 7 decimals."
                    : undefined
                }
              />
            </div>
          </div>
          {selected?.issuer && (
            <p className="mb-3 break-all font-mono text-xs text-dim">
              Issuer: {selected.issuer}
            </p>
          )}

          {rows.length === 0 ? (
            <p className="text-sm text-dim" role="status">
              No anchor advertises {direction} for this asset.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">
                  {direction} fees and limits for {code}, cheapest advertised total fee
                  first; unknown fees follow and are not ranked
                </caption>
                <thead>
                  <tr className="text-left text-xs text-dim">
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Anchor
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Fixed fee
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Percent fee
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Total for amount
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Min / max
                    </th>
                    <th scope="col" className="py-1 pr-3 font-medium">
                      Limits check
                    </th>
                    <th scope="col" className="py-1 font-medium">
                      Data
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ entry, fee, limits }) => {
                    const age = clock - entry.fetchedAt;
                    const stale = age > staleAfterMs;
                    return (
                      <tr
                        key={`${entry.anchorId}-${entry.sep}`}
                        className="border-t border-blush-200 align-top"
                      >
                        <td className="py-2 pr-3 text-ink">
                          {safeAnchorText(entry.anchorName, 80)}
                          <span className="block text-xs text-dim">SEP-{entry.sep}</span>
                        </td>
                        <td className="py-2 pr-3 text-ink">
                          <Field field={entry.feeFixed} unit={code} />
                        </td>
                        <td className="py-2 pr-3 text-ink">
                          <Field field={entry.feePercent} suffix="%" />
                        </td>
                        <td className="py-2 pr-3 text-ink">
                          <TotalCell fee={fee} code={code} />
                        </td>
                        <td className="py-2 pr-3 text-ink">
                          <Field field={entry.minAmount} />
                          {" / "}
                          <Field field={entry.maxAmount} />
                        </td>
                        <td className="py-2 pr-3 text-ink">
                          <LimitCell
                            status={limits}
                            disabled={fee?.kind === "disabled"}
                          />
                        </td>
                        <td className="py-2 text-xs text-dim">
                          <time dateTime={new Date(entry.fetchedAt).toISOString()}>
                            {new Date(entry.fetchedAt).toLocaleString()}
                          </time>
                          <span className="block">
                            {formatAge(age)}
                            {stale ? " — stale" : ""}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {normalized &&
            (normalized.unresolved > 0 || normalized.warnings.length > 0) && (
              <details className="mt-3 text-xs text-dim">
                <summary className="cursor-pointer font-medium">Data notes</summary>
                <ul className="mt-1 list-disc pl-5">
                  {normalized.unresolved > 0 && (
                    <li>
                      {normalized.unresolved} advertised asset entries were left out
                      because no issuer was provided to identify them.
                    </li>
                  )}
                  {normalized.warnings.map((w, i) => (
                    <li key={i}>{safeAnchorText(w)}</li>
                  ))}
                </ul>
              </details>
            )}
        </>
      )}
    </Card>
  );
}
