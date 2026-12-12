// The docs module: Drive and Wiki. The index step walks both into
// docs/index.jsonl (src/modules/docs/walk.ts); every later step reads that
// index, derives from disk which of its outputs are missing (docs/archive.ts)
// and fetches only those, so a run that stopped anywhere resumes with the
// difference. Exports and downloads land in a staging directory and are
// renamed into place.
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readFailureLines } from "../archive/failureLog.ts";
import { ArchiveCorruptError, writeFileAtomic } from "../archive/fs.ts";
import { docsFailuresPath } from "../archive/layout.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext, Step } from "../backup/module.ts";
import { forEachItem, guarded, listAll, localError, unitError, withStaging } from "../backup/units.ts";
import type { Request } from "../feishu/endpoints.ts";
import { ShapeError } from "../feishu/parse.ts";
import { isObject } from "../json.ts";
import type { CallResult, RawItem, ReadOnlyShortcutArgs } from "../types.ts";
import { countUnits } from "./chats.ts";
import {
  basePathOf,
  baseState,
  failureSink,
  fileUnits,
  isToken,
  readBase,
  readBases,
  readFailedPaths,
  readIndex,
  recordsPath,
  sizeOf,
  type DocEntry,
  type DocUnit,
  type FailureKey,
} from "./docs/archive.ts";
import { runIndex, withPage } from "./docs/walk.ts";
import { savedPathOf, stagedFile } from "./minutes.ts";

const fileDownload = (token: string): Request => ({ path: `/open-apis/drive/v1/files/${token}/download`, params: {} });
const commentsPage = (token: string, type: string) => (pageToken: string | undefined): Request => ({
  path: `/open-apis/drive/v1/files/${token}/comments`,
  params: withPage({ file_type: type, page_size: "100", user_id_type: "open_id" }, pageToken),
});
const tablesPage = (app: string) => (pageToken: string | undefined): Request => ({
  path: `/open-apis/bitable/v1/apps/${app}/tables`,
  params: withPage({ page_size: "100" }, pageToken),
});
const fieldsPage = (app: string, table: string) => (pageToken: string | undefined): Request => ({
  path: `/open-apis/bitable/v1/apps/${app}/tables/${table}/fields`,
  params: withPage({ page_size: "100" }, pageToken),
});
const recordsPage = (app: string, table: string) => (pageToken: string | undefined): Request => ({
  path: `/open-apis/bitable/v1/apps/${app}/tables/${table}/records`,
  params: withPage({ page_size: "500" }, pageToken),
});
const mediaDownload = (fileToken: string): Request => ({ path: `/open-apis/drive/v1/medias/${fileToken}/download`, params: {} });
const mindnoteNodes = (token: string): Request => ({ path: `/open-apis/mindnote/v1/mindnotes/${token}/nodes`, params: { user_id_type: "open_id" } });

const done: CallResult<void> = { ok: true, value: undefined };
const retryLater = (message: string): CallResult<never> => ({ ok: false, error: { kind: "transient", detail: localError(message) } });
const keyOf = (unit: DocUnit): FailureKey => ({ token: unit.entry.token, type: unit.entry.type, format: unit.format, path: unit.path });
const bump = (counters: Counters, key: string, by = 1): void => {
  counters[key] = (counters[key] ?? 0) + by;
};

async function moveInto(ctx: RunContext, file: string, path: string): Promise<void> {
  const target = join(ctx.root, path);
  await mkdir(dirname(target), { recursive: true });
  await rename(file, target);
}

const writeJson = (ctx: RunContext, path: string, value: unknown): Promise<void> =>
  writeFileAtomic(join(ctx.root, path), JSON.stringify(value, null, 2) + "\n", ctx.tmp);

// A corrupt archive file fails the step, not the run.
const reportingCorrupt =
  (id: string, run: (ctx: RunContext, counters: Counters) => Promise<void>) =>
  async (ctx: RunContext, counters: Counters): Promise<void> => {
    try {
      await run(ctx, counters);
    } catch (error) {
      if (!(error instanceof ArchiveCorruptError)) throw error;
      ctx.error(unitError("docs", id, "docs", error));
    }
  };

// A step over the current index; without one there is nothing to do yet.
const overIndex = (id: string, run: (ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>) => Promise<void>) =>
  reportingCorrupt(id, async (ctx, counters) => {
    const entries = await readIndex(ctx.root);
    if (entries !== undefined) await run(ctx, counters, entries, await readFailedPaths(ctx.root));
  });

// Fetches every missing unit of one kind; fetch returns how the unit went.
async function fetchMissing(
  ctx: RunContext,
  units: readonly DocUnit[],
  fetch: (unit: DocUnit) => Promise<CallResult<void>>,
): Promise<void> {
  const sink = failureSink(ctx);
  await forEachItem(
    ctx,
    units.filter((unit) => unit.state === "missing"),
    (unit) =>
      guarded(
        ctx,
        (shape) => unitError("docs", unit.format, unit.path, shape),
        async () => {
          const result = await fetch(unit);
          if (!result.ok) sink.settle(keyOf(unit), result.error);
        },
      ),
  );
  await sink.record();
}

async function savedFile(data: unknown, staging: string): Promise<string | undefined> {
  if (!isObject(data)) throw new ShapeError("export result is not an object");
  if (data.ready === false || data.timed_out === true) return undefined;
  return stagedFile(staging, savedPathOf(data, "drive +export"));
}

async function runExports(ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<void> {
  await fetchMissing(ctx, await fileUnits(ctx.root, entries, failed, "exports"), (unit) =>
    withStaging(ctx, async (staging) => {
      const { token, type } = unit.entry;
      const args: ReadOnlyShortcutArgs = ["drive", "+export", "--token", token, "--doc-type", type, "--file-extension", unit.format, "--output-dir", ".", "--overwrite"];
      const result = await ctx.caller.shortcut(args, staging);
      if (!result.ok) return result;
      const file = await savedFile(result.value, staging);
      if (file === undefined) return retryLater("the export did not finish within lark-cli's polling window");
      if ((await sizeOf(file)) === 0) return retryLater("the export is empty");
      await moveInto(ctx, file, unit.path);
      bump(counters, "exports");
      return done;
    }),
  );
}

async function runFiles(ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<void> {
  await fetchMissing(ctx, await fileUnits(ctx.root, entries, failed, "files"), (unit) =>
    withStaging(ctx, async (staging) => {
      const result = await ctx.caller.download(fileDownload(unit.entry.token), { dir: staging, name: "file" });
      if (!result.ok) return result;
      await moveInto(ctx, join(staging, "file"), unit.path);
      bump(counters, "files");
      bump(counters, "files_bytes", result.value.sizeBytes);
      return done;
    }),
  );
}

async function runComments(ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<void> {
  await fetchMissing(ctx, await fileUnits(ctx.root, entries, failed, "comments"), async (unit) => {
    const result = await listAll(ctx, commentsPage(unit.entry.token, unit.entry.type));
    if (!result.ok) return result;
    await writeJson(ctx, unit.path, result.value);
    bump(counters, "comments");
    return done;
  });
}

async function runMindnotes(ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<void> {
  await fetchMissing(ctx, await fileUnits(ctx.root, entries, failed, "mindnotes"), async (unit) => {
    const result = await ctx.caller.getJson(mindnoteNodes(unit.entry.token));
    if (!result.ok) return result;
    if (!isObject(result.value)) throw new ShapeError("mind note nodes response is not an object");
    await writeJson(ctx, unit.path, result.value);
    bump(counters, "mindnotes");
    return done;
  });
}

type Table = RawItem & { readonly table_id: string };

const parseTable = (raw: unknown): Table => {
  if (!isObject(raw) || !isToken(raw.table_id)) throw new ShapeError("bitable table has no valid table_id");
  return raw as Table;
};

// Per bitable: list its tables (every run, to see new ones), save each table
// not yet on disk as { table, fields, records }, then download every
// attachment those records name.
async function runBases(ctx: RunContext, counters: Counters, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<void> {
  const sink = failureSink(ctx);
  const bitables = entries.filter((entry) => entry.type === "bitable");

  const listed = await forEachItem(
    ctx,
    bitables.filter((entry) => !failed.has(basePathOf(entry))),
    async (entry) => {
      const key: FailureKey = { token: entry.token, type: entry.type, format: "tables", path: basePathOf(entry) };
      const tables: Array<{ readonly entry: DocEntry; readonly table: Table; readonly path: string }> = [];
      await guarded(
        ctx,
        (shape) => unitError("docs", key.format, key.path, shape),
        async () => {
          const result = await listAll(ctx, tablesPage(entry.token), { parseItem: parseTable });
          if (!result.ok) return sink.settle(key, result.error);
          for (const table of result.value) {
            const path = recordsPath(key.path, table.table_id);
            if (!failed.has(path) && (await sizeOf(join(ctx.root, path))) === undefined) tables.push({ entry, table, path });
          }
        },
      );
      return tables;
    },
  );
  await forEachItem(ctx, listed.flat(), ({ entry, table, path }) => {
    const key: FailureKey = { token: entry.token, type: entry.type, format: "records", path };
    return guarded(
      ctx,
      (shape) => unitError("docs", key.format, path, shape),
      async () => {
        const fields = await listAll(ctx, fieldsPage(entry.token, table.table_id));
        if (!fields.ok) return sink.settle(key, fields.error);
        const records = await listAll(ctx, recordsPage(entry.token, table.table_id));
        if (!records.ok) return sink.settle(key, records.error);
        await writeJson(ctx, path, { table, fields: fields.value, records: records.value });
        bump(counters, "records");
      },
    );
  });

  const attachments = [];
  for (const entry of bitables) {
    try {
      const base = await readBase(ctx.root, entry, failed);
      attachments.push(...base.attachments.filter((attachment) => attachment.state === "missing").map((attachment) => ({ entry, ...attachment })));
    } catch (error) {
      if (!(error instanceof ArchiveCorruptError)) throw error;
      ctx.error(unitError("docs", "records", basePathOf(entry), error));
    }
  }
  await forEachItem(ctx, attachments, ({ entry, fileToken, path }) =>
    withStaging(ctx, async (staging) => {
      const result = await ctx.caller.download(mediaDownload(fileToken), { dir: staging, name: "attachment" });
      if (!result.ok) return sink.settle({ token: fileToken, type: entry.type, format: "attachment", path }, result.error);
      await moveInto(ctx, join(staging, "attachment"), path);
      bump(counters, "attachments");
      bump(counters, "attachments_bytes", result.value.sizeBytes);
    }),
  );
  await sink.record();
}

// ------------------------------------------------------------------- verify

export async function verifyDocs(root: string): Promise<ModuleVerdict> {
  const entries = await readIndex(root);
  if (entries === undefined) return { id: "docs", notBackedUp: true, units: [], lines: [], complete: false };
  const failed = await readFailedPaths(root);
  const states = async (kind: "exports" | "files" | "comments" | "mindnotes") => countUnits((await fileUnits(root, entries, failed, kind)).map((unit) => unit.state));
  const bases = await readBases(root, entries, failed);
  const units = [
    ["exports", await states("exports")],
    ["files", await states("files")],
    ["comments", await states("comments")],
    ["mindnotes", await states("mindnotes")],
    ["bases", countUnits(bases.map(baseState))],
    ["records", countUnits(bases.flatMap((base) => base.records))],
    ["attachments", countUnits(bases.flatMap((base) => base.attachments.map((attachment) => attachment.state)))],
  ] as const;
  const fromDrive = entries.filter((entry) => entry.source === "drive").length;
  const unlisted = (await readFailureLines(docsFailuresPath(root))).filter((line) => line.format === "folder" && typeof line.path === "string");
  return {
    id: "docs",
    units,
    lines: [
      `entries ${entries.length} (drive ${fromDrive}, wiki ${entries.length - fromDrive})`,
      ...(unlisted.length > 0 ? [`directories that could not be listed: ${unlisted.map((line) => line.path).join(", ")}`] : []),
    ],
    complete: units.every(([, counts]) => counts.missing === 0),
  };
}

const steps: readonly Step[] = [
  { id: "index", scopes: ["drive:drive.metadata:readonly", "drive:drive:readonly", "wiki:wiki:readonly"], run: reportingCorrupt("index", runIndex) },
  {
    id: "export",
    scopes: ["docs:document:export", "drive:export:readonly", "docx:document:readonly", "docs:document.content:read", "sheets:spreadsheet:readonly", "bitable:app:readonly"],
    run: overIndex("export", runExports),
  },
  { id: "files", scopes: ["drive:file:download"], run: overIndex("files", runFiles) },
  { id: "comments", scopes: ["drive:drive:readonly"], run: overIndex("comments", runComments) },
  { id: "bases", scopes: ["bitable:app:readonly", "base:table:read", "base:record:read", "base:field:read"], run: overIndex("bases", runBases) },
  { id: "mindnotes", scopes: ["mindnote:node:read"], run: overIndex("mindnotes", runMindnotes) },
];

export const docsModule: BackupModule = {
  id: "docs",
  counters: ["entries", "exports", "files", "files_bytes", "comments", "records", "attachments", "attachments_bytes", "mindnotes"],
  steps,
  verify: verifyDocs,
};
