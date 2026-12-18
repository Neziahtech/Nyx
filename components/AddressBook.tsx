"use client";

import { useMemo, useRef, useState } from "react";

import { Button } from "./ui/Button";
import { Input } from "./ui/Input";
import {
  browserContactStore,
  contactFingerprint,
  MAX_IMPORT_BYTES,
  type Contact,
  type ImportReport,
} from "../lib/contacts";

/** Cap what one render paints; search narrows the rest. */
const RENDER_CAP = 100;

/**
 * Address book manager, opened from the send form. Picking a contact
 * hands the full address back; the nickname is only a label and never
 * stands in for the address on the review screen.
 */
export function AddressBook({
  onSelect,
  onChanged,
}: {
  onSelect?: (contact: Contact) => void;
  onChanged?: () => void;
}) {
  const store = useMemo(() => browserContactStore(), []);
  const [contacts, setContacts] = useState<Contact[]>(() => store?.list() ?? []);
  const [query, setQuery] = useState("");
  const [nickname, setNickname] = useState("");
  const [address, setAddress] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<{
    text: string;
    report: ImportReport;
  } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const rows = q
      ? contacts.filter(
          (c) =>
            c.nickname.toLowerCase().includes(q) ||
            c.address.toLowerCase().includes(q)
        )
      : contacts;
    return rows.slice(0, RENDER_CAP);
  }, [contacts, query]);

  if (!store) {
    return (
      <p className="text-sm text-danger" role="alert">
        Browser storage is unavailable, so contacts cannot be kept on this device.
      </p>
    );
  }

  const refresh = (note: string) => {
    setContacts(store.list());
    setMessage(note);
    setError(null);
    onChanged?.();
  };

  const fail = (e: unknown) => {
    setError(e instanceof Error ? e.message : "Something went wrong.");
    setMessage(null);
  };

  const submit = () => {
    try {
      if (editingId) {
        store.update(editingId, nickname, address);
        refresh(`Saved changes to ${nickname.trim()}.`);
      } else {
        store.add(nickname, address);
        refresh(`Saved ${nickname.trim()} to your address book.`);
      }
      setNickname("");
      setAddress("");
      setEditingId(null);
    } catch (e) {
      fail(e);
    }
  };

  const startEdit = (c: Contact) => {
    setEditingId(c.id);
    setNickname(c.nickname);
    setAddress(c.address);
    setError(null);
    setMessage(null);
  };

  const remove = (c: Contact) => {
    try {
      store.remove(c.id);
      if (editingId === c.id) {
        setEditingId(null);
        setNickname("");
        setAddress("");
      }
      refresh(`Removed ${c.nickname}.`);
    } catch (e) {
      fail(e);
    }
  };

  const exportFile = () => {
    const blob = new Blob([store.exportJson()], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "nyx-contacts.json";
    a.click();
    URL.revokeObjectURL(url);
    setMessage("Contacts exported as nyx-contacts.json.");
    setError(null);
  };

  const readImport = async (file: File) => {
    setPendingImport(null);
    if (file.size > MAX_IMPORT_BYTES) {
      fail(
        new Error(
          `Import file is too large (limit ${MAX_IMPORT_BYTES / 1024} KB). Nothing was imported.`
        )
      );
      return;
    }
    try {
      const text = await file.text();
      const report = store.importJson(text);
      if (report.needsConsent) {
        // Some rows clash or are invalid. Nothing was written; the user
        // sees the summary and decides before any partial import.
        setPendingImport({ text, report });
        setMessage(null);
        setError(null);
      } else {
        refresh(
          report.added.length === 1
            ? "Imported 1 contact."
            : `Imported ${report.added.length} contacts.`
        );
      }
    } catch (e) {
      fail(e);
    }
  };

  const confirmImport = () => {
    if (!pendingImport) return;
    try {
      const report = store.importJson(pendingImport.text, { confirmPartial: true });
      setPendingImport(null);
      refresh(
        `Imported ${report.added.length}, skipped ${report.skipped.length}. Existing contacts were not changed.`
      );
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-blush-200 bg-blush-50 px-3 py-3">
      <p className="text-sm font-medium text-ink">Address book</p>
      <p className="text-xs text-dim">
        Contacts stay in this browser. Picking one fills the full address above so
        you can check it before sending.
      </p>

      <Input
        label="Search contacts"
        placeholder="Nickname or address"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />

      {visible.length === 0 ? (
        <p className="text-sm text-dim">
          {contacts.length === 0
            ? "No contacts saved yet."
            : "No contact matches that search."}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {visible.map((c) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center gap-2 rounded-xl bg-white px-3 py-2"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-ink">
                  {c.nickname}
                </span>
                <span className="block font-mono text-xs text-dim">
                  {contactFingerprint(c.address)}
                </span>
              </span>
              {onSelect && (
                <Button variant="secondary" onClick={() => onSelect(c)}>
                  Use
                </Button>
              )}
              <Button variant="ghost" onClick={() => startEdit(c)}>
                Edit
              </Button>
              <Button variant="ghost" onClick={() => remove(c)}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {contacts.length > visible.length && (
        <p className="text-xs text-dim">
          Showing {visible.length} of {contacts.length}. Search to narrow the list.
        </p>
      )}

      <div className="flex flex-col gap-3">
        <Input
          label={editingId ? "Edit nickname" : "Nickname"}
          placeholder="e.g. Sister"
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
        />
        <Input
          label="Stellar address"
          placeholder="G…"
          value={address}
          onChange={(e) => setAddress(e.target.value)}
        />
        <div className="flex flex-wrap gap-2">
          <Button onClick={submit}>
            {editingId ? "Save changes" : "Add contact"}
          </Button>
          {editingId && (
            <Button
              variant="secondary"
              onClick={() => {
                setEditingId(null);
                setNickname("");
                setAddress("");
              }}
            >
              Cancel edit
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={exportFile}>
          Export JSON
        </Button>
        <Button variant="secondary" onClick={() => fileRef.current?.click()}>
          Import JSON
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept="application/json,.json"
          className="hidden"
          aria-label="Import contacts JSON file"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void readImport(file);
          }}
        />
      </div>

      {pendingImport && (
        <div className="rounded-xl bg-white px-3 py-3" role="alert">
          <p className="text-sm font-medium text-ink">
            Import paused. Nothing has been added yet.
          </p>
          <p className="mt-1 text-sm text-dim">
            {pendingImport.report.skipped.length} row(s) would be skipped. Existing
            contacts are never overwritten.
          </p>
          <ul className="mt-2 list-disc pl-5 text-sm text-dim">
            {pendingImport.report.skipped.slice(0, 10).map((s, i) => (
              <li key={i}>
                {s.nickname}: {s.reason}
              </li>
            ))}
          </ul>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={confirmImport}>Import the rest</Button>
            <Button variant="secondary" onClick={() => setPendingImport(null)}>
              Cancel import
            </Button>
          </div>
        </div>
      )}

      {message && (
        <p className="text-sm text-success" role="status">
          {message}
        </p>
      )}
      {error && (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
