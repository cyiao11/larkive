// The docs module's view of the archive: docs/index.jsonl, docs/failures.jsonl,
// and which outputs of each entry are present, failed or missing. Backup
// steps pick their missing units from here and verify counts the same units,
// so "verify passes" means "backup is done".
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { appendFailureLines, failedKeys } from "../../archive/failureLog.ts";
import { ArchiveCorruptError, listDir, readIfExists } from "../../archive/fs.ts";
import { docsFailuresPath, docsIndexPath } from "../../archive/layout.ts";
import type { RunContext } from "../../backup/module.ts";
import { byKey, unitError } from "../../backup/units.ts";
import { isObject, parseJson } from "../../json.ts";
import { isResourceKey, type CliError, type ErrorDetail, type RawItem, type UnitState } from "../../types.ts";
import { attachmentName, uploadedName } from "./naming.ts";

// One line of docs/index.jsonl, keys in file order (targets follows, derived).
// Wiki entries carry the node's obj_type, obj_token and title. dir is relative
// to docs/ with "/" separators: drive/<folder bases...> or wiki/<space>/<node bases...>.
export interface DocEntry {
  readonly source: "drive" | "wiki";
  readonly type: string;
  readonly token: string;
  readonly title: string;
  readonly raw: RawItem;
  readonly base: string;
  readonly dir: string;
}

// Feishu tokens go into API paths and file names, so they must be plain.
export const isToken = isResourceKey;

// What drive +export makes of each type: [format flag, file extension].
const EXPORTS: ReadonlyMap<string, ReadonlyArray<readonly [format: string, extension: string]>> = new Map([
  ["docx", [["docx", "docx"], ["markdown", "md"]]],
  ["doc", [["docx", "docx"]]],
  ["sheet", [["xlsx", "xlsx"]]],
  ["bitable", [["xlsx", "xlsx"]]],
  ["slides", [["pptx", "pptx"]]],
]);
const COMMENTED: ReadonlySet<string> = new Set(["docx", "doc", "sheet", "slides", "file"]);

export type OutputKind = "exports" | "files" | "comments" | "mindnotes" | "bases";
type Outputs = { readonly [kind in OutputKind]: ReadonlyArray<readonly [format: string, name: string]> };

const baseDirName = (base: string): string => `${base}.base`;

// The names an entry's outputs take in its directory, by output kind, each
// with its failure format. A folder (or wiki node with children) also takes
// `base` as a directory.
export function outputNames(type: string, title: string, base: string): Outputs {
  return {
    exports: (EXPORTS.get(type) ?? []).map(([format, extension]) => [format, `${base}.${extension}`]),
    files: type === "file" ? [["file", uploadedName(base, title)]] : [],
    comments: COMMENTED.has(type) ? [["comments", `${base}.comments.json`]] : [],
    mindnotes: type === "mindnote" ? [["mindnote", `${base}.mindnote.json`]] : [],
    bases: type === "bitable" ? [["tables", baseDirName(base)]] : [],
  };
}

// A folder or wiki parent puts its children under `base`, unless one of its
// own outputs already takes `base` (an uploaded file), which gets `.children`.
export function childDirName(type: string, title: string, base: string): string {
  const own = Object.values(outputNames(type, title, base)).flatMap((names) => names.map(([, name]) => name.toLowerCase()));
  return own.includes(base.toLowerCase()) ? `${base}.children` : base;
}

const entryPath = (entry: DocEntry, name: string): string => `docs/${entry.dir}/${name}`;

// A bitable's folder: <base>.base/<table_id>.records.json and attachments/.
export const basePathOf = (entry: DocEntry): string => entryPath(entry, baseDirName(entry.base));

// Archive-relative paths of the files an entry is exported or downloaded to.
const targetsOf = (entry: DocEntry): string[] => {
  const names = outputNames(entry.type, entry.title, entry.base);
  return [...names.exports, ...names.files].map(([, name]) => entryPath(entry, name));
};

export const entryId = (entry: Pick<DocEntry, "source" | "token" | "raw">): string =>
  entry.source === "wiki" && typeof entry.raw.node_token === "string" ? entry.raw.node_token : entry.token;

export const entryKey = (entry: Pick<DocEntry, "source" | "token" | "raw">): string =>
  `${entry.source}:${entryId(entry)}`;

export async function hasSavedOutput(root: string, entry: DocEntry): Promise<boolean> {
  const outputs = outputNames(entry.type, entry.title, entry.base);
  for (const [, name] of outputs.exports) {
    if (((await sizeOf(join(root, entryPath(entry, name)))) ?? 0) > 0) return true;
  }
  for (const [, name] of [...outputs.files, ...outputs.comments, ...outputs.mindnotes]) {
    if ((await sizeOf(join(root, entryPath(entry, name)))) !== undefined) return true;
  }
  if (outputs.bases.length > 0 && (await listDir(join(root, basePathOf(entry)))).some((name) => name.endsWith(RECORDS_SUFFIX))) {
    return true;
  }
  return false;
}

export const indexLine = (entry: DocEntry): string =>
  JSON.stringify({
    source: entry.source,
    type: entry.type,
    token: entry.token,
    title: entry.title,
    raw: entry.raw,
    base: entry.base,
    dir: entry.dir,
    targets: targetsOf(entry),
  }) + "\n";

// A path segment larkive may create: what safeName and the clash suffixes produce.
const isSegment = (value: unknown): value is string =>
  typeof value === "string" && value !== "" && value !== "." && value !== ".." && !/[/\\\x00]/.test(value);

function parseEntry(file: string, line: unknown): DocEntry {
  const bad = (what: string) => new ArchiveCorruptError(file, `an entry ${what}`);
  if (!isObject(line)) throw bad("is not a JSON object");
  const { source, type, token, title, raw, base, dir } = line;
  if (source !== "drive" && source !== "wiki") throw bad("has no source");
  if (typeof type !== "string" || typeof title !== "string" || !isObject(raw)) throw bad("lacks type, title or raw");
  if (!isToken(token)) throw bad("has no valid token");
  if (!isSegment(base)) throw bad(`has an unsafe base ${JSON.stringify(base)}`);
  const segments = typeof dir === "string" ? dir.split("/") : [];
  if (segments[0] !== source || !segments.every(isSegment)) throw bad(`has an unsafe dir ${JSON.stringify(dir)}`);
  return { source, type, token, title, raw, base, dir: dir as string };
}

// The entries of the last completed walk, or undefined before the first one.
export async function readIndex(root: string): Promise<DocEntry[] | undefined> {
  const file = docsIndexPath(root);
  const text = await readIfExists(file);
  if (text === undefined) return undefined;
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      let value: unknown;
      try {
        value = parseJson(line);
      } catch {
        throw new ArchiveCorruptError(file, "a line is not valid JSON");
      }
      return parseEntry(file, value);
    });
}

// One line of docs/failures.jsonl. format is the export format, "file",
// "comments", "mindnote", "tables", "records", "attachment", or "folder" for
// a directory the walk could not list.
export interface DocsFailure {
  readonly token: string;
  readonly type: string;
  readonly format: string;
  readonly path: string;
  readonly error: ErrorDetail;
  readonly at: string;
}

export type FailureKey = Omit<DocsFailure, "error" | "at">;

// One step's failed units: permanent ones are recorded together at the end
// of the step, sorted by path, and never retried; the rest are reported and
// retried next run.
export function failureSink(ctx: RunContext) {
  const failures: DocsFailure[] = [];
  return {
    settle(key: FailureKey, error: CliError | Error): void {
      if (error instanceof Error || error.kind !== "permanent") {
        ctx.error(unitError("docs", key.format, key.path, error));
        return;
      }
      const { token, type, format, path } = key;
      failures.push({ token, type, format, path, error: error.detail, at: ctx.clock.now().toISOString() });
    },
    async record(): Promise<void> {
      failures.sort(byKey((failure) => failure.path));
      await appendFailureLines(docsFailuresPath(ctx.root), failures);
      for (const { format, path, error, at } of failures) ctx.failed({ module: "docs", unit: format, id: path, error, at });
    },
  };
}

// Archive-relative paths recorded in docs/failures.jsonl. Lines whose path is
// not archive-relative (an older tool wrote absolute paths) match nothing, so
// their units are tried again.
export const readFailedPaths = (root: string): Promise<ReadonlySet<string>> =>
  failedKeys(docsFailuresPath(root), (line) => (typeof line.path === "string" ? line.path : undefined));

// One output of one entry.
export interface DocUnit {
  readonly entry: DocEntry;
  readonly format: string;
  readonly path: string;
  readonly state: UnitState;
}

// The size of a regular file, or undefined when there is none.
export async function sizeOf(file: string): Promise<number | undefined> {
  try {
    const info = await stat(file);
    return info.isFile() ? info.size : undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return undefined;
    throw error;
  }
}

// An export counts only when it is not empty; a JSON file or download when it exists.
async function fileState(root: string, path: string, failed: ReadonlySet<string>, nonEmpty: boolean): Promise<UnitState> {
  const size = await sizeOf(join(root, path));
  if (size !== undefined && (!nonEmpty || size > 0)) return "present";
  return failed.has(path) ? "failed" : "missing";
}

// Every unit of one kind of file output (all kinds but bases).
export async function fileUnits(
  root: string,
  entries: readonly DocEntry[],
  failed: ReadonlySet<string>,
  kind: Exclude<OutputKind, "bases">,
): Promise<DocUnit[]> {
  const units: DocUnit[] = [];
  for (const entry of entries) {
    for (const [format, name] of outputNames(entry.type, entry.title, entry.base)[kind]) {
      const path = entryPath(entry, name);
      units.push({ entry, format, path, state: await fileState(root, path, failed, kind === "exports") });
    }
  }
  return units;
}

// ---------------------------------------------------------------- Base apps

export interface Attachment {
  readonly fileToken: string;
  readonly path: string;
  readonly state: UnitState;
}

// A bitable's `<base>.base/` folder: whether its table list was recorded as
// failed, its tables' records (files and recorded failures) and the
// attachments those records name.
export interface BaseState {
  readonly entry: DocEntry;
  readonly path: string;
  readonly listingFailed: boolean;
  readonly records: readonly UnitState[];
  readonly attachments: readonly Attachment[];
}

const RECORDS_SUFFIX = ".records.json";
export const recordsPath = (basePath: string, tableId: string): string => `${basePath}/${tableId}${RECORDS_SUFFIX}`;

// Attachment cells: a field value that is a non-empty array of objects, the
// first of which has a file_token.
function attachmentsIn(file: string, text: string | undefined): Array<{ readonly fileToken: string; readonly name: string }> {
  let data: unknown;
  try {
    data = parseJson(text ?? "");
  } catch {
    throw new ArchiveCorruptError(file, "is not valid JSON");
  }
  if (!isObject(data) || !Array.isArray(data.records)) throw new ArchiveCorruptError(file, "has no records array");
  return data.records.flatMap((record) =>
    !isObject(record) || !isObject(record.fields)
      ? []
      : Object.values(record.fields).flatMap((value) =>
          !Array.isArray(value) || !isObject(value[0]) || !("file_token" in value[0])
            ? []
            : value.flatMap((cell) =>
                isObject(cell) && isToken(cell.file_token) ? [{ fileToken: cell.file_token, name: typeof cell.name === "string" ? cell.name : "" }] : [],
              ),
        ),
  );
}

export async function readBase(root: string, entry: DocEntry, failed: ReadonlySet<string>): Promise<BaseState> {
  const path = basePathOf(entry);
  const saved = (await listDir(join(root, path))).filter((name) => name.endsWith(RECORDS_SUFFIX)).map((name) => `${path}/${name}`);
  const failedTables = [...failed].filter(
    (failure) => failure.startsWith(`${path}/`) && failure.endsWith(RECORDS_SUFFIX) && !failure.slice(path.length + 1).includes("/") && !saved.includes(failure),
  );
  const attachments = new Map<string, string>();
  for (const records of saved) {
    for (const { fileToken, name } of attachmentsIn(records, await readIfExists(join(root, records)))) {
      attachments.set(`${path}/attachments/${fileToken}-${attachmentName(name)}`, fileToken);
    }
  }
  const units: Attachment[] = [];
  for (const [attachment, fileToken] of [...attachments].sort(byKey(([key]) => key))) {
    units.push({ fileToken, path: attachment, state: await fileState(root, attachment, failed, false) });
  }
  return {
    entry,
    path,
    listingFailed: failed.has(path),
    records: [...saved.map((): UnitState => "present"), ...failedTables.map((): UnitState => "failed")],
    attachments: units,
  };
}

export async function readBases(root: string, entries: readonly DocEntry[], failed: ReadonlySet<string>): Promise<BaseState[]> {
  const bases: BaseState[] = [];
  for (const entry of entries) if (entry.type === "bitable") bases.push(await readBase(root, entry, failed));
  return bases;
}

export const baseState = (base: BaseState): UnitState =>
  base.records.length > 0 ? "present" : base.listingFailed ? "failed" : "missing";
