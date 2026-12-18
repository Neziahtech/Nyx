"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Card, CardTitle } from "./ui/Card";
import { Button } from "./ui/Button";
import { Badge } from "./ui/Badge";
import { Dialog } from "./ui/Dialog";
import { Input } from "./ui/Input";
import { useWallet } from "./WalletProvider";
import { explorerTxUrl, stellarConfig } from "../lib/stellar/config";
import { fetchHistoryPage, type HistoryEntry } from "../lib/stellar/payments";
import {
  browserHistoryNotesStore,
  HistoryNoteError,
  MAX_NOTE_LENGTH,
  MAX_TAGS,
  type HistoryNote,
} from "../lib/history-notes";
import { friendlyErrorMessage } from "../lib/errors";

type FormError = { field: "note" | "tags" | "form"; message: string } | null;

function toFormError(e: unknown): FormError {
  if (!(e instanceof HistoryNoteError)) {
    return {
      field: "form",
      message: e instanceof Error ? e.message : "Your note could not be saved.",
    };
  }
  if (e.code === "note-too-long") return { field: "note", message: e.message };
  if (e.code === "too-many-tags" || e.code === "tag-too-long") {
    return { field: "tags", message: e.message };
  }
  return { field: "form", message: e.message };
}

/**
 * Recent payments and operations from Horizon, newest first, with
 * cursor-based "Load more" pagination. Received rows use the muted green
 * and sent rows the deep neutral, so debits never read as errors.
 *
 * Each row can carry a local-only private note and tags, kept in this
 * browser's localStorage and keyed by network + account + transaction hash.
 * Notes are never sent to Horizon or any network endpoint.
 */
export function HistoryList() {
  const { publicKey, status, friendlyError } = useWallet();
  const [entries, setEntries] = useState<HistoryEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRef(0);

  const network = stellarConfig.name;
  const store = useMemo(() => browserHistoryNotesStore(), []);
  const [notes, setNotes] = useState<Record<string, HistoryNote>>({});
  const [hasAnyNotes, setHasAnyNotes] = useState(false);
  const [notesUnreadable, setNotesUnreadable] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [editing, setEditing] = useState<HistoryEntry | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftTags, setDraftTags] = useState("");
  const [formError, setFormError] = useState<FormError>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [lastSession, setLastSession] = useState(`${publicKey ?? ""}:${network}`);
  const session = `${publicKey ?? ""}:${network}`;

  // Switching account or network closes dialogs and clears the previous
  // account's outcome message, without an effect that cascades renders.
  if (session !== lastSession) {
    setLastSession(session);
    setEditing(null);
    setConfirmClear(false);
    setStatusMessage("");
  }

  const load = useCallback(
    async (after?: string) => {
      if (!publicKey) return;
      const id = ++requestId.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchHistoryPage(publicKey, after);
        if (id !== requestId.current) return; // stale response
        setEntries((prev) => (after ? [...prev, ...page.entries] : page.entries));
        setCursor(page.nextCursor);
      } catch (e) {
        if (id !== requestId.current) return;
        console.error(friendlyErrorMessage(e));
        setError(friendlyError(e));
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [publicKey, friendlyError]
  );

  useEffect(() => {
    if (publicKey) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- fetching history from Horizon (external system) on account change
      void load();
    } else {
      setEntries([]);
    }
  }, [publicKey, load]);

  const reloadNotes = useCallback(
    (account: string) => {
      if (!store) return;
      setNotes(store.list(account, network));
      setHasAnyNotes(store.hasAny());
      setNotesUnreadable(store.status() === "unreadable");
    },
    [store, network]
  );

  // Load this account + network's notes whenever the session changes.
  useEffect(() => {
    if (publicKey && store) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reading notes from localStorage (external system) on account change
      setNotes(store.list(publicKey, network));
      setHasAnyNotes(store.hasAny());
      setNotesUnreadable(store.status() === "unreadable");
    } else {
      setNotes({});
      setHasAnyNotes(false);
      setNotesUnreadable(false);
    }
  }, [publicKey, network, store]);

  const closeEditor = useCallback(() => {
    setEditing(null);
    setFormError(null);
  }, []);

  const closeClearConfirm = useCallback(() => {
    setConfirmClear(false);
  }, []);

  const openEditor = (entry: HistoryEntry) => {
    const existing = notes[entry.hash];
    setDraftNote(existing?.note ?? "");
    setDraftTags(existing?.tags.join(", ") ?? "");
    setFormError(null);
    setEditing(entry);
  };

  const saveNote = () => {
    if (!store || !publicKey || !editing) return;
    try {
      const hadUnreadable = store.status() === "unreadable";
      store.save(
        { account: publicKey, network, hash: editing.hash },
        { note: draftNote, tags: draftTags.split(",") }
      );
      reloadNotes(publicKey);
      setStatusMessage(
        hadUnreadable
          ? "Private note saved in this browser. Unreadable old notes were kept in a backup."
          : "Private note saved in this browser."
      );
      closeEditor();
    } catch (e) {
      setFormError(toFormError(e));
    }
  };

  const deleteNote = () => {
    if (!store || !publicKey || !editing) return;
    try {
      const hadUnreadable = store.status() === "unreadable";
      store.remove({ account: publicKey, network, hash: editing.hash });
      reloadNotes(publicKey);
      setStatusMessage(
        hadUnreadable
          ? "Private note deleted. Unreadable old notes were kept in a backup."
          : "Private note deleted."
      );
      closeEditor();
    } catch (e) {
      setFormError(toFormError(e));
    }
  };

  const clearAllNotes = () => {
    if (!store || !publicKey) return;
    try {
      store.clearAll();
      reloadNotes(publicKey);
      setConfirmClear(false);
      setStatusMessage("All private notes cleared from this browser.");
    } catch (e) {
      setConfirmClear(false);
      setStatusMessage(e instanceof Error ? e.message : "Notes could not be cleared.");
    }
  };

  if (!publicKey) return null;

  const editingNote = editing ? notes[editing.hash] : undefined;

  return (
    <Card>
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <CardTitle>Activity</CardTitle>
          <p className="text-xs text-dim">
            Private notes and tags are stored as plain text in this browser only. Anyone
            with access to this browser profile can read them. They stay after you lock or
            log out, and are never sent to the network.
          </p>
        </div>
        {store && (
          <Button
            variant="ghost"
            onClick={() => setConfirmClear(true)}
            disabled={!hasAnyNotes}
          >
            Clear all notes
          </Button>
        )}
      </div>
      {store && notesUnreadable && (
        <p role="alert" className="mb-3 text-xs text-danger">
          Stored notes in this browser could not be read (corrupt data or an unknown
          version). They are not shown. A backup is kept before new notes replace them.
        </p>
      )}
      {!store && (
        <p className="mb-3 text-xs text-dim">
          Browser storage is unavailable, so private notes cannot be kept on this device.
        </p>
      )}
      <p
        role="status"
        aria-live="polite"
        className={statusMessage ? "mb-3 text-sm text-success" : "sr-only"}
      >
        {statusMessage}
      </p>
      {error && <p className="mb-3 text-sm text-danger">{error}</p>}
      {entries.length === 0 && !loading && !error ? (
        <p className="text-sm text-dim">No transactions yet on this account.</p>
      ) : (
        <ul className="divide-y divide-blush-200">
          {entries.map((entry) => {
            const entryNote = notes[entry.hash];
            const hashHint = `${entry.hash.slice(0, 8)}…`;
            return (
              <li key={entry.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <p
                    className={`truncate text-sm font-medium ${
                      entry.direction === "received" ? "text-success" : "text-ink"
                    }`}
                  >
                    {entry.direction === "received" ? "+" : "−"}
                    {entry.amount}{" "}
                    {entry.assetCode === "native" ? "XLM" : entry.assetCode}
                  </p>
                  <p className="truncate text-xs text-dim">
                    {entry.direction === "received" ? "from" : "to"}{" "}
                    {entry.counterparty.slice(0, 6)}…{entry.counterparty.slice(-4)}
                    {entry.memo ? ` · ${entry.memo}` : ""}
                  </p>
                  {entryNote && (
                    <div className="mt-1.5 flex flex-col gap-1">
                      {entryNote.note && (
                        <p className="whitespace-pre-wrap break-words text-xs text-ink">
                          {entryNote.note}
                        </p>
                      )}
                      {entryNote.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {entryNote.tags.map((tag) => (
                            <Badge key={tag} tone="blush">
                              #{tag}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1">
                  <span className="text-xs text-dim">
                    {new Date(entry.createdAt).toLocaleString()}
                  </span>
                  {!entry.successful ? (
                    <Badge tone="danger">failed</Badge>
                  ) : (
                    <a
                      href={explorerTxUrl(entry.hash)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-xs font-medium text-blush-500 hover:text-blush-600"
                    >
                      view in explorer
                    </a>
                  )}
                  {store && (
                    <button
                      type="button"
                      onClick={() => openEditor(entry)}
                      aria-label={
                        entryNote
                          ? `Edit private note for transaction ${hashHint}`
                          : `Add private note for transaction ${hashHint}`
                      }
                      className="rounded-lg px-2 py-1 text-xs font-medium text-blush-600 transition-colors hover:bg-blush-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-blush-400"
                    >
                      {entryNote ? "Edit note" : "Add note"}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {cursor && (
        <div className="mt-4 text-center">
          <Button
            variant="secondary"
            onClick={() => void load(cursor ?? undefined)}
            disabled={loading}
          >
            {loading ? "Loading…" : "Load more"}
          </Button>
        </div>
      )}
      {loading && entries.length === 0 && (
        <p className="mt-2 text-center text-xs text-dim">Loading activity…</p>
      )}

      <Dialog
        open={editing !== null}
        onClose={closeEditor}
        labelledBy="history-note-dialog-title"
        describedBy="history-note-dialog-summary"
      >
        <h2 id="history-note-dialog-title" className="text-base font-semibold text-ink">
          {editingNote ? "Edit private note" : "Add private note"}
        </h2>
        <p id="history-note-dialog-summary" className="mt-1 text-xs text-dim">
          This note and its tags are stored as plain text in this browser only, and stay
          after lock or logout. Anyone with this browser profile can read them. They are
          never sent to Horizon or any network. Transaction{" "}
          <span className="font-mono">{editing?.hash.slice(0, 8)}…</span>
        </p>
        <form
          className="mt-4 flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            saveNote();
          }}
        >
          <div className="flex flex-col gap-1">
            <label htmlFor="history-note-text" className="text-sm font-medium text-ink">
              Private note
            </label>
            <textarea
              id="history-note-text"
              rows={3}
              value={draftNote}
              onChange={(e) => setDraftNote(e.target.value)}
              aria-invalid={formError?.field === "note" ? true : undefined}
              aria-describedby={
                formError?.field === "note"
                  ? "history-note-text-error"
                  : "history-note-hint"
              }
              placeholder="e.g. rent test"
              className={`rounded-xl border bg-white px-3 py-2 text-sm text-ink outline-none transition-colors placeholder:text-dim/60 focus:ring-2 focus:ring-blush-400 ${
                formError?.field === "note" ? "border-danger" : "border-blush-200"
              }`}
            />
            <p id="history-note-hint" className="text-xs text-dim">
              {draftNote.trim().length}/{MAX_NOTE_LENGTH} characters. Saved as plain text
              in this browser only.
            </p>
            {formError?.field === "note" && (
              <p
                id="history-note-text-error"
                role="alert"
                className="text-xs text-danger"
              >
                {formError.message}
              </p>
            )}
          </div>
          <Input
            id="history-note-tags"
            label="Tags"
            placeholder="rent, test"
            value={draftTags}
            onChange={(e) => setDraftTags(e.target.value)}
            hint={`Up to ${MAX_TAGS} tags, separated by commas.`}
            error={formError?.field === "tags" ? formError.message : undefined}
          />
          {formError?.field === "form" && (
            <p role="alert" className="text-xs text-danger">
              {formError.message}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {editingNote && (
              <Button
                type="button"
                variant="ghost"
                className="text-danger"
                onClick={deleteNote}
              >
                Delete note
              </Button>
            )}
            <Button type="button" variant="secondary" onClick={closeEditor}>
              Cancel
            </Button>
            <Button type="submit">Save note</Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={confirmClear}
        onClose={closeClearConfirm}
        labelledBy="clear-notes-dialog-title"
        describedBy="clear-notes-dialog-summary"
      >
        <h2 id="clear-notes-dialog-title" className="text-base font-semibold text-ink">
          Clear all private notes?
        </h2>
        <p id="clear-notes-dialog-summary" className="mt-2 text-sm text-ink">
          This removes every private note and tag stored in this browser for all accounts,
          networks, and history entries. Your wallet, keys, and funds are not affected.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={closeClearConfirm}>
            Cancel
          </Button>
          <Button variant="danger" onClick={clearAllNotes}>
            Clear all notes
          </Button>
        </div>
      </Dialog>
    </Card>
  );
}
