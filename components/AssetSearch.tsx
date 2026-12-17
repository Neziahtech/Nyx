"use client";

import { useEffect, useRef, useState } from "react";

import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { Input } from "./ui/Input";
import {
  formatAssetCodeForDisplay,
  parseAssetSearchQuery,
  searchAssets,
  SEARCH_DEBOUNCE_MS,
  type AssetSearchOutcome,
  type AssetSearchResult,
  type CuratedAsset,
  type FetchLike,
} from "../lib/stellar/asset-search";

/**
 * Asset search for the trustline flow (issue #51).
 *
 * An asset is its code plus its issuer: results always show the full
 * issuer, home domain (or that it is unknown), and trustline count, with
 * copycat warnings when other issuers share the code. Selecting a result
 * only arms a confirmation step — `onSelect` fires after the user checks
 * a box naming the exact full issuer and presses the confirm button, so
 * a lookalike can never slip into the trustline flow on a single click.
 * "Pinned" means pinned by the user (passed in via `pinnedIssuers`) and
 * is the only thing that suppresses a copycat warning. Issuers the
 * account already trusts (`trustedIssuers`, e.g. existing trustlines)
 * are labelled "Already trusted" and keep their copycat warning — an
 * existing trustline may itself have been a mistake. Home domains are
 * self-declared by the issuer and unverified, and are labelled as such.
 * No issuer is ever labelled official or verified here.
 */
export interface AssetSearchProps {
  /** Called with the confirmed code+issuer, ready for the trustline flow. */
  onSelect: (code: string, issuer: string) => void;
  /** Issuers the user has pinned; they rank first and skip copycat flags. */
  pinnedIssuers?: readonly string[];
  /**
   * Issuers the account already has trustlines to. Labelled "Already
   * trusted", ranked after pins, copycat warning kept. Do not pass
   * existing trustlines as `pinnedIssuers`.
   */
  trustedIssuers?: readonly string[];
  /** Curated entries merged into results and used alone on outage. */
  curatedAssets?: readonly CuratedAsset[];
  /** Horizon base URL override; defaults to the configured network. */
  horizonUrl?: string;
  /** Injectable fetch (tests); defaults to the global `fetch`. */
  fetchFn?: FetchLike;
  /** Debounce delay in milliseconds; defaults to 300. */
  debounceMs?: number;
  maxResults?: number;
}

function resultKey(result: AssetSearchResult): string {
  return `${result.code}\0${result.issuer}`;
}

/** Stale results are hidden the moment the input stops matching them. */
function sameQuery(
  a: AssetSearchOutcome["query"],
  b: AssetSearchOutcome["query"]
): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "code" && b.kind === "code") return a.code === b.code;
  if (a.kind === "issuer" && b.kind === "issuer") return a.issuer === b.issuer;
  if (a.kind === "code-issuer" && b.kind === "code-issuer") {
    return a.code === b.code && a.issuer === b.issuer;
  }
  return true;
}

export function AssetSearch({
  onSelect,
  pinnedIssuers,
  trustedIssuers,
  curatedAssets,
  horizonUrl,
  fetchFn,
  debounceMs = SEARCH_DEBOUNCE_MS,
  maxResults,
}: AssetSearchProps) {
  const [input, setInput] = useState("");
  const [outcome, setOutcome] = useState<AssetSearchOutcome | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [issuerConfirmed, setIssuerConfirmed] = useState(false);

  // Latest props for the debounced effect, so inline arrays from a parent
  // re-render cannot restart (and abort) an in-flight search.
  const optionsRef = useRef({
    pinnedIssuers,
    trustedIssuers,
    curatedAssets,
    horizonUrl,
    fetchFn,
    maxResults,
  });
  useEffect(() => {
    optionsRef.current = {
      pinnedIssuers,
      trustedIssuers,
      curatedAssets,
      horizonUrl,
      fetchFn,
      maxResults,
    };
  });

  // Empty/invalid input (including secret keys) is derived during render:
  // the warning shows immediately, no request is scheduled, and the input
  // never leaves the browser.
  const query = parseAssetSearchQuery(input);
  const invalidOutcome: AssetSearchOutcome | null =
    query.kind === "invalid"
      ? {
          query,
          results: [],
          source: "none",
          notice: query.message,
          truncated: false,
          totalFound: 0,
          priorityLookupFailures: 0,
          priorityLookupsSkipped: 0,
        }
      : null;
  const currentOutcome =
    outcome !== null && sameQuery(outcome.query, query) ? outcome : null;
  const displayOutcome =
    query.kind === "empty" ? null : (invalidOutcome ?? currentOutcome);
  const searchable = query.kind !== "empty" && query.kind !== "invalid";

  useEffect(() => {
    if (!searchable) return;

    // eslint-disable-next-line react-hooks/set-state-in-effect -- mark debounced search in flight
    setSearching(true);
    const controller = new AbortController();
    const timer = setTimeout(() => {
      searchAssets(input, { ...optionsRef.current, signal: controller.signal }).then(
        (result) => {
          if (controller.signal.aborted) return; // stale; a newer search owns the UI
          setOutcome(result);
          setSearching(false);
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          setSearching(false);
          setSearchError(
            error instanceof Error
              ? error.message
              : "Asset search failed. Check your connection and try again."
          );
        }
      );
    }, debounceMs);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [input, debounceMs, searchable]);

  const results = displayOutcome?.results ?? [];
  const selected = results.find((r) => resultKey(r) === selectedKey) ?? null;
  const invalid = displayOutcome?.query.kind === "invalid";
  const showSearching = searching && searchable;

  return (
    <Card>
      <CardTitle>Search for an asset</CardTitle>
      <Input
        label="Asset code, CODE:ISSUER, or issuer address"
        placeholder="USDC or USDC:G… or G…"
        value={input}
        onChange={(e) => {
          setInput(e.target.value);
          setSelectedKey(null);
          setIssuerConfirmed(false);
          setSearchError(null);
        }}
        hint={
          "Codes are case-sensitive and a code alone identifies nothing — " +
          "always check the full issuer. Never paste a secret key (S…) here."
        }
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />

      <div aria-live="polite" className="mt-3 flex flex-col gap-2">
        {showSearching && <p className="text-sm text-dim">Searching…</p>}
        {searchError && searchable && (
          <p role="alert" className="text-sm text-danger">
            {searchError}
          </p>
        )}
        {displayOutcome?.notice && (
          <p
            role={invalid ? "alert" : "status"}
            className={`text-sm ${invalid ? "text-danger" : "text-dim"}`}
          >
            {displayOutcome.notice}
          </p>
        )}
        {!showSearching &&
          displayOutcome !== null &&
          !invalid &&
          results.length === 0 &&
          !displayOutcome.notice && (
            <p className="text-sm text-dim">No matching assets found.</p>
          )}
      </div>

      {results.length > 0 && (
        <ul className="mt-2 divide-y divide-blush-200">
          {results.map((result) => {
            const key = resultKey(result);
            const isSelected = key === selectedKey;
            return (
              <li key={key} className="py-3">
                <button
                  type="button"
                  aria-pressed={isSelected}
                  disabled={result.confusableCode}
                  onClick={() => {
                    setSelectedKey(isSelected ? null : key);
                    setIssuerConfirmed(false);
                  }}
                  className={`w-full rounded-xl px-3 py-2 text-left transition-colors ${
                    isSelected
                      ? "bg-blush-100 ring-2 ring-blush-400"
                      : "hover:bg-blush-50"
                  } ${result.confusableCode ? "cursor-not-allowed opacity-70" : ""}`}
                >
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-ink">
                      {formatAssetCodeForDisplay(result.code)}
                    </span>
                    {result.pinned && <Badge tone="success">Pinned by you</Badge>}
                    {result.alreadyTrusted && (
                      <Badge tone="neutral">Already trusted</Badge>
                    )}
                    {result.copycat && <Badge tone="danger">Copycat warning</Badge>}
                    {result.confusableCode && (
                      <Badge tone="danger">Lookalike characters</Badge>
                    )}
                    {result.source === "curated" && (
                      <Badge tone="neutral">Curated list</Badge>
                    )}
                  </span>
                  <span className="mt-1 block break-all font-mono text-xs text-dim">
                    Issuer: {result.issuer}
                  </span>
                  <span className="mt-1 block text-xs text-dim">
                    {result.homeDomain
                      ? `Self-declared home domain (unverified): ${result.homeDomain}`
                      : "Home domain unknown (none self-declared)"}
                    {" · "}
                    {result.trustlineCount !== null
                      ? `${result.trustlineCount.toLocaleString("en-US")} trustlines`
                      : "Trustline count unknown"}
                  </span>
                  {result.copycat && (
                    <span className="mt-1 block text-xs text-danger">
                      Other issuers use this code. Only trust this asset if the full
                      issuer above is exactly the one you intended.
                    </span>
                  )}
                  {result.confusableCode && (
                    <span className="mt-1 block text-xs text-danger">
                      This code contains non-ASCII lookalike characters (shown escaped)
                      and cannot be selected.
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {selected && !selected.confusableCode && (
        <div className="mt-4 flex flex-col gap-3 rounded-xl border border-blush-200 bg-blush-50 p-4">
          <p className="text-sm text-ink">
            Confirm the issuer for{" "}
            <span className="font-medium">
              {formatAssetCodeForDisplay(selected.code)}
            </span>
            . A trustline trusts this exact account, not just the code:
          </p>
          <p className="break-all font-mono text-xs text-ink">{selected.issuer}</p>
          <label className="flex items-start gap-2 text-sm text-ink">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 shrink-0 accent-blush-500"
              checked={issuerConfirmed}
              onChange={(e) => setIssuerConfirmed(e.target.checked)}
            />
            <span>
              I confirm the issuer is exactly{" "}
              <span className="break-all font-mono text-xs">{selected.issuer}</span>
            </span>
          </label>
          <div>
            <Button
              disabled={!issuerConfirmed}
              onClick={() => onSelect(selected.code, selected.issuer)}
            >
              Use this asset
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
