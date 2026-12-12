// Dates, durations, sizes and avatars, formatted the way the UI shows them.
// Which pieces show is decided here; the language's table (text.ts) gives
// each piece its words and order.
import { html, type Html } from "./html.ts";
import { T } from "./text.ts";

export const dayKey = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};

const thisYear = (d: Date, now: number): boolean => d.getFullYear() === new Date(now).getFullYear();

// "4月10日 周五" or "Fri, Apr 10", with the year when it is not this year's.
export function formatDay(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  return T.day(d, !thisYear(d, now));
}

// "2026年4月20日 周一 10:00" or "Mon, Apr 20, 2026, 10:00 AM".
export function formatLongDateTime(ms: number): string {
  const d = new Date(ms);
  return T.at(T.day(d, true), T.clock(d));
}

// Local midnight of the day ms falls in, and of the day after.
export function dayBounds(ms: number): { start: number; end: number } {
  const d = new Date(ms);
  return { start: new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
}

export const formatClock = (ms: number): string => T.clock(new Date(ms));

export const formatDate = (ms: number): string => T.date(new Date(ms));

export const formatDateTime = (ms: number): string => T.at(formatDate(ms), formatClock(ms));

// Short form for lists: time today, date otherwise.
export function formatWhen(ms: number, now = Date.now()): string {
  if (ms <= 0) return "";
  if (dayKey(ms) === dayKey(now)) return formatClock(ms);
  const d = new Date(ms);
  return thisYear(d, now) ? T.monthDay(d) : formatDate(ms);
}

// "今天 09:12", "11月23日 09:12", or "2025/11/23 09:12"; "Today, 9:12 AM", "Nov 23, 9:12 AM", or "Nov 23, 2025, 9:12 AM".
export function formatStamp(ms: number, now = Date.now()): string {
  return T.at(dayKey(ms) === dayKey(now) ? T.today : formatWhen(ms, now), formatClock(ms));
}

const pad = (n: number): string => String(n).padStart(2, "0");

// 00:04 or 1:02:03.
export function formatOffset(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

// "45秒", "3分5秒", "1小时2分"; "45 sec", "3 min 5 sec", "1 hr 2 min".
export function formatDuration(ms: number): string {
  const { hour, minute, second, sep } = T.units;
  const total = Math.round(ms / 1000);
  if (total < 60) return `${total}${second}`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts = h > 0 ? [`${h}${hour}`, `${m}${minute}`] : [`${m}${minute}`, ...(s > 0 ? [`${s}${second}`] : [])];
  return parts.join(sep);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

// A person's given name (the last two characters of a short Chinese name),
// the first two characters of a longer Chinese name, or Latin initials.
export function initials(name: string): string {
  const trimmed = name.trim();
  const chars = [...trimmed];
  if (chars.length === 0) return "?";
  if (/\p{Script=Han}/u.test(chars[0] ?? "")) return (chars.length <= 4 && !/\s/.test(trimmed) ? chars.slice(-2) : chars.slice(0, 2)).join("");
  const latin = trimmed.split(/\s+/).filter((word) => /^[A-Za-z]/.test(word));
  return (latin.length > 0 ? latin : [trimmed])
    .slice(0, 2)
    .map((word) => [...word][0]?.toUpperCase() ?? "")
    .join("");
}

// person: a circle; group: a rounded square; bot: an accent square; me: the archive owner, outlined.
export type AvatarKind = "person" | "group" | "bot" | "me";

// small: one character, for the 20px faces on a thread link.
export const avatar = (name: string, kind: AvatarKind = "person", small = false): Html =>
  html`<span class="av${kind === "person" ? "" : ` ${kind}`}" aria-hidden="true">${small ? ([...name.trim()][0]?.toUpperCase() ?? "?") : initials(name)}</span>`;
