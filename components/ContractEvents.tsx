"use client";

import { useRef, useState, type FormEvent } from "react";

import {
  createEventPager,
  describeEmptyEventState,
  describeFreshness,
  EventQueryError,
  type DecodedEvent,
  type EventPage,
  type EventPager,
} from "../lib/soroban/events";
import { isValidContractId } from "../lib/stellar/validation";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { Card, CardTitle } from "./ui/Card";
import { Input } from "./ui/Input";

const MAX_TOPICS_BEFORE_EXPAND = 3;
const MAX_VALUE_CHARS = 240;
const MAX_RAW_CHARS = 300;

function ContractId({ id }: { id: string }) {
  if (!id) return <span className="text-xs text-dim">not reported</span>;
  return <code className="break-all text-xs text-ink">{id}</code>;
}

function Topic({ part, index }: { part: DecodedEvent["topics"][number]; index: number }) {
  return (
    <li className="min-w-0">
      <span className="text-xs text-dim">
        topic {index + 1} ({part.typeLabel})
      </span>
      <code className="block break-all text-xs text-ink">
        {part.decoded
          ? part.display
          : `could not decode (raw base64): ${part.raw || "(missing)"}`}
      </code>
    </li>
  );
}

function EventRow({
  event,
  expanded,
  onToggle,
}: {
  event: DecodedEvent;
  expanded: boolean;
  onToggle: () => void;
}) {
  const valueText = event.value.decoded
    ? event.value.display
    : `could not decode (raw base64): ${event.value.raw || "(missing)"}`;
  const cap = event.value.decoded ? MAX_VALUE_CHARS : MAX_RAW_CHARS;
  const valueClipped = valueText.length > cap;
  const shownValue =
    expanded || !valueClipped ? valueText : `${valueText.slice(0, cap)}…`;
  const topicsShown = expanded
    ? event.topics
    : event.topics.slice(0, MAX_TOPICS_BEFORE_EXPAND);
  const hiddenTopics = event.topics.length - topicsShown.length;

  return (
    <li className="flex min-w-0 flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={event.undecodable ? "danger" : "neutral"}>
          {event.undecodable
            ? "could not decode"
            : event.type === "contract"
              ? "contract event"
              : "event"}
        </Badge>
        <span className="text-xs text-ink">Ledger {event.ledger || "unknown"}</span>
        <span className="text-xs text-dim">
          {event.closedAt ?? "ledger time not reported"}
        </span>
      </div>

      <div className="min-w-0">
        <p className="text-xs text-dim">Contract</p>
        <ContractId id={event.contractId} />
      </div>

      {event.topics.length > 0 && (
        <div className="min-w-0">
          <p className="text-xs text-dim">Topics</p>
          <ul className="flex flex-col gap-1">
            {topicsShown.map((part, index) => (
              <Topic key={`${event.key}-topic-${index}`} part={part} index={index} />
            ))}
          </ul>
          {hiddenTopics > 0 && (
            <Button variant="ghost" className="mt-1" onClick={onToggle}>
              Show all {event.topics.length} topics
            </Button>
          )}
        </div>
      )}

      <div className="min-w-0">
        <p className="text-xs text-dim">Value ({event.value.typeLabel})</p>
        <code className="block break-all text-xs text-ink">{shownValue}</code>
        {valueClipped && (
          <Button variant="ghost" className="mt-1" onClick={onToggle}>
            {expanded ? "Show less" : "Show full value"}
          </Button>
        )}
      </div>

      {event.txHash && (
        <p className="break-all text-xs text-dim">
          Transaction <code>{event.txHash}</code>
        </p>
      )}
    </li>
  );
}

/**
 * Read-only contract event viewer (issue #131).
 *
 * Filters by contract id and optional topic text, pages with cursor
 * de-duplication, and shows per-event decoding honesty: known ScVal shapes
 * are decoded, anything else stays visible as raw base64 labelled
 * "could not decode". Nyx signs and submits nothing here.
 */
export function ContractEvents() {
  const [contractId, setContractId] = useState("");
  const [topicText, setTopicText] = useState("");
  const [startLedger, setStartLedger] = useState("");
  const [contractError, setContractError] = useState<string>();
  const [topicError, setTopicError] = useState<string>();
  const [startLedgerError, setStartLedgerError] = useState<string>();
  const [error, setError] = useState<{ message: string; guidance?: string }>();
  const [events, setEvents] = useState<DecodedEvent[]>([]);
  const [meta, setMeta] = useState<{
    latestLedger?: number;
    oldestLedger?: number;
    latestLedgerCloseTime?: string;
    readAt: number;
  }>();
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const pagerRef = useRef<EventPager | null>(null);

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const applyPage = (page: EventPage, append: boolean) => {
    setEvents((prev) => (append ? [...prev, ...page.events] : page.events));
    setHasMore(page.hasMore);
    setMeta({
      latestLedger: page.latestLedger ?? meta?.latestLedger,
      oldestLedger: page.oldestLedger ?? meta?.oldestLedger,
      latestLedgerCloseTime: page.latestLedgerCloseTime ?? meta?.latestLedgerCloseTime,
      readAt: Date.now(),
    });
  };

  const load = async (pager: EventPager, append: boolean) => {
    setLoading(true);
    setError(undefined);
    try {
      applyPage(await pager.next(), append);
    } catch (cause) {
      if (cause instanceof EventQueryError) {
        setError({
          message: cause.message,
          guidance: cause.guidance,
        });
      } else {
        setError({
          message: "Could not read contract events. Check your connection and try again.",
        });
      }
    } finally {
      setLoading(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setContractError(undefined);
    setTopicError(undefined);
    setStartLedgerError(undefined);
    setError(undefined);

    if (!isValidContractId(contractId)) {
      setContractError(
        "Enter a valid contract id (C-address, 56 characters, checksum included)."
      );
      return;
    }
    if (topicText.trim().length > 64) {
      setTopicError("Topic text must be 64 characters or fewer.");
      return;
    }
    let start: number | undefined;
    if (startLedger.trim()) {
      if (!/^\d+$/.test(startLedger.trim()) || Number(startLedger.trim()) < 1) {
        setStartLedgerError("Start ledger must be a whole number of 1 or more.");
        return;
      }
      start = Number(startLedger.trim());
    }

    const pager = createEventPager({
      contractIds: [contractId.trim()],
      topicText: topicText.trim() || undefined,
      startLedger: start,
    });
    pagerRef.current = pager;
    setEvents([]);
    setExpandedIds(new Set());
    setMeta(undefined);
    setSearched(true);
    void load(pager, false);
  };

  const loadMore = () => {
    if (!pagerRef.current || loading) return;
    void load(pagerRef.current, true);
  };

  const refreshing = loading && searched;

  return (
    <Card>
      <CardTitle>Contract events</CardTitle>
      <p className="mb-4 text-sm text-dim">
        Read contract events from the configured Soroban RPC server. Known topic and value
        shapes are decoded; anything else stays visible as raw base64. Nothing is signed
        or submitted.
      </p>

      <form onSubmit={submit} className="flex flex-col gap-3">
        <Input
          label="Contract id"
          value={contractId}
          onChange={(event) => setContractId(event.target.value)}
          placeholder="C…"
          hint="C-address of the contract whose events you want to read."
          error={contractError}
          autoComplete="off"
          spellCheck={false}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            label="Topic text (optional)"
            value={topicText}
            onChange={(event) => setTopicText(event.target.value)}
            placeholder="transfer"
            hint="Matches a decoded topic segment, e.g. a symbol."
            error={topicError}
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            label="Start ledger (optional)"
            value={startLedger}
            onChange={(event) => setStartLedger(event.target.value)}
            placeholder="Newest ledger"
            hint="Leave empty to start from the newest ledger."
            error={startLedgerError}
            inputMode="numeric"
            autoComplete="off"
          />
        </div>
        <div>
          <Button type="submit" disabled={loading}>
            {loading && !refreshing ? "Reading events…" : "Load events"}
          </Button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-danger px-3 py-2 text-sm text-ink"
        >
          <p>{error.message}</p>
          {error.guidance && <p className="mt-1 text-xs text-dim">{error.guidance}</p>}
          {events.length > 0 && (
            <Button
              variant="secondary"
              className="mt-2"
              onClick={loadMore}
              disabled={loading}
            >
              Try loading more again
            </Button>
          )}
        </div>
      )}

      {meta && (
        <p role="status" className="mt-4 text-xs text-dim">
          Freshness:{" "}
          {describeFreshness(meta.latestLedgerCloseTime, meta.latestLedger, meta.readAt)}
          {meta.oldestLedger !== undefined
            ? ` · server keeps ledgers from ${meta.oldestLedger}`
            : ""}
        </p>
      )}

      {searched && !loading && events.length === 0 && !error && (
        <p
          role="status"
          className="mt-4 rounded-lg bg-blush-100 px-3 py-2 text-sm text-ink"
        >
          {describeEmptyEventState(
            contractId.trim(),
            startLedger.trim() ? Number(startLedger.trim()) : undefined
          )}
        </p>
      )}

      {events.length > 0 && (
        <div className="mt-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-ink">
              {events.length} event{events.length === 1 ? "" : "s"}
            </h3>
            {loading && (
              <span role="status" className="text-xs text-dim">
                Loading more events…
              </span>
            )}
          </div>
          <ul className="divide-y divide-blush-200" aria-live="polite">
            {events.map((event) => (
              <EventRow
                key={event.key}
                event={event}
                expanded={expandedIds.has(event.key)}
                onToggle={() => toggleExpanded(event.key)}
              />
            ))}
          </ul>
          {hasMore && (
            <div className="mt-3">
              <Button variant="secondary" onClick={loadMore} disabled={loading}>
                {loading ? "Loading more events…" : "Load more events"}
              </Button>
            </div>
          )}
          {!hasMore && (
            <p className="mt-3 text-xs text-dim">
              End of the events the server returned.
            </p>
          )}
        </div>
      )}
    </Card>
  );
}
