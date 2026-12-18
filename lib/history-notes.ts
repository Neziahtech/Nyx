/**
 * Local private notes and tags on history entries.
 *
 * UI-free on purpose: storage sits behind a small interface so tests use a
 * Map and the browser passes localStorage. Notes are keyed by network +
 * account public key + transaction hash so one account or network never
 * sees another's notes. Nothing here talks to Horizon or any network
 * endpoint, and no secret or session material is read or written.
 */

export const HISTORY_NOTES_STORAGE_KEY = "nyx.history-notes.v1";
export const HISTORY_NOTES_BACKUP_STORAGE_KEY = "nyx.history-notes.v1.backup";
export const HISTORY_NOTES_SCHEMA_VERSION = 1;
export const MAX_NOTE_LENGTH = 280;
export const MAX_TAGS = 4;
export const MAX_TAG_LENGTH = 20;

export interface HistoryNote {
  note: string;
  tags: string[];
  updatedAt: string;
}

export interface HistoryNoteScope {
  /** Public key (G-address) of the signed-in account. Not secret. */
  account: string;
  /** Network name, e.g. "testnet" or "mainnet". */
  network: string;
  /** Transaction hash (hex). */
  hash: string;
}

export interface HistoryNotesStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type HistoryNoteErrorCode =
  | "note-too-long"
  | "too-many-tags"
  | "tag-too-long"
  | "empty"
  | "storage-full"
  | "backup-failed";

export type HistoryNotesStatus = "empty" | "ok" | "unreadable";

export class HistoryNoteError extends Error {
  readonly code: HistoryNoteErrorCode;
  constructor(code: HistoryNoteErrorCode, message: string) {
    super(message);
    this.name = "HistoryNoteError";
    this.code = code;
  }
}

interface StoredNotes {
  version: number;
  notes: Record<string, HistoryNote>;
}

// Bidi and control characters can make a note or tag display differently
// than what was typed, so they are stripped before storage. Newlines and
// tabs are kept in the note body.
const BIDI_OR_CONTROL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function entryKey(account: string, network: string, hash: string): string {
  return `${network}:${account}:${hash}`;
}

function cleanNote(raw: string): string {
  const note = raw.replace(BIDI_OR_CONTROL, "").trim();
  if (note.length > MAX_NOTE_LENGTH) {
    throw new HistoryNoteError(
      "note-too-long",
      `Note must be at most ${MAX_NOTE_LENGTH} characters.`
    );
  }
  return note;
}

function cleanTags(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of raw) {
    const tag = value
      .replace(BIDI_OR_CONTROL, "")
      .trim()
      .replace(/^#+/, "")
      .replace(/\s+/g, " ");
    if (!tag) continue;
    if (tag.length > MAX_TAG_LENGTH) {
      throw new HistoryNoteError(
        "tag-too-long",
        `Each tag must be at most ${MAX_TAG_LENGTH} characters.`
      );
    }
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  if (out.length > MAX_TAGS) {
    throw new HistoryNoteError(
      "too-many-tags",
      `Add at most ${MAX_TAGS} tags per entry.`
    );
  }
  return out;
}

function isHistoryNote(value: unknown): value is HistoryNote {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (typeof v.note !== "string") return false;
  if (!Array.isArray(v.tags) || v.tags.some((t) => typeof t !== "string")) {
    return false;
  }
  if (typeof v.updatedAt !== "string") return false;
  return true;
}

export interface HistoryNotesStore {
  /** Note for one entry, or null when none is saved. */
  get(scope: HistoryNoteScope): HistoryNote | null;
  /** All notes for an account on a network, keyed by transaction hash. */
  list(account: string, network: string): Record<string, HistoryNote>;
  /** Create or replace the note and tags for one entry. */
  save(scope: HistoryNoteScope, input: { note: string; tags?: string[] }): HistoryNote;
  /** Delete the note for one entry. */
  remove(scope: HistoryNoteScope): void;
  /** Delete every stored note; touches only the notes key, never the keystore. */
  clearAll(): void;
  /** Whether any note (or unreadable book) exists in this browser, for any account/network. */
  hasAny(): boolean;
  /** "unreadable" when the stored book is corrupt or has an unknown version. */
  status(): HistoryNotesStatus;
}

export function createHistoryNotesStore(
  storage: HistoryNotesStorage,
  options: { key?: string; now?: () => Date } = {}
): HistoryNotesStore {
  const key = options.key ?? HISTORY_NOTES_STORAGE_KEY;
  const backupKey = `${key}.backup`;
  const now = options.now ?? (() => new Date());

  interface ReadBook {
    raw: string | null;
    notes: Record<string, HistoryNote>;
    unreadable: boolean;
  }

  function readBook(): ReadBook {
    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      return { raw: null, notes: {}, unreadable: false };
    }
    if (!raw) return { raw: null, notes: {}, unreadable: false };
    try {
      const parsed = JSON.parse(raw) as Partial<StoredNotes> | null;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        parsed.version !== HISTORY_NOTES_SCHEMA_VERSION ||
        !parsed.notes ||
        typeof parsed.notes !== "object" ||
        Array.isArray(parsed.notes)
      ) {
        throw new Error("unknown schema");
      }
      const out: Record<string, HistoryNote> = {};
      for (const [entry, value] of Object.entries(parsed.notes)) {
        if (!isHistoryNote(value)) continue;
        // Drop rows that no longer fit the limits instead of failing all.
        try {
          const note = cleanNote(value.note);
          const tags = cleanTags(value.tags);
          if (!note && tags.length === 0) continue;
          out[entry] = { note, tags, updatedAt: value.updatedAt };
        } catch {
          continue;
        }
      }
      return { raw, notes: out, unreadable: false };
    } catch {
      // Corrupt or unknown-version value: degrade to "no notes" rather than
      // crashing history. Keep the raw text so the next save can back it up
      // instead of silently destroying it.
      return { raw, notes: {}, unreadable: true };
    }
  }

  function load(): Record<string, HistoryNote> {
    return readBook().notes;
  }

  function saveBook(notes: Record<string, HistoryNote>, previous: ReadBook): void {
    if (previous.unreadable && previous.raw !== null) {
      try {
        storage.setItem(backupKey, previous.raw);
      } catch {
        throw new HistoryNoteError(
          "backup-failed",
          "Stored notes could not be read, and a backup could not be saved. Nothing was changed."
        );
      }
    }
    const book: StoredNotes = {
      version: HISTORY_NOTES_SCHEMA_VERSION,
      notes,
    };
    try {
      storage.setItem(key, JSON.stringify(book));
    } catch {
      throw new HistoryNoteError(
        "storage-full",
        "Your note could not be saved. Browser storage may be full or blocked."
      );
    }
  }

  return {
    get(scope) {
      return load()[entryKey(scope.account, scope.network, scope.hash)] ?? null;
    },

    list(account, network) {
      const prefix = `${network}:${account}:`;
      const out: Record<string, HistoryNote> = {};
      for (const [entry, value] of Object.entries(load())) {
        if (!entry.startsWith(prefix)) continue;
        const hash = entry.slice(prefix.length);
        if (hash) out[hash] = value;
      }
      return out;
    },

    save(scope, input) {
      const note = cleanNote(input.note ?? "");
      const tags = cleanTags(input.tags ?? []);
      if (!note && tags.length === 0) {
        throw new HistoryNoteError(
          "empty",
          "Add a note or at least one tag before saving."
        );
      }
      const previous = readBook();
      const notes = previous.notes;
      const saved: HistoryNote = {
        note,
        tags,
        updatedAt: now().toISOString(),
      };
      notes[entryKey(scope.account, scope.network, scope.hash)] = saved;
      saveBook(notes, previous);
      return saved;
    },

    remove(scope) {
      const previous = readBook();
      const notes = previous.notes;
      delete notes[entryKey(scope.account, scope.network, scope.hash)];
      saveBook(notes, previous);
    },

    clearAll() {
      try {
        storage.removeItem(key);
      } catch {
        throw new HistoryNoteError(
          "storage-full",
          "Notes could not be cleared. Browser storage may be blocked."
        );
      }
    },

    hasAny() {
      const book = readBook();
      return book.unreadable || Object.keys(book.notes).length > 0;
    },

    status() {
      const book = readBook();
      if (book.unreadable) return "unreadable";
      return book.raw === null ? "empty" : "ok";
    },
  };
}

/** Browser store, or null where localStorage is unavailable. */
export function browserHistoryNotesStore(): HistoryNotesStore | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return createHistoryNotesStore(window.localStorage);
  } catch {
    return null;
  }
}
