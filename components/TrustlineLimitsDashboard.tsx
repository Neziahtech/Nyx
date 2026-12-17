"use client";

import { useEffect, useMemo, useState } from "react";

import { Badge } from "./ui/Badge";
import { Card, CardTitle } from "./ui/Card";
import {
  deriveTrustlineLimits,
  filterTrustlineLimits,
  formatFreshnessLabel,
  formatTrustlineHeadroom,
  formatTrustlineLimit,
  formatUtilisationPercent,
  parseFetchedAt,
  sortTrustlineLimits,
  summarizeTrustlineLimits,
  type FetchedAtInput,
  type RawTrustlineBalanceLine,
  type TrustlineFilter,
  type TrustlineLimitRow,
  type TrustlineSortKey,
  type TrustlineStatus,
} from "../lib/stellar/trustline-limits";

/**
 * Read-only trustline limits & liabilities dashboard (issue #53).
 *
 * Integration: pass the raw Horizon balance lines exactly as they arrive
 * (`account.balances`) plus when they were fetched — either as `balances`
 * or via the loaded `account` object:
 *
 *   <TrustlineLimitsDashboard balances={account.balances} fetchedAt={fetchedAt} />
 *   <TrustlineLimitsDashboard account={account} fetchedAt={fetchedAt} />
 *
 * `balances` wins when both are given. Note the display-ready `Balance[]`
 * from `getBalances()` cannot be used here: it drops liabilities and
 * authorisation flags, which are the point of this dashboard.
 *
 * Everything shown is derived client-side from that fetched snapshot;
 * sorting/filtering never refetches. This component builds no
 * transactions and signs nothing — suggested actions only link to the
 * existing trustline flow.
 */
export interface TrustlineLimitsDashboardProps {
  /** Raw Horizon balance lines (`account.balances`). Wins over `account`. */
  balances?: readonly RawTrustlineBalanceLine[] | null;
  /** Loaded Horizon account object; its raw `balances` are used. */
  account?: { balances?: readonly RawTrustlineBalanceLine[] | null } | null;
  /** When the account data was fetched, for the freshness label. */
  fetchedAt?: FetchedAtInput;
  /** Clock override for the freshness label (tests / storybook). */
  now?: Date;
  title?: string;
  /** Where suggested actions link. Defaults to the trustline flow. */
  trustlinesHref?: string;
  /**
   * Optional user-relevant headroom floor as a decimal amount string
   * (e.g. "5"): warn when headroom drops below it. Unset by default.
   */
  lowHeadroomThreshold?: string;
  initialSort?: TrustlineSortKey;
  initialFilter?: TrustlineFilter;
}

const SORT_LABELS: Record<TrustlineSortKey, string> = {
  "warnings-first": "Warnings first",
  "utilisation-desc": "Utilisation: highest first",
  "utilisation-asc": "Utilisation: lowest first",
  "headroom-asc": "Headroom: smallest first",
  "headroom-desc": "Headroom: largest first",
  "asset-asc": "Asset code A–Z",
};

const FILTER_LABELS: Record<TrustlineFilter, string> = {
  all: "All trustlines",
  warnings: "With warnings",
  "near-or-full": "Near limit, full, or over",
  "full-or-over": "Full or over limit",
  unauthorized: "Unauthorised / maintain-only",
  closed: "Closed (zero limit)",
  unlimited: "Unlimited",
  "no-warnings": "No warnings",
};

const STATUS_LABELS: Record<TrustlineStatus, string> = {
  unauthorized: "Unauthorised",
  "maintain-liabilities-only": "Maintain liabilities only",
  closed: "Closed — zero limit",
  "over-limit": "Over limit",
  full: "Full",
  "near-limit": "Near limit",
  unlimited: "Unlimited",
  healthy: "Healthy",
};

const AUTHORISATION_LABELS: Record<TrustlineLimitRow["authorisation"], string> = {
  authorized: "Authorised by issuer",
  "maintain-liabilities-only": "Maintain liabilities only",
  unauthorized: "Not authorised (frozen)",
  unknown: "Not reported",
};

function statusBadgeTone(
  row: TrustlineLimitRow
): "blush" | "success" | "danger" | "neutral" {
  if (row.severity === "critical") return "danger";
  if (row.severity === "warning") return "blush";
  if (row.status === "healthy" || row.status === "unlimited") return "success";
  return "neutral";
}

/** Bar fill token: paired with text status/percent, never colour-only. */
function barClass(row: TrustlineLimitRow): string {
  if (row.severity === "critical") return "bg-danger";
  if (row.severity === "warning") return "bg-blush-500";
  return "bg-success";
}

function TrustlineCard({
  row,
  trustlinesHref,
}: {
  row: TrustlineLimitRow;
  trustlinesHref: string;
}) {
  const percentText = formatUtilisationPercent(row);
  const barPercent = row.utilisationBarBasisPoints / 100;
  // A positive-but-tiny utilisation still gets a visible sliver; the exact
  // percentage is always in text next to the bar.
  const barWidth = row.usedStroops > 0n && barPercent < 1 ? 1 : Math.min(100, barPercent);

  return (
    <article className="rounded-xl border border-blush-200 bg-white p-4 shadow-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink">{row.assetCode}</h3>
          <p className="truncate font-mono text-xs text-dim" title={row.assetIssuer}>
            {row.assetIssuer}
          </p>
        </div>
        <Badge tone={statusBadgeTone(row)}>{STATUS_LABELS[row.status]}</Badge>
      </div>

      <div className="mt-3">
        <div className="flex items-baseline justify-between gap-2 text-xs">
          <span className="font-medium text-ink">Limit utilisation</span>
          <span className="text-dim">
            {row.isClosed
              ? "Not applicable — limit is zero"
              : row.isUnlimited
                ? `${percentText} of unlimited limit`
                : `${percentText} of ${row.limit} ${row.assetCode} limit`}
          </span>
        </div>
        <div
          role="progressbar"
          aria-label={`${row.assetCode} limit utilisation`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(barPercent)}
          aria-valuetext={
            row.isClosed
              ? "Not applicable, limit is zero"
              : `${percentText} utilised, ${formatTrustlineHeadroom(row)} ${row.assetCode} headroom`
          }
          className="mt-1 h-2 overflow-hidden rounded-full bg-blush-100"
        >
          <div
            className={`h-full rounded-full ${barClass(row)}`}
            style={{ width: `${row.isClosed ? 0 : barWidth}%` }}
          />
        </div>
        <p className="mt-1 text-xs text-dim">
          Headroom:{" "}
          <span
            className={`font-medium ${row.headroomStroops < 0n ? "text-danger" : "text-ink"}`}
          >
            {formatTrustlineHeadroom(row)} {row.assetCode}
          </span>
          {row.headroomStroops < 0n && " (over the limit)"}
          {row.isUnlimited && !row.isNearLimit && !row.isFull && !row.isOverLimit
            ? " — the limit is the maximum Stellar allows"
            : ""}
        </p>
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
        <div>
          <dt className="text-dim">Balance</dt>
          <dd className="font-medium text-ink">
            {row.balance} {row.assetCode}
          </dd>
        </div>
        <div>
          <dt className="text-dim">Limit</dt>
          <dd
            className="font-medium text-ink"
            title={row.isUnlimited ? row.limit : undefined}
          >
            {formatTrustlineLimit(row)}
            {row.isUnlimited ? "" : ` ${row.assetCode}`}
          </dd>
        </div>
        <div>
          <dt className="text-dim">Authorisation</dt>
          <dd className="font-medium text-ink">
            {AUTHORISATION_LABELS[row.authorisation]}
          </dd>
        </div>
        <div>
          <dt className="text-dim">Buying liabilities</dt>
          <dd className="font-medium text-ink">
            {row.buyingLiabilities} {row.assetCode}
          </dd>
        </div>
        <div>
          <dt className="text-dim">Selling liabilities</dt>
          <dd className="font-medium text-ink">
            {row.sellingLiabilities} {row.assetCode}
          </dd>
        </div>
        <div>
          <dt className="text-dim">Available to send</dt>
          <dd
            className={`font-medium ${row.spendableStroops < 0n ? "text-danger" : "text-ink"}`}
          >
            {row.spendable} {row.assetCode}
          </dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-dim">
        Headroom is the limit minus balance and buying liabilities; selling liabilities
        reduce what can be sent instead.
      </p>

      {row.warnings.length > 0 && (
        <ul className="mt-3 flex flex-col gap-2">
          {row.warnings.map((warning) => (
            <li
              key={warning.code}
              className={`rounded-lg border p-3 text-xs ${
                warning.severity === "critical"
                  ? "border-danger/30 bg-danger/5 text-ink"
                  : warning.severity === "warning"
                    ? "border-blush-300 bg-blush-50 text-ink"
                    : "border-blush-200 bg-blush-50 text-dim"
              }`}
            >
              <p>
                <span className="font-semibold">
                  {warning.severity === "critical"
                    ? "Warning: "
                    : warning.severity === "warning"
                      ? "Heads up: "
                      : "Note: "}
                </span>
                {warning.message}
              </p>
              <p className="mt-1">
                {warning.suggestedAction}{" "}
                <a
                  href={trustlinesHref}
                  className="font-medium text-blush-500 hover:text-blush-600"
                >
                  Open Trustlines →
                </a>
              </p>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}

export function TrustlineLimitsDashboard({
  balances,
  account,
  fetchedAt,
  now,
  title = "Trustline limits & liabilities",
  trustlinesHref = "/trustlines",
  lowHeadroomThreshold,
  initialSort = "warnings-first",
  initialFilter = "all",
}: TrustlineLimitsDashboardProps) {
  const [sortKey, setSortKey] = useState<TrustlineSortKey>(initialSort);
  const [filter, setFilter] = useState<TrustlineFilter>(initialFilter);

  const rawLines = balances ?? account?.balances ?? null;

  const derived = useMemo(() => {
    if (!rawLines) return null;
    try {
      return {
        ok: true as const,
        result: deriveTrustlineLimits(rawLines, { lowHeadroomThreshold }),
      };
    } catch (error) {
      return {
        ok: false as const,
        message:
          error instanceof Error ? error.message : "The account data could not be read.",
      };
    }
  }, [rawLines, lowHeadroomThreshold]);

  const visibleRows = useMemo(() => {
    if (!derived?.ok) return [];
    return sortTrustlineLimits(
      filterTrustlineLimits(derived.result.rows, filter),
      sortKey
    );
  }, [derived, filter, sortKey]);

  const fetchedDate = parseFetchedAt(fetchedAt);
  // The freshness label must age while the page sits open: without a
  // tick it would keep saying "Updated just now" forever. Re-render on
  // an interval (the label's finest step is the 45s "just now" edge,
  // then whole minutes) unless a fixed `now` was supplied for tests.
  const [tickNow, setTickNow] = useState(() => new Date());
  const ticking = now === undefined && fetchedDate !== null;
  useEffect(() => {
    if (!ticking) return;
    const id = setInterval(() => setTickNow(new Date()), 15_000);
    return () => clearInterval(id);
  }, [ticking]);
  // Clamp to the fetch time: right after a refresh the tick clock can
  // lag the new fetchedAt by up to one interval, which must read as
  // "just now", not "fetch time is in the future".
  const tickedNow =
    fetchedDate !== null && tickNow.getTime() < fetchedDate.getTime()
      ? fetchedDate
      : tickNow;
  const freshness = formatFreshnessLabel(fetchedAt, now ?? tickedNow);

  const excludedNote = (() => {
    if (!derived?.ok) return null;
    const { excludedNativeCount, excludedLiquidityPoolCount, excludedUnsupportedCount } =
      derived.result;
    const parts: string[] = [];
    if (excludedNativeCount > 0) {
      parts.push(
        `${excludedNativeCount} native XLM line${excludedNativeCount === 1 ? "" : "s"}`
      );
    }
    if (excludedLiquidityPoolCount > 0) {
      parts.push(
        `${excludedLiquidityPoolCount} liquidity-pool share line${
          excludedLiquidityPoolCount === 1 ? "" : "s"
        }`
      );
    }
    if (excludedUnsupportedCount > 0) {
      parts.push(
        `${excludedUnsupportedCount} unrecognised line${
          excludedUnsupportedCount === 1 ? "" : "s"
        }`
      );
    }
    if (parts.length === 0) return null;
    return `Not shown: ${parts.join(", ")} — they have no trustline limit.`;
  })();

  const summary = derived?.ok ? summarizeTrustlineLimits(derived.result.rows) : null;

  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <CardTitle>{title}</CardTitle>
        <p className="text-xs text-dim">
          {freshness}
          {fetchedDate && (
            <>
              {" "}
              <time dateTime={fetchedDate.toISOString()}>
                ({fetchedDate.toLocaleString()})
              </time>
            </>
          )}
        </p>
      </div>

      {!rawLines ? (
        <p className="text-sm text-dim">
          No account data yet. Once the account loads, each trustline&apos;s limit,
          headroom, liabilities, and authorisation state will appear here.{" "}
          <a
            href={trustlinesHref}
            className="font-medium text-blush-500 hover:text-blush-600"
          >
            Open Trustlines →
          </a>
        </p>
      ) : derived && !derived.ok ? (
        <p className="text-sm text-danger" role="alert">
          Could not read trustline limits from the account data: {derived.message} Refresh
          the account and try again.
        </p>
      ) : derived?.ok && derived.result.rows.length === 0 ? (
        <div className="text-sm text-dim">
          <p>
            This account has no trustlines yet, so there are no limits to show. XLM itself
            has no trustline limit.
          </p>
          {excludedNote && <p className="mt-1 text-xs">{excludedNote}</p>}
          <p className="mt-2">
            <a
              href={trustlinesHref}
              className="font-medium text-blush-500 hover:text-blush-600"
            >
              Add a trustline →
            </a>
          </p>
        </div>
      ) : (
        derived?.ok &&
        summary && (
          <>
            <div className="flex flex-wrap gap-2 text-xs">
              <Badge tone="neutral">
                {summary.total} trustline{summary.total === 1 ? "" : "s"}
              </Badge>
              <Badge tone={summary.withWarnings > 0 ? "danger" : "success"}>
                {summary.withWarnings} with warnings
              </Badge>
              {summary.nearLimit > 0 && (
                <Badge tone="blush">{summary.nearLimit} near limit</Badge>
              )}
              {summary.full + summary.overLimit > 0 && (
                <Badge tone="danger">
                  {summary.full + summary.overLimit} full or over
                </Badge>
              )}
              {summary.unauthorized + summary.maintainLiabilitiesOnly > 0 && (
                <Badge tone="danger">
                  {summary.unauthorized + summary.maintainLiabilitiesOnly} not fully
                  authorised
                </Badge>
              )}
              {summary.closed > 0 && (
                <Badge tone="neutral">{summary.closed} closed</Badge>
              )}
              {summary.unlimited > 0 && (
                <Badge tone="success">{summary.unlimited} unlimited</Badge>
              )}
            </div>

            <div className="mt-4 flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-xs font-medium text-ink">
                Sort by
                <select
                  value={sortKey}
                  onChange={(event) => setSortKey(event.target.value as TrustlineSortKey)}
                  className="rounded-lg border border-blush-200 bg-white px-2 py-1.5 text-sm text-ink focus:border-blush-400 focus:outline-none"
                >
                  {(Object.keys(SORT_LABELS) as TrustlineSortKey[]).map((key) => (
                    <option key={key} value={key}>
                      {SORT_LABELS[key]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-ink">
                Show
                <select
                  value={filter}
                  onChange={(event) => setFilter(event.target.value as TrustlineFilter)}
                  className="rounded-lg border border-blush-200 bg-white px-2 py-1.5 text-sm text-ink focus:border-blush-400 focus:outline-none"
                >
                  {(Object.keys(FILTER_LABELS) as TrustlineFilter[]).map((key) => (
                    <option key={key} value={key}>
                      {FILTER_LABELS[key]}
                    </option>
                  ))}
                </select>
              </label>
              <p className="pb-1.5 text-xs text-dim" aria-live="polite">
                Showing {visibleRows.length} of {summary.total} trustlines
              </p>
            </div>

            {excludedNote && <p className="mt-2 text-xs text-dim">{excludedNote}</p>}

            {visibleRows.length === 0 ? (
              <p className="mt-4 text-sm text-dim">
                No trustlines match this filter.{" "}
                <button
                  type="button"
                  onClick={() => setFilter("all")}
                  className="font-medium text-blush-500 hover:text-blush-600"
                >
                  Show all trustlines
                </button>
              </p>
            ) : (
              <div className="mt-4 grid gap-4 lg:grid-cols-2">
                {visibleRows.map((row, index) => (
                  <TrustlineCard
                    key={`${row.key}-${index}`}
                    row={row}
                    trustlinesHref={trustlinesHref}
                  />
                ))}
              </div>
            )}

            <p className="mt-4 text-xs text-dim">
              Read-only view of the fetched account data. To change a trustline, use{" "}
              <a
                href={trustlinesHref}
                className="font-medium text-blush-500 hover:text-blush-600"
              >
                the Trustlines page
              </a>
              .
            </p>
          </>
        )
      )}
    </Card>
  );
}
