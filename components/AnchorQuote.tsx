"use client";

import { SEP38_DRAFT_LABEL, isQuoteExpired, type Sep38Quote } from "../lib/anchors/sep38";
import type { AnchorAsset } from "../lib/anchors/sep24";
import { Button } from "./ui/Button";

export interface AnchorQuoteProps {
  quote: Sep38Quote | null;
  loading: boolean;
  error: string | null;
  asset: AnchorAsset | undefined;
  /** Whether the anchor is configured with a SEP-38 quote server. */
  quoteAvailable: boolean;
  canRequest: boolean;
  onRequest: () => void;
}

/**
 * Indicative SEP-38 quote panel. SEP-38 is a draft standard, so every figure
 * is labelled indicative/draft and never shown as a guaranteed rate.
 */
export function AnchorQuote({
  quote,
  loading,
  error,
  asset,
  quoteAvailable,
  canRequest,
  onRequest,
}: AnchorQuoteProps) {
  if (!quoteAvailable && !quote) {
    return (
      <div className="mt-4 rounded-xl border border-blush-200 p-3">
        <p className="text-sm font-medium text-ink">{SEP38_DRAFT_LABEL}</p>
        <p className="mt-1 text-xs text-dim">
          This anchor does not offer SEP-38 quotes in Nyx. You can continue and check the
          figures on the anchor site.
        </p>
      </div>
    );
  }

  const expired = quote ? isQuoteExpired(quote) : false;
  const code = asset?.code ?? "asset";

  return (
    <div className="mt-4 rounded-xl border border-blush-200 p-3" aria-live="polite">
      <p className="text-sm font-medium text-ink">{SEP38_DRAFT_LABEL}</p>
      <p className="mt-1 text-xs text-dim">
        Indicative only — SEP-38 is a draft standard and no rate is guaranteed. Confirm
        the final figures on the anchor site before you commit.
      </p>
      {loading && <p className="mt-2 text-sm text-dim">Fetching indicative quote…</p>}
      {error && (
        <div className="mt-2">
          <p className="text-sm text-danger">{error}</p>
          {canRequest && (
            <Button
              variant="secondary"
              className="mt-2"
              onClick={onRequest}
              disabled={loading}
            >
              Retry quote
            </Button>
          )}
        </div>
      )}
      {quote && !loading && (
        <>
          <dl className="mt-2 space-y-1 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-dim">Price</dt>
              <dd className="text-ink">{quote.price}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-dim">You sell</dt>
              <dd className="text-ink">{quote.sellAmount}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-dim">You receive</dt>
              <dd className="text-ink">
                {quote.buyAmount} {code}
              </dd>
            </div>
            {quote.expiresAt && (
              <div className="flex justify-between gap-3">
                <dt className="text-dim">Expires</dt>
                <dd className="text-ink">{new Date(quote.expiresAt).toLocaleString()}</dd>
              </div>
            )}
          </dl>
          {expired && (
            <p className="mt-2 text-xs text-danger">
              This indicative quote has expired. Get a new quote or check the live rate on
              the anchor site.
            </p>
          )}
        </>
      )}
      <div className="mt-2">
        <Button variant="secondary" onClick={onRequest} disabled={!canRequest || loading}>
          {loading ? "Fetching quote…" : quote ? "Refresh quote" : "Get indicative quote"}
        </Button>
      </div>
    </div>
  );
}
