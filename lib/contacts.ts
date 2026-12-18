import { isValidAddress } from "./stellar/validation";

/**
 * Local address book. UI-free on purpose: storage sits behind a small
 * interface so tests use a Map and the browser passes localStorage.
 * Contacts never leave the device except in a file the user exports.
 */

export const CONTACTS_STORAGE_KEY = "nyx.contacts.v1";
export const CONTACTS_SCHEMA_VERSION = 1;
export const MAX_CONTACTS = 500;
export const MAX_NICKNAME_LENGTH = 40;
export const MAX_IMPORT_BYTES = 256 * 1024;

export interface Contact {
  id: string;
  nickname: string;
  address: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContactStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type ContactErrorCode =
  | "invalid-nickname"
  | "nickname-looks-like-address"
  | "invalid-address"
  | "duplicate-nickname"
  | "duplicate-address"
  | "not-found"
  | "too-many"
  | "storage-full"
  | "bad-import";

export class ContactError extends Error {
  readonly code: ContactErrorCode;
  constructor(code: ContactErrorCode, message: string) {
    super(message);
    this.name = "ContactError";
    this.code = code;
  }
}

export interface ImportSkip {
  nickname: string;
  reason: string;
}

export interface ImportReport {
  added: Contact[];
  skipped: ImportSkip[];
  /** True when nothing was written because consent is still needed. */
  needsConsent: boolean;
}

interface StoredBook {
  version: number;
  contacts: Contact[];
}

// Bidi and control characters can make a nickname display as a
// different name than the one stored, so they never reach storage.
const BIDI_OR_CONTROL =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function cleanNickname(raw: string): string {
  const nickname = raw.replace(BIDI_OR_CONTROL, "").trim().replace(/\s+/g, " ");
  if (!nickname) {
    throw new ContactError("invalid-nickname", "Give the contact a nickname.");
  }
  // A nickname that reads as an address defeats the point of the book and
  // can hide a look-alike swap, so refuse anything address-shaped.
  if (isValidAddress(nickname) || /^G[A-Z2-7]{20,}$/.test(nickname)) {
    throw new ContactError(
      "nickname-looks-like-address",
      "That nickname looks like a Stellar address. Pick a plain name instead."
    );
  }
  if (nickname.length > MAX_NICKNAME_LENGTH) {
    throw new ContactError(
      "invalid-nickname",
      `Nickname must be at most ${MAX_NICKNAME_LENGTH} characters.`
    );
  }
  return nickname;
}

function cleanAddress(raw: string): string {
  const address = raw.trim();
  if (!isValidAddress(address)) {
    throw new ContactError(
      "invalid-address",
      "Enter a valid Stellar account address (starts with G, 56 characters)."
    );
  }
  return address;
}

function isContact(value: unknown): value is Contact {
  if (!value || typeof value !== "object") return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    c.id.length > 0 &&
    typeof c.nickname === "string" &&
    typeof c.address === "string" &&
    typeof c.createdAt === "string" &&
    typeof c.updatedAt === "string"
  );
}

/** Short check string for eyeballing: first and last six characters. */
export function contactFingerprint(address: string): string {
  const a = address.trim();
  return a.length <= 13 ? a : `${a.slice(0, 6)}…${a.slice(-6)}`;
}

export interface ContactStore {
  list(): Contact[];
  search(query: string): Contact[];
  add(nickname: string, address: string): Contact;
  update(id: string, nickname: string, address: string): Contact;
  remove(id: string): void;
  exportJson(): string;
  importJson(text: string, options?: { confirmPartial?: boolean }): ImportReport;
}

export function createContactStore(
  storage: ContactStorage,
  options: {
    key?: string;
    now?: () => Date;
    makeId?: () => string;
  } = {}
): ContactStore {
  const key = options.key ?? CONTACTS_STORAGE_KEY;
  const now = options.now ?? (() => new Date());
  let counter = 0;
  const makeId =
    options.makeId ??
    (() =>
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `c-${now().getTime()}-${++counter}`);

  function load(): Contact[] {
    let raw: string | null;
    try {
      raw = storage.getItem(key);
    } catch {
      return [];
    }
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as StoredBook;
      if (parsed.version !== CONTACTS_SCHEMA_VERSION || !Array.isArray(parsed.contacts)) {
        throw new Error("unknown schema");
      }
      // Keep only rows that still validate; one bad row must not brick
      // the whole book. Duplicates in storage keep the first copy.
      const seenNick = new Set<string>();
      const seenAddr = new Set<string>();
      const out: Contact[] = [];
      for (const row of parsed.contacts) {
        if (!isContact(row)) continue;
        let nickname: string;
        let address: string;
        try {
          nickname = cleanNickname(row.nickname);
          address = cleanAddress(row.address);
        } catch {
          continue;
        }
        const nickKey = nickname.toLowerCase();
        if (seenNick.has(nickKey) || seenAddr.has(address)) continue;
        seenNick.add(nickKey);
        seenAddr.add(address);
        out.push({ ...row, nickname, address });
        if (out.length >= MAX_CONTACTS) break;
      }
      return out;
    } catch {
      // Corrupt value: park it aside once so it is not silently lost,
      // then start from an empty book instead of crashing the send page.
      try {
        if (!storage.getItem(`${key}.corrupt`)) {
          storage.setItem(`${key}.corrupt`, raw);
        }
      } catch {
        // Storage may be full or blocked; an empty book still works.
      }
      return [];
    }
  }

  function save(contacts: Contact[]): void {
    const book: StoredBook = { version: CONTACTS_SCHEMA_VERSION, contacts };
    try {
      storage.setItem(key, JSON.stringify(book));
    } catch {
      throw new ContactError(
        "storage-full",
        "Contacts could not be saved. Browser storage may be full or blocked."
      );
    }
  }

  function checkDuplicates(
    contacts: Contact[],
    nickname: string,
    address: string,
    exceptId?: string
  ): void {
    for (const c of contacts) {
      if (c.id === exceptId) continue;
      if (c.nickname.toLowerCase() === nickname.toLowerCase()) {
        throw new ContactError(
          "duplicate-nickname",
          `A contact named "${c.nickname}" already exists.`
        );
      }
      if (c.address === address) {
        throw new ContactError(
          "duplicate-address",
          `That address is already saved as "${c.nickname}".`
        );
      }
    }
  }

  const sorted = (contacts: Contact[]) =>
    [...contacts].sort((a, b) => a.nickname.localeCompare(b.nickname));

  return {
    list() {
      return sorted(load());
    },

    search(query) {
      const q = query.trim().toLowerCase();
      const all = sorted(load());
      if (!q) return all;
      return all.filter(
        (c) =>
          c.nickname.toLowerCase().includes(q) ||
          c.address.toLowerCase().includes(q)
      );
    },

    add(nicknameRaw, addressRaw) {
      const nickname = cleanNickname(nicknameRaw);
      const address = cleanAddress(addressRaw);
      const contacts = load();
      if (contacts.length >= MAX_CONTACTS) {
        throw new ContactError(
          "too-many",
          `The address book holds at most ${MAX_CONTACTS} contacts.`
        );
      }
      checkDuplicates(contacts, nickname, address);
      const stamp = now().toISOString();
      const contact: Contact = {
        id: makeId(),
        nickname,
        address,
        createdAt: stamp,
        updatedAt: stamp,
      };
      save([...contacts, contact]);
      return contact;
    },

    update(id, nicknameRaw, addressRaw) {
      const nickname = cleanNickname(nicknameRaw);
      const address = cleanAddress(addressRaw);
      const contacts = load();
      const index = contacts.findIndex((c) => c.id === id);
      if (index < 0) {
        throw new ContactError("not-found", "That contact no longer exists.");
      }
      checkDuplicates(contacts, nickname, address, id);
      const updated: Contact = {
        ...contacts[index],
        nickname,
        address,
        updatedAt: now().toISOString(),
      };
      const next = [...contacts];
      next[index] = updated;
      save(next);
      return updated;
    },

    remove(id) {
      const contacts = load();
      if (!contacts.some((c) => c.id === id)) {
        throw new ContactError("not-found", "That contact no longer exists.");
      }
      save(contacts.filter((c) => c.id !== id));
    },

    exportJson() {
      const book: StoredBook = {
        version: CONTACTS_SCHEMA_VERSION,
        contacts: sorted(load()),
      };
      return JSON.stringify(book, null, 2);
    },

    importJson(text, importOptions = {}) {
      // Hostile files fail closed: size first, then schema, then every
      // row. Nothing is written until the whole file has been judged.
      if (new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
        throw new ContactError(
          "bad-import",
          `Import file is too large (limit ${MAX_IMPORT_BYTES / 1024} KB). Nothing was imported.`
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new ContactError(
          "bad-import",
          "Import file is not valid JSON. Nothing was imported."
        );
      }
      const book = parsed as Partial<StoredBook> | null;
      if (
        !book ||
        typeof book !== "object" ||
        book.version !== CONTACTS_SCHEMA_VERSION ||
        !Array.isArray(book.contacts)
      ) {
        throw new ContactError(
          "bad-import",
          "Import file does not match the Nyx contacts format. Nothing was imported."
        );
      }
      if (book.contacts.length > MAX_CONTACTS) {
        throw new ContactError(
          "bad-import",
          `Import file holds more than ${MAX_CONTACTS} contacts. Nothing was imported.`
        );
      }

      const existing = load();
      const takenNick = new Map(existing.map((c) => [c.nickname.toLowerCase(), c]));
      const takenAddr = new Map(existing.map((c) => [c.address, c]));
      const stamp = now().toISOString();
      const added: Contact[] = [];
      const skipped: ImportSkip[] = [];

      for (const row of book.contacts) {
        const label =
          row && typeof row === "object" && typeof (row as Contact).nickname === "string"
            ? (row as Contact).nickname.replace(BIDI_OR_CONTROL, "")
            : "(unnamed)";
        if (!isContact(row)) {
          skipped.push({ nickname: label, reason: "row is missing fields" });
          continue;
        }
        let nickname: string;
        let address: string;
        try {
          nickname = cleanNickname(row.nickname);
          address = cleanAddress(row.address);
        } catch (e) {
          skipped.push({
            nickname: label,
            reason: e instanceof Error ? e.message : "invalid row",
          });
          continue;
        }
        const nickHit = takenNick.get(nickname.toLowerCase());
        if (nickHit) {
          skipped.push({
            nickname,
            reason: `nickname already used by ${contactFingerprint(nickHit.address)}`,
          });
          continue;
        }
        const addrHit = takenAddr.get(address);
        if (addrHit) {
          skipped.push({
            nickname,
            reason: `address already saved as "${addrHit.nickname}"`,
          });
          continue;
        }
        if (existing.length + added.length >= MAX_CONTACTS) {
          skipped.push({ nickname, reason: "address book is full" });
          continue;
        }
        const contact: Contact = {
          // Fresh id and stamps: ids from a file are never trusted, so an
          // import cannot overwrite an existing contact by reusing its id.
          id: makeId(),
          nickname,
          address,
          createdAt: stamp,
          updatedAt: stamp,
        };
        added.push(contact);
        takenNick.set(nickname.toLowerCase(), contact);
        takenAddr.set(address, contact);
      }

      if (skipped.length > 0 && !importOptions.confirmPartial) {
        return { added: [], skipped, needsConsent: true };
      }
      if (added.length > 0) save([...existing, ...added]);
      return { added, skipped, needsConsent: false };
    },
  };
}

/** Browser store, or null where localStorage is unavailable. */
export function browserContactStore(): ContactStore | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return createContactStore(window.localStorage);
  } catch {
    return null;
  }
}
