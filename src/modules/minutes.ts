// The minutes module. Steps, each re-deriving what is missing from disk, so a
// run that stopped anywhere resumes by doing only the difference:
//   search   every month window since 2018 into minutes/index.json
//   details  per Minute: minute.json, transcript.txt, then detail.json
//   notes    per Minute with a note_id: note exports, then note/detail.json
// The recordings module downloads each Minute's media from the same index.
import type { Stats } from "node:fs";
import { mkdir, readdir, realpath, rename, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { appendFailureLines, failedKeys } from "../archive/failureLog.ts";
import { ArchiveCorruptError, readIfExists, writeFileAtomic, writeIfChanged } from "../archive/fs.ts";
import {
  minuteDetailPath,
  minuteDir,
  minuteJsonPath,
  minutesDir,
  minutesFailuresPath,
  minutesIndexPath,
  noteDetailPath,
  noteDir,
  transcriptPath,
} from "../archive/layout.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext, UnitError } from "../backup/module.ts";
import { byKey, forEachItem, guarded, localError, unitError, withStaging } from "../backup/units.ts";
import type { Request } from "../feishu/endpoints.ts";
import { parsePage, ShapeError } from "../feishu/parse.ts";
import { isObject, parseJson } from "../json.ts";
import type { CliError, ErrorDetail, RawItem, ReadOnlyShortcutArgs, UnitState } from "../types.ts";
import { countUnits } from "./chats.ts";

// A Minute token, certified to be a safe path segment (it names minutes/<token>/).
export type MinuteToken = string & { readonly __brand: "MinuteToken" };
// Doc tokens share the rule: their last characters can end up in a file name.
const TOKEN = /^[A-Za-z0-9_-]{1,256}$/;
const isMinuteToken = (value: unknown): value is MinuteToken => typeof value === "string" && TOKEN.test(value);

// ----------------------------------------------------------------- requests

const getMinute = (token: MinuteToken): Request => ({ path: `/open-apis/minutes/v1/minutes/${token}`, params: {} });

// A search window in Unix seconds, both ends inclusive.
interface Window {
  readonly start: number;
  readonly end: number;
}

const isoSeconds = (seconds: number): string => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");
const windowId = (window: Window): string => `${isoSeconds(window.start)}/${isoSeconds(window.end)}`;

const searchArgs = (window: Window, pageToken: string | undefined): ReadOnlyShortcutArgs => [
  "minutes",
  "+search",
  "--start",
  isoSeconds(window.start),
  "--end",
  isoSeconds(window.end),
  "--page-size",
  "30",
  ...(pageToken === undefined ? [] : ["--page-token", pageToken]),
];

const detailArgs = (token: MinuteToken): ReadOnlyShortcutArgs =>
  ["minutes", "+detail", "--minute-tokens", token, "--summary", "--todo", "--chapter", "--keyword", "--transcript", "--output-dir", ".", "--overwrite"];

const noteArgs = (noteId: string): ReadOnlyShortcutArgs => ["note", "+detail", "--note-id", noteId];

const EXPORT_FORMATS = ["docx", "markdown"] as const;
const exportArgs = (docToken: string, format: (typeof EXPORT_FORMATS)[number]): ReadOnlyShortcutArgs =>
  ["drive", "+export", "--token", docToken, "--doc-type", "docx", "--file-extension", format, "--output-dir", ".", "--overwrite"];

// ------------------------------------------------- files lark-cli saved

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

// stat that follows symlinks; undefined when nothing (or a broken link) is there.
export const statIfExists = (path: string): Promise<Stats | undefined> =>
  stat(path).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });

const exists = async (path: string): Promise<boolean> => (await statIfExists(path)) !== undefined;

// The file a shortcut reported saving, as an absolute path inside the staging
// dir it ran in. Anything else (a path outside it, a missing file) fails the unit.
export async function stagedFile(dir: string, reported: string): Promise<string> {
  const base = await realpath(dir);
  const path = await realpath(resolve(dir, reported)).catch((error: unknown) => {
    if (isMissing(error)) throw new ShapeError(`lark-cli reported saving ${JSON.stringify(reported)}, but no such file exists`);
    throw error;
  });
  const inside = relative(base, path);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new ShapeError(`lark-cli saved ${JSON.stringify(reported)} outside its output directory`);
  }
  if (!(await stat(path)).isFile()) throw new ShapeError(`lark-cli reported saving ${JSON.stringify(reported)}, which is not a file`);
  return path;
}

export function savedPathOf(data: unknown, command: string): string {
  if (!isObject(data) || typeof data.saved_path !== "string" || data.saved_path === "") {
    throw new ShapeError(`${command} reported no saved_path`);
  }
  return data.saved_path;
}

// --------------------------------------------------------- archive state

interface SearchItem {
  readonly token: MinuteToken;
  readonly raw: RawItem;
}

function parseSearchItem(raw: unknown): SearchItem {
  if (!isObject(raw)) throw new ShapeError("minutes search item is not an object");
  const token = raw.token ?? raw.minute_token;
  if (!isMinuteToken(token)) throw new ShapeError(`minutes search item token ${JSON.stringify(token)} is missing or not a valid token`);
  return { token, raw };
}

async function readIndexItems(root: string): Promise<SearchItem[] | undefined> {
  const file = minutesIndexPath(root);
  const text = await readIfExists(file);
  if (text === undefined) return undefined;
  let items: unknown;
  try {
    items = parseJson(text);
  } catch {
    throw new ArchiveCorruptError(file, "not valid JSON");
  }
  if (!Array.isArray(items)) throw new ArchiveCorruptError(file, "not a JSON array");
  return items.map((item) => {
    try {
      return parseSearchItem(item);
    } catch (error) {
      if (error instanceof ShapeError) throw new ArchiveCorruptError(file, error.message);
      throw error;
    }
  });
}

export async function readIndexTokens(root: string): Promise<MinuteToken[] | undefined> {
  const items = await readIndexItems(root);
  return items?.map((item) => item.token);
}

type Stage = "minute" | "detail" | "note";

// One line of minutes/failures.jsonl. Lines an older tool wrote carry
// { type, message } errors and Unix-second `at`; readers key on token and stage only.
interface MinuteFailure {
  readonly token: MinuteToken;
  readonly stage: Stage;
  readonly error: ErrorDetail;
  readonly at: string;
}

const failureKey = (stage: string, token: string): string => `${stage}:${token}`;

export interface MinuteState {
  readonly token: MinuteToken;
  // Present once detail.json exists; failed once a minute or detail failure is recorded.
  readonly detail: UnitState;
  // Set when detail.json names a note_id.
  readonly note?: { readonly id: string; readonly state: UnitState };
}

function noteIdOf(file: string, text: string): string | undefined {
  let detail: unknown;
  try {
    detail = parseJson(text);
  } catch {
    throw new ArchiveCorruptError(file, "not valid JSON");
  }
  const minute = isObject(detail) && Array.isArray(detail.minutes) ? detail.minutes[0] : undefined;
  const noteId = isObject(minute) ? minute.note_id : undefined;
  return typeof noteId === "string" && noteId !== "" ? noteId : undefined;
}

// Every indexed Minute's state, from the archive alone, or undefined before the
// first search. Backup reads it to pick what to fetch next and verify reads it
// to report completeness.
export async function readMinutesState(root: string): Promise<MinuteState[] | undefined> {
  const tokens = await readIndexTokens(root);
  if (tokens === undefined) return undefined;
  const failed = await failedKeys(minutesFailuresPath(root), (line) =>
    typeof line.token === "string" && typeof line.stage === "string" ? failureKey(line.stage, line.token) : undefined,
  );
  const states: MinuteState[] = [];
  for (const token of tokens) {
    const dir = minuteDir(root, token);
    const detailText = await readIfExists(minuteDetailPath(dir));
    if (detailText === undefined) {
      const detailFailed = failed.has(failureKey("minute", token)) || failed.has(failureKey("detail", token));
      states.push({ token, detail: detailFailed ? "failed" : "missing" });
      continue;
    }
    const noteId = noteIdOf(minuteDetailPath(dir), detailText);
    if (noteId === undefined) {
      states.push({ token, detail: "present" });
      continue;
    }
    const noteState: UnitState = (await exists(noteDetailPath(dir))) ? "present" : failed.has(failureKey("note", token)) ? "failed" : "missing";
    states.push({ token, detail: "present", note: { id: noteId, state: noteState } });
  }
  return states;
}

// --------------------------------------------------------------- failures

// A failed unit is either recorded (permanent) or reported for the next run.
function settle(ctx: RunContext, stage: Stage, token: MinuteToken, error: CliError, failures: MinuteFailure[]): void {
  if (error.kind === "permanent") failures.push({ token, stage, error: error.detail, at: ctx.clock.now().toISOString() });
  else ctx.error(unitError("minutes", stage, token, error));
}

// Appended once per step, sorted, so concurrent work writes a deterministic file.
async function recordFailures(ctx: RunContext, failures: MinuteFailure[]): Promise<void> {
  failures.sort(byKey((failure) => failure.token));
  await appendFailureLines(minutesFailuresPath(ctx.root), failures);
  for (const failure of failures) {
    ctx.failed({ module: "minutes", unit: failure.stage, id: failure.token, error: failure.error, at: failure.at });
  }
}

// ----------------------------------------------------------------- search

// The API returns at most this many results per query, with has_more=false.
const SEARCH_CAP = 50;
const FIRST_YEAR = 2018;

// One window per UTC month from 2018-01 through the month holding now, newest
// first. A window's end is the next one's start; the overlap is deduped by token.
function monthWindows(now: Date): Window[] {
  const windows: Window[] = [];
  for (let month = 0; ; month++) {
    const start = Date.UTC(FIRST_YEAR, month, 1);
    if (start > now.getTime()) break;
    windows.push({ start: start / 1000, end: Date.UTC(FIRST_YEAR, month + 1, 1) / 1000 });
  }
  return windows.reverse();
}

// Every page of one window, or undefined once an error was reported.
async function searchPages(ctx: RunContext, window: Window): Promise<SearchItem[] | undefined> {
  const items: SearchItem[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  for (;;) {
    const result = await ctx.caller.shortcut(searchArgs(window, pageToken), ctx.tmp);
    if (!result.ok) {
      ctx.error(unitError("minutes", "search", windowId(window), result.error));
      return undefined;
    }
    const page = parsePage(result.value, parseSearchItem);
    items.push(...page.items);
    if (!page.hasMore) return items;
    if (seen.has(page.pageToken)) throw new ShapeError("minutes search repeated a page_token");
    seen.add(page.pageToken);
    pageToken = page.pageToken;
  }
}

// A window at the cap may hide results, so it is searched again as two halves,
// newer half first. A window under 2 seconds cannot split further.
async function searchWindow(ctx: RunContext, counters: Counters, window: Window): Promise<SearchItem[] | undefined> {
  let items: SearchItem[] | undefined;
  try {
    items = await searchPages(ctx, window);
  } catch (error) {
    if (!(error instanceof ShapeError)) throw error;
    ctx.error(unitError("minutes", "search", windowId(window), error));
  }
  counters.windows = (counters.windows ?? 0) + 1;
  if (items === undefined || items.length < SEARCH_CAP) return items;
  if (window.end - window.start < 2) {
    const capped: UnitError = {
      module: "minutes",
      unit: "search",
      id: windowId(window),
      kind: "capped",
      message: `the search still returns ${items.length} Minutes for this window; only those are indexed`,
    };
    ctx.error(capped);
    return items;
  }
  const middle = Math.floor((window.start + window.end) / 2);
  const newer = await searchWindow(ctx, counters, { start: middle, end: window.end });
  const older = await searchWindow(ctx, counters, { start: window.start, end: middle });
  return newer === undefined || older === undefined ? undefined : [...newer, ...older];
}

// Writes index.json only when every window succeeded; otherwise the previous
// index stays and the errors wait for the next run.
async function runSearch(ctx: RunContext, counters: Counters): Promise<void> {
  const results = await forEachItem(ctx, monthWindows(ctx.clock.now()), (window) => searchWindow(ctx, counters, window));
  const unique = new Map<MinuteToken, RawItem>();
  for (const items of results) {
    if (items === undefined) return;
    for (const item of items) if (!unique.has(item.token)) unique.set(item.token, item.raw);
  }
  const previous = (await readIndexItems(ctx.root)) ?? [];
  for (const item of previous) {
    if (!unique.has(item.token) && (await exists(minuteDir(ctx.root, item.token)))) unique.set(item.token, item.raw);
  }
  await writeIfChanged(minutesIndexPath(ctx.root), JSON.stringify([...unique.values()], null, 2) + "\n", ctx.tmp);
}

// ---------------------------------------------------------------- details

function transcriptFileOf(data: unknown, token: MinuteToken): string | undefined {
  const minute = isObject(data) && Array.isArray(data.minutes) ? data.minutes[0] : undefined;
  if (!isObject(minute) || minute.minute_token !== token) throw new ShapeError(`minutes +detail returned no entry for ${token}`);
  const file = isObject(minute.artifacts) ? minute.artifacts.transcript_file : undefined;
  return typeof file === "string" && file !== "" ? file : undefined;
}

// minute.json (once), then +detail; detail.json is written last, so its
// presence marks the Minute done.
async function fetchDetail(ctx: RunContext, counters: Counters, token: MinuteToken, failures: MinuteFailure[]): Promise<void> {
  const dir = minuteDir(ctx.root, token);
  if (!(await exists(minuteJsonPath(dir)))) {
    const result = await ctx.caller.getJson(getMinute(token));
    if (!result.ok) return settle(ctx, "minute", token, result.error, failures);
    if (!isObject(result.value)) throw new ShapeError(`GET minute ${token} returned no object`);
    await writeFileAtomic(minuteJsonPath(dir), JSON.stringify(result.value, null, 2) + "\n", ctx.tmp);
  }
  await withStaging(ctx, async (staging) => {
    const result = await ctx.caller.shortcut(detailArgs(token), staging);
    if (!result.ok) return settle(ctx, "detail", token, result.error, failures);
    const transcript = transcriptFileOf(result.value, token);
    await mkdir(dir, { recursive: true });
    if (transcript !== undefined) await rename(await stagedFile(staging, transcript), transcriptPath(dir));
    await writeFileAtomic(minuteDetailPath(dir), JSON.stringify(result.value, null, 2) + "\n", ctx.tmp);
    counters.details = (counters.details ?? 0) + 1;
  });
}

async function runDetails(ctx: RunContext, counters: Counters): Promise<void> {
  const minutes = (await readMinutesState(ctx.root)) ?? [];
  const missing = minutes.filter((minute) => minute.detail === "missing");
  counters.total = minutes.length;
  counters.done = minutes.length - missing.length;
  const failures: MinuteFailure[] = [];
  await forEachItem(ctx, missing, async ({ token }) => {
    try {
      await guarded(ctx, (error) => unitError("minutes", "detail", token, error), () => fetchDetail(ctx, counters, token, failures));
    } finally {
      counters.done = (counters.done ?? 0) + 1;
    }
  });
  await recordFailures(ctx, failures);
}

// ------------------------------------------------------------------ notes

// The note's documents worth exporting: its AI note and its verbatim transcript.
function noteDocTokens(data: unknown): string[] {
  if (!isObject(data)) throw new ShapeError("note +detail returned no object");
  const tokens = [data.note_doc_token, data.verbatim_doc_token].filter((token) => typeof token === "string" && token !== "") as string[];
  for (const token of tokens) {
    if (!TOKEN.test(token)) throw new ShapeError(`note +detail doc token ${JSON.stringify(token)} is not a valid token`);
  }
  return [...new Set(tokens)];
}

// For a name an earlier export of the same note took: " [<last 6 chars of the doc token>]" before the extension.
const suffixed = (name: string, doc: string): string => {
  const extension = extname(name);
  return `${name.slice(0, name.length - extension.length)} [${doc.slice(-6)}]${extension}`;
};

// note +detail, then each doc as docx and markdown, each export in its own
// staging dir; once all are in, they move into note/ and detail.json goes last.
async function fetchNote(ctx: RunContext, counters: Counters, token: MinuteToken, noteId: string, failures: MinuteFailure[]): Promise<void> {
  await withStaging(ctx, async (staging) => {
    const detail = await ctx.caller.shortcut(noteArgs(noteId), staging);
    if (!detail.ok) return settle(ctx, "note", token, detail.error, failures);
    const exports: Array<{ readonly path: string; readonly name: string }> = [];
    const taken = new Set<string>();
    for (const doc of noteDocTokens(detail.value)) {
      for (const format of EXPORT_FORMATS) {
        const out = join(staging, String(exports.length));
        await mkdir(out);
        const result = await ctx.caller.shortcut(exportArgs(doc, format), out);
        if (!result.ok) return settle(ctx, "note", token, result.error, failures);
        if (isObject(result.value) && result.value.timed_out === true) {
          const timedOut: CliError = { kind: "transient", detail: localError(`drive +export of ${doc} as ${format} was not ready in time`) };
          return ctx.error(unitError("minutes", "note", token, timedOut));
        }
        const path = await stagedFile(out, savedPathOf(result.value, "drive +export"));
        const name = taken.has(basename(path)) ? suffixed(basename(path), doc) : basename(path);
        taken.add(name);
        exports.push({ path, name });
      }
    }
    const dir = minuteDir(ctx.root, token);
    await mkdir(noteDir(dir), { recursive: true });
    for (const file of exports) await rename(file.path, join(noteDir(dir), file.name));
    await writeFileAtomic(noteDetailPath(dir), JSON.stringify(detail.value, null, 2) + "\n", ctx.tmp);
    counters.notes = (counters.notes ?? 0) + 1;
  });
}

async function runNotes(ctx: RunContext, counters: Counters): Promise<void> {
  const missing = ((await readMinutesState(ctx.root)) ?? []).flatMap((minute) =>
    minute.note?.state === "missing" ? [{ token: minute.token, noteId: minute.note.id }] : [],
  );
  const failures: MinuteFailure[] = [];
  await forEachItem(ctx, missing, ({ token, noteId }) =>
    guarded(ctx, (error) => unitError("minutes", "note", token, error), () => fetchNote(ctx, counters, token, noteId, failures)),
  );
  await recordFailures(ctx, failures);
}

// ------------------------------------------------------------------ verify

async function hasMinuteDirs(root: string): Promise<boolean> {
  try {
    return (await readdir(minutesDir(root), { withFileTypes: true })).some((entry) => entry.isDirectory());
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function verifyMinutes(root: string): Promise<ModuleVerdict> {
  const minutes = await readMinutesState(root);
  const notBackedUp = minutes === undefined && !(await hasMinuteDirs(root));
  const details = countUnits((minutes ?? []).map((minute) => minute.detail));
  const notes = countUnits((minutes ?? []).flatMap((minute) => (minute.note === undefined ? [] : [minute.note.state])));
  return {
    id: "minutes",
    ...(notBackedUp ? { notBackedUp } : {}),
    units: [
      ["minutes", details],
      ["notes", notes],
    ],
    lines: [],
    complete: !notBackedUp && details.missing === 0 && notes.missing === 0,
  };
}

export const minutesModule: BackupModule = {
  id: "minutes",
  counters: ["done", "total", "windows", "details", "notes"],
  steps: [
    { id: "search", scopes: ["minutes:minutes.search:read"], run: runSearch },
    { id: "details", scopes: ["minutes:minutes.basic:read", "minutes:minutes.artifacts:read"], run: runDetails },
    { id: "notes", scopes: ["vc:note:read", "docs:document:export", "docx:document:readonly"], run: runNotes },
  ],
  verify: verifyMinutes,
};
