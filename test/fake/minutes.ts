// Fake routes for the minutes and recordings modules: `minutes +search` (one
// month at most per query, newest first, at most 50 results with
// has_more=false at the cap), GET /minutes/v1/minutes/<token>, `minutes
// +detail`, `minutes +download` and `note +detail`. Note documents are served
// by the shared `drive +export` route from demoMinutesExports().
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CallResult } from "../../src/types.ts";
import type { FakeExport, FakeRoutes } from "../fakeFeishu.ts";
import { envelopeFailure, notFound, ok, paginate, permissionDenied } from "./http.ts";

export interface FakeMinute {
  readonly token: string;
  readonly title: string;
  readonly createTimeMs: number;
  // Transcription never finished: the GET and +download fail with 2091003.
  readonly notReady?: boolean;
  readonly transcript?: string;
  readonly noteId?: string;
  // What +download saves; "denied" fails with 2091005 permission_denied.
  readonly recording?: Uint8Array | "denied";
  // +download saves the recording next to its output dir instead of in it.
  readonly recordingOutsideOutputDir?: boolean;
  // +download takes this long, so later downloads finish first.
  readonly downloadDelayMs?: number;
  // The search item names its token minute_token instead of token.
  readonly searchKey?: "minute_token";
}

export interface FakeNote {
  readonly note_display_type: string;
  readonly note_doc_token?: string;
  readonly verbatim_doc_token?: string;
}

export interface FakeMinutes {
  readonly minutes: readonly FakeMinute[];
  // By note_id.
  readonly notes: ReadonlyMap<string, FakeNote>;
}

const SEARCH_CAP = 50;
const MAX_SEARCH_RANGE_MS = 31 * 86_400_000;

const invalid = (message: string): CallResult<never> => envelopeFailure(2, { type: "validation", subtype: "invalid_argument", message });
const notReady = (): CallResult<never> => envelopeFailure(1, { type: "api", subtype: "unknown", code: 2091003, message: "minute is not ready" });

function searchItem(minute: FakeMinute): Record<string, unknown> {
  return {
    [minute.searchKey ?? "token"]: minute.token,
    display_info: minute.title,
    meta_data: { create_time: String(minute.createTimeMs), owner_id: "ou_demo_owner" },
  };
}

function search(fake: FakeMinutes, flags: Readonly<Record<string, string>>): CallResult<unknown> {
  const start = Date.parse(flags.start ?? "");
  const end = Date.parse(flags.end ?? "");
  const size = Number(flags["page-size"] ?? 15);
  if (!(end >= start) || end - start > MAX_SEARCH_RANGE_MS) return invalid("the search range must be at most one month");
  if (!(size >= 1 && size <= 30)) return invalid("page size must be 1-30");
  const found = fake.minutes
    .filter((minute) => minute.createTimeMs >= start && minute.createTimeMs <= end)
    .sort((a, b) => b.createTimeMs - a.createTimeMs)
    .slice(0, SEARCH_CAP)
    .map(searchItem);
  const pageToken = flags["page-token"];
  return ok(paginate(found, { page_size: String(size), ...(pageToken === undefined ? {} : { page_token: pageToken }) }));
}

async function detail(fake: FakeMinutes, flags: Readonly<Record<string, string>>, cwd: string): Promise<CallResult<unknown>> {
  if (flags["output-dir"] !== "." || ["summary", "todo", "chapter", "keyword", "transcript"].some((flag) => flags[flag] !== "true")) {
    return invalid("the fake serves only the full artifact set into --output-dir .");
  }
  const minute = fake.minutes.find((candidate) => candidate.token === flags["minute-tokens"]);
  if (minute === undefined) return notFound("minute not found", 2091002);
  if (minute.notReady === true) return notReady();
  let transcriptFile: string | undefined;
  if (minute.transcript !== undefined) {
    transcriptFile = join(`artifact-${minute.title}-${minute.token}`, "transcript.txt");
    await mkdir(dirname(join(cwd, transcriptFile)), { recursive: true });
    await writeFile(join(cwd, transcriptFile), minute.transcript);
  }
  return ok({
    minutes: [
      {
        minute_token: minute.token,
        title: minute.title,
        ...(minute.noteId === undefined ? {} : { note_id: minute.noteId }),
        artifacts: {
          summary: `Demo summary of ${minute.title}`,
          todos: [{ content: "demo todo" }],
          chapters: [{ title: "demo chapter", start_time: 0 }],
          keywords: ["demo"],
          ...(transcriptFile === undefined ? {} : { transcript_file: transcriptFile }),
        },
      },
    ],
  });
}

async function download(fake: FakeMinutes, flags: Readonly<Record<string, string>>, cwd: string): Promise<CallResult<unknown>> {
  if (flags["output-dir"] !== ".") return invalid("the fake saves only into --output-dir .");
  const minute = fake.minutes.find((candidate) => candidate.token === flags["minute-tokens"]);
  if (minute === undefined) return notFound("minute not found", 2091002);
  if (minute.notReady === true) return notReady();
  if (minute.recording === "denied") return permissionDenied("no permission to export this minute's media", 2091005);
  if (minute.recording === undefined) return notFound("minute has no media", 2091002);
  if (minute.downloadDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, minute.downloadDelayMs));
  const date = new Date(minute.createTimeMs).toISOString().slice(0, 10).replaceAll("-", "");
  const name = `${minute.title}-${date}.m4a`;
  const savedPath = minute.recordingOutsideOutputDir === true ? join(cwd, "..", name) : join(cwd, name);
  await writeFile(savedPath, minute.recording);
  return ok({ minute_token: minute.token, artifact_type: "recording", saved_path: savedPath, size_bytes: minute.recording.length });
}

export const minutesRoutes: FakeRoutes = {
  getJson(account, path) {
    const match = /^\/open-apis\/minutes\/v1\/minutes\/([^/]+)$/.exec(path);
    if (match === null) return undefined;
    const minute = account.minutes?.minutes.find((candidate) => candidate.token === match[1]);
    if (minute === undefined) return notFound("minute not found", 2091002);
    if (minute.notReady === true) return notReady();
    return ok({
      minute: {
        token: minute.token,
        title: minute.title,
        create_time: String(minute.createTimeMs),
        duration: "1800000",
        owner_id: "ou_demo_owner",
        url: `https://demo.feishu.cn/minutes/${minute.token}`,
        ...(minute.noteId === undefined ? {} : { note_id: minute.noteId }),
      },
    });
  },
  async shortcut(account, command, flags, cwd) {
    const fake = account.minutes ?? { minutes: [], notes: new Map() };
    switch (command) {
      case "minutes +search":
        return search(fake, flags);
      case "minutes +detail":
        return detail(fake, flags, cwd);
      case "minutes +download":
        return download(fake, flags, cwd);
      case "note +detail": {
        const noteId = flags["note-id"] ?? "";
        const note = fake.notes.get(noteId);
        return note === undefined ? notFound("note not found", 2091002) : ok({ note_id: noteId, ...note, shared_doc_tokens: [] });
      }
      default:
        return undefined;
    }
  },
};

// The demo Minutes: a note with both documents, a minute exactly on a month
// boundary (two windows find it), one that never became ready, and one whose
// recording the user may not export. The demo clock sits in March 2018, so a
// search covers three month windows.
export const MINUTE_WITH_NOTE = "obcn_demo_m01";
export const MINUTE_ON_BOUNDARY = "obcn_demo_m02";
export const MINUTE_NOT_READY = "obcn_demo_m03";
export const MINUTE_DENIED = "obcn_demo_m04";
export const NOTE_ID = "7000000000000demo01";
export const NOTE_DOC = "doxcn_demo_note01";
export const VERBATIM_DOC = "doxcn_demo_verbatim01";

const m4a = (label: string): Uint8Array => Buffer.from(`\0\0\0\x1cftypM4A demo recording ${label}`, "latin1");

export function demoMinutes(): FakeMinutes {
  return {
    minutes: [
      {
        token: MINUTE_WITH_NOTE,
        title: "Demo weekly sync",
        createTimeMs: Date.parse("2018-03-05T09:00:00.000Z"),
        transcript: "2018-03-05 09:00:00 UTC|30m\nKeywords: demo\n\nDemo Speaker 00:00:01.000\ndemo transcript line\n",
        noteId: NOTE_ID,
        recording: m4a("weekly"),
      },
      {
        token: MINUTE_ON_BOUNDARY,
        title: "Demo boundary call",
        createTimeMs: Date.parse("2018-02-01T00:00:00.000Z"),
        transcript: "2018-02-01 00:00:00 UTC|5m\n\nDemo Speaker 00:00:02.000\ndemo boundary line\n",
        recording: m4a("boundary"),
        searchKey: "minute_token",
      },
      { token: MINUTE_NOT_READY, title: "Demo unfinished", createTimeMs: Date.parse("2018-01-15T10:00:00.000Z"), notReady: true },
      { token: MINUTE_DENIED, title: "Demo shared with me", createTimeMs: Date.parse("2018-01-10T10:00:00.000Z"), recording: "denied" },
    ],
    notes: new Map([[NOTE_ID, { note_display_type: "normal", note_doc_token: NOTE_DOC, verbatim_doc_token: VERBATIM_DOC }]]),
  };
}

// What `drive +export` serves for this module's demo data, merged into demoAccount().exports.
export function demoMinutesExports(): Array<[string, FakeExport]> {
  return [
    [NOTE_DOC, { type: "docx", name: "Demo weekly sync notes", files: { docx: "PK demo note docx", markdown: "# Demo weekly sync notes\n" } }],
    [VERBATIM_DOC, { type: "docx", name: "Demo weekly sync transcript", files: { docx: "PK demo verbatim docx", markdown: "# Demo transcript\n" } }],
  ];
}

// count Minutes one minute apart from start: more than 50 in a month forces
// the search to split its window. Each has a recording and nothing else.
export function busyMinutes(count: number, startIso: string, stepMs = 60_000): FakeMinute[] {
  const start = Date.parse(startIso);
  return Array.from({ length: count }, (_, i) => ({
    token: `obcn_demo_busy_${String(i).padStart(3, "0")}`,
    title: `Demo busy ${i}`,
    createTimeMs: start + i * stepMs,
    recording: m4a(`busy ${i}`),
  }));
}
