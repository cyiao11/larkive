// Minutes: the recording next to its transcript. The current line follows
// playback and clicking a line seeks; AI summary, todos and chapters sit
// alongside.
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { listDir } from "../../archive/fs.ts";
import { MINUTE_METADATA_FILES } from "../../archive/layout.ts";
import { createLimiter } from "../../backup/pool.ts";
import { formatLongDateTime, formatOffset, formatWhen } from "../format.ts";
import { html, join as joinHtml, type Html } from "../html.ts";
import { icon } from "../icons.ts";
import { dirVersion, fileVersion, READ_CONCURRENCY } from "../indexer.ts";
import { emptyPane, listColumn } from "../list.ts";
import { renderMarkdown, markdownToText } from "../markdown.ts";
import { notFound, type HitView, type IndexContext, type Plugin, type Reply, type RequestContext, type SearchRow } from "../plugin.ts";
import { T } from "../text.ts";
import { arr, obj, str } from "./chats/content.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS minutes(token TEXT PRIMARY KEY, title TEXT NOT NULL, time_ms INTEGER NOT NULL, duration_ms INTEGER NOT NULL, owner TEXT NOT NULL, recording TEXT NOT NULL, detail TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS minute_lines(token TEXT NOT NULL, seq INTEGER NOT NULL, start_ms INTEGER NOT NULL, speaker TEXT NOT NULL, text TEXT NOT NULL, file_id INTEGER NOT NULL, PRIMARY KEY(token, seq));
CREATE TABLE IF NOT EXISTS minute_failures(token TEXT NOT NULL, stage TEXT NOT NULL, code INTEGER, message TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS minutes_file ON minutes(file_id);
CREATE INDEX IF NOT EXISTS minute_lines_file ON minute_lines(file_id);
CREATE INDEX IF NOT EXISTS minute_failures_file ON minute_failures(file_id);
`;

const ICON = icon("mic");

const VIDEO = new Set([".mp4", ".mov", ".webm"]);

export interface TranscriptLine {
  readonly startMs: number;
  readonly speaker: string;
  readonly text: string;
}

const SPEAKER_LINE = /^(.*\S)\s+(\d{2,}):(\d{2}):(\d{2})\.(\d{3})\s*$/;

// transcript.txt: a header, a Keywords block, then "<speaker> HH:MM:SS.mmm"
// lines each followed by the text, blocks separated by blank lines.
export function parseTranscript(text: string): TranscriptLine[] {
  const rows = text.split(/\r?\n/);
  const lines: TranscriptLine[] = [];
  let current: { startMs: number; speaker: string; text: string[] } | undefined;
  const flush = (): void => {
    if (current !== undefined && current.text.length > 0) lines.push({ startMs: current.startMs, speaker: current.speaker, text: current.text.join("\n") });
    current = undefined;
  };
  rows.forEach((row, i) => {
    const match = SPEAKER_LINE.exec(row);
    if (match !== null && (i === 0 || (rows[i - 1] ?? "").trim() === "")) {
      flush();
      const [, speaker = "", h = "0", m = "0", s = "0", ms = "0"] = match;
      current = { startMs: ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms), speaker, text: [] };
    } else if (current !== undefined && row.trim() !== "") {
      current.text.push(row.trim());
    }
  });
  flush();
  return lines;
}

const readJson = async (path: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
};

const artifactsOf = (detail: unknown): { [key: string]: unknown } => obj(obj(arr(obj(detail).minutes)[0]).artifacts);

async function index(ctx: IndexContext): Promise<void> {
  const { db, root } = ctx;
  const insertMinute = db.prepare("INSERT OR REPLACE INTO minutes(token, title, time_ms, duration_ms, owner, recording, detail, file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  const insertLine = db.prepare("INSERT OR REPLACE INTO minute_lines(token, seq, start_ms, speaker, text, file_id) VALUES (?, ?, ?, ?, ?, ?)");
  const insertFailure = db.prepare("INSERT INTO minute_failures(token, stage, code, message, file_id) VALUES (?, ?, ?, ?, ?)");
  const base = join(root, "minutes");
  const names = await listDir(base);
  let done = 0;
  const visit = async (name: string): Promise<void> => {
    const abs = join(base, name);
    const info = await stat(abs).catch(() => undefined);
    if (info === undefined) return;
    if (info.isFile() && (name === "recordings_failures.jsonl" || name === "failures.jsonl")) {
      const version = fileVersion(info);
      if (!ctx.changed(`minutes/${name}`, version)) return;
      const text = await readFile(abs, "utf8");
      ctx.replace(`minutes/${name}`, version, (fileId) => {
        for (const line of text.split("\n")) {
          if (line.trim() === "") continue;
          try {
            const item = obj(JSON.parse(line));
            const error = obj(item.error);
            // Some errors were stored as a cut-off JSON envelope; pull out its message.
            const raw = str(error.message);
            const message = /"message\\?"\s*:\s*\\?"([^"\\]+)/.exec(raw)?.[1] ?? raw.split("\n")[0] ?? "";
            insertFailure.run(str(item.token), name === "failures.jsonl" ? str(item.stage) || "minute" : "recording", typeof error.code === "number" ? error.code : null, message, fileId);
          } catch {
            continue;
          }
        }
      });
      return;
    }
    if (!info.isDirectory()) return;
    // Each Minute's files are written by rename, so the directory mtime covers them.
    const rel = `minutes/${name}/`;
    if (!ctx.changed(rel, dirVersion(info))) return;
    const entries = await readdir(abs, { withFileTypes: true }).catch(() => []);
    const files = entries.map((entry) => entry.name);
    const [minuteJson, detail, transcriptText] = await Promise.all([
      readJson(join(abs, "minute.json")),
      readJson(join(abs, "detail.json")),
      files.includes("transcript.txt") ? readFile(join(abs, "transcript.txt"), "utf8") : Promise.resolve(""),
    ]);
    const minute = obj(obj(minuteJson).minute);
    const transcript = parseTranscript(transcriptText);
    const recording = entries.find((entry) => entry.isFile() && !entry.name.startsWith(".") && !MINUTE_METADATA_FILES.has(entry.name))?.name ?? "";
    const artifacts = artifactsOf(detail);
    const title = str(minute.title) || str(obj(arr(obj(detail).minutes)[0]).title) || name;
    const time = Number(minute.create_time) || 0;
    ctx.replace(rel, dirVersion(info), (fileId) => {
      insertMinute.run(name, title, time, Number(minute.duration) || 0, str(minute.owner_id), recording, detail === undefined ? "{}" : JSON.stringify(detail), fileId);
      transcript.forEach((line, seq) => {
        insertLine.run(name, seq, line.startMs, line.speaker, line.text, fileId);
        ctx.addHit(fileId, `${name}/${line.startMs}`, time + line.startMs, line.text);
      });
      const summary = [title, markdownToText(str(artifacts.summary)), ...arr(artifacts.keywords).map(str), ...arr(artifacts.todos).map((t) => str(obj(t).content))];
      ctx.addHit(fileId, name, time, summary.filter(Boolean).join("\n"));
    });
    if (++done % 100 === 0) ctx.progress(`${done}/${names.length}`);
  };
  const limit = createLimiter(READ_CONCURRENCY);
  await Promise.all(
    names.map((name) =>
      limit(() =>
        // A Minute that cannot be read stays unrecorded and is retried next run.
        visit(name).catch((error: unknown) => ctx.warn(`minutes/${name}: ${error instanceof Error ? error.message : String(error)}`)),
      ),
    ),
  );
}

const sql = (ctx: RequestContext) => ({
  list: ctx.db.prepare("SELECT token, title, time_ms, duration_ms, recording FROM minutes ORDER BY time_ms DESC"),
  one: ctx.db.prepare("SELECT token, title, time_ms, duration_ms, owner, recording, detail FROM minutes WHERE token = ?"),
  lines: ctx.db.prepare("SELECT start_ms, speaker, text FROM minute_lines WHERE token = ? ORDER BY seq"),
  line: ctx.db.prepare("SELECT speaker FROM minute_lines WHERE token = ? AND start_ms = ?"),
  speakers: ctx.db.prepare("SELECT count(DISTINCT speaker) AS n FROM minute_lines WHERE token = ?"),
  failures: ctx.db.prepare("SELECT stage, code, message FROM minute_failures WHERE token = ?"),
});

function list(ctx: RequestContext, active: string | undefined): Html {
  const rows = sql(ctx).list.all();
  const items = rows.map((row) => {
    const token = str(row.token);
    const meta = [Number(row.duration_ms) > 0 ? formatOffset(Number(row.duration_ms)) : "", str(row.recording) === "" ? T.noRecording : ""].filter(Boolean);
    return html`<a class="minute-item${token === active ? " active" : ""}" href="/minutes/${token}" data-name="${str(row.title).toLowerCase()}"${token === active ? html` aria-current="page"` : ""}><b class="item-title">${str(row.title)}</b><time>${formatWhen(Number(row.time_ms))}</time><span class="meta">${joinHtml(meta.map((m) => html`<span>${m}</span>`))}</span></a>`;
  });
  return listColumn(T.minutes, T.minutesTotal(rows.length), T.minutesFilter, joinHtml(items));
}

// Ruler steps: at most six labels across the recording.
const STEPS = [5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200].map((seconds) => seconds * 1000);
const tick = (ms: number): string => formatOffset(ms).replace(/^0(?=\d:)/, "");
const percent = (part: number, whole: number): string => `${((part / whole) * 100).toFixed(3)}%`;

interface Chapter {
  readonly startMs: number;
  readonly stopMs: number;
  readonly title: string;
  readonly summary: string;
}

// The deck static/app.js drives in place of the native controls: transport
// and time readout on the left; the chapter band, scrubber and ruler on the
// right. Hidden until the script shows it, so the native player stays usable
// without it.
function deck(durationMs: number, chapters: readonly Chapter[]): Html {
  const known = durationMs > 0;
  const step = STEPS.find((candidate) => durationMs / candidate <= 6) ?? 14_400_000;
  const ticks: number[] = [];
  for (let at = 0; known && at < durationMs * 0.94; at += step) ticks.push(at);
  const band: Html[] = [];
  let cursor = 0;
  for (const chapter of chapters) {
    if (!known || chapter.startMs >= durationMs) break;
    if (chapter.startMs > cursor) band.push(html`<span style="flex:${chapter.startMs - cursor}"></span>`);
    const stop = Math.min(durationMs, Math.max(chapter.stopMs, chapter.startMs + 1));
    band.push(html`<button type="button" data-start="${chapter.startMs}" style="flex:${stop - chapter.startMs}" title="${chapter.title}">${chapter.title}</button>`);
    cursor = stop;
  }
  return html`<div class="deck" hidden>
<div class="transport"><div class="controls"><button type="button" class="play" aria-label="${T.play}">${icon("play")}${icon("pause")}</button><button type="button" class="skip" data-skip="-15" aria-label="${T.back15}" title="${T.back15}">${icon("back")}<small>15</small></button><button type="button" class="skip" data-skip="15" aria-label="${T.forward15}" title="${T.forward15}">${icon("forward")}<small>15</small></button><button type="button" class="rate" aria-label="${T.rate}" title="${T.rate}">1.0×</button><button type="button" class="skip mute" aria-label="${T.mute}" title="${T.mute}">${icon("volume")}${icon("muted")}</button></div><div class="readout"><span class="now">${formatOffset(0)}</span><span class="total">/ ${known ? formatOffset(durationMs) : "--:--"}</span></div></div>
<div class="scope">${band.length === 0 ? "" : html`<div class="chapter-band">${joinHtml(band)}</div>`}<input class="scrub" type="range" min="0" max="${known ? durationMs : 0}" step="1000" value="0" aria-label="${T.progress}"><div class="ruler"${known ? html` style="--minor:${percent(step / 5, durationMs)}"` : ""}>${joinHtml(ticks.map((at) => html`<span style="left:${percent(at, durationMs)}">${tick(at)}</span>`))}</div><div class="head" aria-hidden="true"></div></div>
</div>`;
}

function page(ctx: RequestContext, token: string): Reply {
  const q = sql(ctx);
  const row = q.one.get(token);
  if (row === undefined) return notFound;
  const title = str(row.title);
  const recording = str(row.recording);
  const durationMs = Number(row.duration_ms) || 0;
  const artifacts = artifactsOf(JSON.parse(str(row.detail)) as unknown);
  const lines = q.lines.all(token);
  const failures = q.failures.all(token);
  const reason = failures.map((f) => T.reason(f.code === null ? null : Number(f.code), str(f.message))).join(T.semicolon);
  const src = `/minutes/${token}/recording`;
  const chapters: Chapter[] = arr(artifacts.chapters)
    .map(obj)
    .map((c) => ({ startMs: Number(c.start_ms) || 0, stopMs: Number(c.stop_ms) || 0, title: str(c.title), summary: str(c.summary_content) }))
    .sort((a, b) => a.startMs - b.startMs)
    .map((c, i, all) => ({ ...c, stopMs: c.stopMs > c.startMs ? c.stopMs : (all[i + 1]?.startMs ?? durationMs) }));
  const media =
    recording === ""
      ? html`<span class="missing">${T.notBackedUp(T.recording)}${reason === "" ? "" : html`<small>${reason}</small>`}</span>`
      : VIDEO.has(extname(recording).toLowerCase())
        ? html`<video controls preload="metadata" src="${src}"></video>${deck(durationMs, chapters)}`
        : html`<audio controls preload="metadata" src="${src}"></audio>${deck(durationMs, chapters)}`;

  // Lines in order, a separator where each chapter begins, the speaker's
  // name only where the speaker changes.
  const body: Html[] = [];
  let chapter = 0;
  let speaker: string | undefined;
  for (const line of lines) {
    const start = Number(line.start_ms);
    while (chapter < chapters.length && (chapters[chapter]?.startMs ?? 0) <= start) {
      const c = chapters[chapter];
      if (c !== undefined) body.push(html`<div class="chapter-start"><time>${formatOffset(c.startMs)}</time><b>${c.title}</b></div>`);
      chapter++;
      speaker = undefined;
    }
    const same = str(line.speaker) === speaker;
    speaker = str(line.speaker);
    body.push(html`<div class="line${same ? " cont" : ""}" data-start="${String(line.start_ms)}"><time>${formatOffset(start)}</time><span class="speaker">${speaker}</span><p>${str(line.text)}</p></div>`);
  }
  const transcript =
    lines.length === 0
      ? html`<p class="empty">${T.noTranscript}</p>`
      : html`<div class="transcript-tools"><div class="meta"><span>${T.transcript}</span><span>${T.segments(lines.length)}</span></div>${recording === "" ? "" : html`<span class="key-hint"><kbd>Space</kbd>${T.playPause}</span>`}</div>${joinHtml(body)}`;

  const summary = str(artifacts.summary);
  const todos = arr(artifacts.todos).map(obj);
  const keywords = arr(artifacts.keywords).map(str).filter(Boolean);
  const section = (heading: string, note: string, content: Html): Html => html`<section class="note"><h3>${heading}${note === "" ? "" : html`<span>${note}</span>`}</h3>${content}</section>`;
  const side = [
    summary === "" ? "" : section(T.aiSummary, T.generated, html`<div class="md summary">${renderMarkdown(summary)}</div>`),
    todos.length === 0
      ? ""
      : section(
          T.todos,
          `${todos.filter((t) => t.is_done === true).length} / ${todos.length}`,
          html`<ul class="todos">${joinHtml(todos.map((t) => html`<li${t.is_done === true ? html` class="done"` : ""}><span class="check" aria-label="${t.is_done === true ? T.done : T.notDone}"></span><p>${str(t.content)}</p></li>`))}</ul>`,
        ),
    chapters.length === 0
      ? ""
      : section(
          T.chapters,
          String(chapters.length),
          html`<ol class="chapters">${joinHtml(
            chapters.map(
              (c) =>
                html`<li><a class="chapter" href="?t=${c.startMs}" data-start="${c.startMs}" data-stop="${c.stopMs}"><time>${formatOffset(c.startMs)}</time><b>${c.title}</b>${c.summary === "" ? "" : html`<p>${c.summary}</p>`}<span class="progress"><i></i></span></a></li>`,
            ),
          )}</ol>`,
        ),
    keywords.length === 0 ? "" : section(T.keywords, "", html`<div class="keywords">${joinHtml(keywords.map((k) => html`<span class="keyword">${k}</span>`))}</div>`),
  ];
  const owner = ctx.people.name(str(row.owner)) ?? "";
  const speakers = Number(q.speakers.get(token)?.n ?? 0);
  const meta = [
    formatLongDateTime(Number(row.time_ms)),
    durationMs > 0 ? formatOffset(durationMs) : "",
    speakers > 0 ? T.speakers(speakers) : "",
    owner === "" ? "" : T.organizer(owner),
  ].filter(Boolean);
  return {
    kind: "page",
    title,
    nav: "minutes",
    body: html`<div class="split">${list(ctx, token)}<section class="pane minute-pane"><header class="minute-head"><div class="minute-title"><h1>${title}</h1><div class="meta">${joinHtml(meta.map((m) => html`<span>${m}</span>`))}</div></div>${recording === "" ? "" : html`<a class="btn" href="${src}" target="_blank">${icon("open")}${T.openRecording}</a>`}</header><div class="player${recording === "" ? " none" : ""}"${durationMs > 0 ? html` data-duration="${durationMs}"` : ""}>${media}</div><div class="minute"><div class="transcript">${transcript}</div>${side.some((part) => part !== "") ? html`<aside class="minute-side">${joinHtml(side)}</aside>` : ""}</div></section></div>`,
  };
}

function hit(row: SearchRow, ctx: RequestContext): HitView | undefined {
  const [token = "", start] = row.ref.split("/");
  const minute = sql(ctx).one.get(token);
  if (minute === undefined) return undefined;
  const time = Number(minute.time_ms);
  if (start === undefined) return { href: `/minutes/${token}`, title: str(minute.title), meta: T.aiSummary, timeMs: time };
  const speaker = str(sql(ctx).line.get(token, Number(start))?.speaker);
  return { href: `/minutes/${token}?t=${start}`, title: str(minute.title), meta: T.saidAt(speaker, formatOffset(Number(start))), timeMs: time + Number(start) };
}

function coverage(ctx: RequestContext): Html {
  const counts = obj(
    ctx.db
      .prepare(
        "SELECT count(*) AS total, sum(recording != '') AS recorded, (SELECT count(DISTINCT token) FROM minute_lines) AS transcribed FROM minutes",
      )
      .get(),
  );
  const failures = ctx.db
    .prepare("SELECT f.stage, f.code, f.message, count(*) AS n, group_concat(coalesce(m.title, f.token), ?) AS titles FROM minute_failures f LEFT JOIN minutes m ON m.token = f.token GROUP BY f.stage, f.code, f.message ORDER BY n DESC")
    .all(T.listSep);
  return html`<h2>${T.minutes}</h2>
<div class="stats"><div class="stat"><b>${Number(counts.total ?? 0)}</b><span>${T.minutes}</span></div><div class="stat"><b>${Number(counts.recorded ?? 0)}</b><span>${T.withRecording}</span></div><div class="stat"><b>${Number(counts.transcribed ?? 0)}</b><span>${T.withTranscript}</span></div></div>
${
  failures.length === 0
    ? ""
    : html`<table class="table"><thead><tr><th>${T.stage}</th><th>${T.reasonLabel}</th><th class="num">${T.count}</th></tr></thead><tbody>${joinHtml(
        failures.map(
          (f) =>
            html`<tr><td>${str(f.stage) === "recording" ? T.recording : T.minuteMeta}</td><td>${T.reason(f.code === null ? null : Number(f.code), str(f.message))}<details><summary>${T.showItems}</summary><small>${str(f.titles)}</small></details></td><td class="num">${Number(f.n)}</td></tr>`,
        ),
      )}</tbody></table>`
}`;
}

export const minutesPlugin: Plugin = {
  id: "minutes",
  get title() {
    return T.minutes;
  },
  nav: ICON,
  schema: SCHEMA,
  tables: ["minutes", "minute_lines", "minute_failures"],
  index,
  hit,
  coverage,
  routes: [
    {
      path: "/minutes",
      handle: (ctx) => ({ kind: "page", title: T.minutes, nav: "minutes", body: html`<div class="split home">${list(ctx, undefined)}${emptyPane("mic", T.minutesPick)}</div>` }),
    },
    { path: "/minutes/:token", handle: (ctx, params) => page(ctx, params.token ?? "") },
    {
      path: "/minutes/:token/recording",
      handle: (ctx, params) => {
        const row = sql(ctx).one.get(params.token ?? "");
        return row === undefined || str(row.recording) === "" ? notFound : { kind: "file", path: `minutes/${str(row.token)}/${str(row.recording)}` };
      },
    },
  ],
};

