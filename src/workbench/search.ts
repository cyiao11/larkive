// One search over every plugin's rows. Terms of three or more characters go
// through the FTS5 trigram index (Chinese substring search); shorter terms
// fall back to LIKE. Results come newest first, a page at a time.
import type { DatabaseSync } from "node:sqlite";
import { html, join, type Html } from "./html.ts";
import type { SearchRow } from "./plugin.ts";

export interface SearchQuery {
  readonly text: string;
  readonly plugin?: string | undefined;
  // Only rows read from archive files under this path, e.g. "chats/oc_1/" for one chat.
  readonly within?: string | undefined;
  // Page through results: only rows older than this id.
  readonly before?: number | undefined;
  readonly limit: number;
}

export const queryTerms = (text: string): string[] => text.trim().split(/\s+/u).filter((term) => term !== "");

const isLong = (term: string): boolean => [...term].length >= 3;
const ftsPhrase = (term: string): string => `"${term.replaceAll('"', '""')}"`;
const likePattern = (term: string): string => `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

export function search(db: DatabaseSync, query: SearchQuery): SearchRow[] {
  const terms = queryTerms(query.text);
  if (terms.length === 0) return [];
  const long = terms.filter(isLong);
  const short = terms.filter((term) => !isLong(term));
  const where: string[] = [];
  const params: Array<string | number> = [];
  for (const term of short) {
    where.push("h.text LIKE ? ESCAPE '\\'");
    params.push(likePattern(term));
  }
  if (query.plugin !== undefined) {
    where.push("h.plugin = ?");
    params.push(query.plugin);
  }
  if (query.before !== undefined) {
    where.push("h.id < ?");
    params.push(query.before);
  }
  if (query.within !== undefined && query.within !== "") {
    // Paths from prefix up to (not including) the prefix with its last character bumped.
    where.push("h.file_id IN (SELECT id FROM files WHERE path >= ? AND path < ?)");
    params.push(query.within, query.within.slice(0, -1) + String.fromCharCode(query.within.charCodeAt(query.within.length - 1) + 1));
  }
  const sql =
    long.length > 0
      ? // CROSS JOIN keeps the FTS index as the outer loop, so rows come newest first and the page stops early.
        `SELECT h.id, h.plugin, h.ref, h.text FROM hits_fts CROSS JOIN hits h ON h.id = hits_fts.rowid
         WHERE hits_fts MATCH ?${where.map((clause) => ` AND ${clause}`).join("")}
         ORDER BY hits_fts.rowid DESC LIMIT ?`
      : // Within a prefix, a short term reads only that part's rows; walking every row newest first
        // took 400 ms for a rare term in a small chat on the real archive, this takes under 10.
        `SELECT h.id, h.plugin, h.ref, h.text FROM hits h${query.within ? " INDEXED BY hits_file" : ""}
         WHERE ${where.join(" AND ")} ORDER BY h.id DESC LIMIT ?`;
  const all = long.length > 0 ? [long.map(ftsPhrase).join(" AND "), ...params, query.limit] : [...params, query.limit];
  return db
    .prepare(sql)
    .all(...all)
    .map((row) => ({ id: Number(row.id), plugin: String(row.plugin), ref: String(row.ref), text: String(row.text) }));
}

// The stretch of text around the first matching term, with every term marked.
export function snippet(text: string, terms: readonly string[], radius = 40): Html {
  const lower = text.toLowerCase();
  const needles = terms.map((term) => term.toLowerCase()).filter((term) => term !== "");
  const first = Math.min(...needles.map((term) => lower.indexOf(term)).filter((at) => at >= 0), text.length);
  const start = first === text.length ? 0 : Math.max(0, first - radius);
  const end = Math.min(text.length, (first === text.length ? 0 : first) + radius * 2);
  const window = text.slice(start, end).replace(/\s+/g, " ");
  const marks: Array<[number, number]> = [];
  const windowLower = window.toLowerCase();
  for (const term of needles) {
    for (let at = windowLower.indexOf(term); at >= 0; at = windowLower.indexOf(term, at + term.length)) marks.push([at, at + term.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  const parts: Array<Html | string> = [];
  let cursor = 0;
  for (const [from, to] of marks) {
    if (from < cursor) continue;
    parts.push(window.slice(cursor, from), html`<mark>${window.slice(from, to)}</mark>`);
    cursor = to;
  }
  parts.push(window.slice(cursor));
  return html`${start > 0 ? "…" : ""}${join(parts)}${end < text.length ? "…" : ""}`;
}
