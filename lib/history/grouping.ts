import type { HistoryEntry } from "../stellar/payments";

export interface HistoryGroup {
  key: string;
  label: string;
  entries: HistoryEntry[];
}

function dateKey(value: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function shiftCalendarDay(key: string, amount: number): string {
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + amount));
  return date.toISOString().slice(0, 10);
}

export function formatHistoryGroupLabel(
  key: string,
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): string {
  const today = dateKey(now, timeZone);
  if (key === today) return "Today";
  if (key === shiftCalendarDay(today, -1)) return "Yesterday";
  const [year, month, day] = key.split("-").map(Number);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
    year: year === Number(dateKey(now, timeZone).slice(0, 4)) ? undefined : "numeric",
  }).format(new Date(Date.UTC(year, month - 1, day, 12)));
}

/** Group without sorting: Horizon's newest-first order and page append order remain intact. */
export function groupHistoryEntries(
  entries: HistoryEntry[],
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): HistoryGroup[] {
  const groups = new Map<string, HistoryGroup>();
  for (const entry of entries) {
    const parsed = new Date(entry.createdAt);
    if (Number.isNaN(parsed.getTime())) continue;
    const key = dateKey(parsed, timeZone);
    let group = groups.get(key);
    if (!group) {
      group = { key, label: formatHistoryGroupLabel(key, now, timeZone), entries: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
  }
  return Array.from(groups.values());
}

/** Relative labels are clamped at zero so device clock skew never says "in the future". */
export function formatRelativeHistoryTime(
  createdAt: string,
  now = new Date()
): string {
  const timestamp = new Date(createdAt).getTime();
  if (!Number.isFinite(timestamp)) return "Time unavailable";
  const seconds = Math.floor(Math.max(0, now.getTime() - timestamp) / 1000);
  if (seconds < 60) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const weeks = Math.floor(days / 7);
  if (weeks < 5) return `${weeks}w ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export function formatAbsoluteHistoryTime(
  createdAt: string,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
): string {
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "Time unavailable";
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
  }).format(date);
}
