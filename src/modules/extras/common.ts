// Helpers the people and extras modules share: files each chat gets once,
// listings refreshed every run, and the failures.jsonl files outside chats/.
import { access } from "node:fs/promises";
import { appendFailureLines } from "../../archive/failureLog.ts";
import { readFailures } from "../../archive/failures.ts";
import { ArchiveCorruptError, readIfExists, readJsonl, writeFileAtomic, writeIfChanged } from "../../archive/fs.ts";
import { chatDir } from "../../archive/layout.ts";
import type { Counters, ModuleId, RunContext, UnitError } from "../../backup/module.ts";
import { byKey, forEachItem, unitError } from "../../backup/units.ts";
import type { Request } from "../../feishu/endpoints.ts";
import { parseMessageLike, ShapeError } from "../../feishu/parse.ts";
import { isObject, parseJson } from "../../json.ts";
import type { CallResult, Chat, CliError, ErrorDetail, FailureUnit, MessageId, QueryParams, RawItem, UnitState } from "../../types.ts";
import { recordChatFailures } from "../chats.ts";

export async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return false;
    throw error;
  }
}

export const stateOf = (present: boolean, failed: boolean): UnitState => (present ? "present" : failed ? "failed" : "missing");

export const jsonText = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
export const jsonlText = (items: readonly unknown[]): string => items.map((item) => JSON.stringify(item) + "\n").join("");

export const withPageToken = (params: QueryParams, pageToken: string | undefined): QueryParams =>
  pageToken === undefined ? params : { ...params, page_token: pageToken };

export const mapOk = <T, U>(result: CallResult<T>, map: (value: T) => U): CallResult<U> =>
  result.ok ? { ok: true, value: map(result.value) } : result;

// GET /im/v1/messages/mget takes up to 50 ids; with_sender_name=true fills
// sender.sender_name, even for users of other tenants.
export const MGET_BATCH = 50;

export const mget = (messageIds: readonly MessageId[], params: QueryParams = {}): Request => ({
  path: "/open-apis/im/v1/messages/mget",
  params: { message_ids: messageIds, with_sender_name: "true", user_id_type: "open_id", ...params },
});

// mget items by message_id, in response order.
export function parseMgetItems(data: unknown): ReadonlyMap<string, RawItem> {
  if (!isObject(data)) throw new ShapeError("mget response data is not an object");
  const items = data.items ?? [];
  if (!Array.isArray(items)) throw new ShapeError("mget response items is not an array");
  return new Map(
    items.map((item) => {
      const message = parseMessageLike(item);
      return [message.id, message.raw];
    }),
  );
}

// Malformed API data or a corrupt archive file fails only the unit at hand.
export async function contained(ctx: RunContext, error: (cause: Error) => UnitError, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (thrown) {
    if (!(thrown instanceof ShapeError || thrown instanceof ArchiveCorruptError)) throw thrown;
    ctx.error(error(thrown));
  }
}

// --------------------------------------------------------- per-chat files

// A file each chat gets once: members.json, pins.json, announcement.json,
// cards.jsonl. A chat is done once the file exists or its failure is recorded
// in chats/<chat_id>/failures.jsonl; delete the line to retry.
export interface ChatFile {
  readonly module: ModuleId;
  readonly unit: FailureUnit;
  readonly path: (dir: string) => string;
  readonly counter: string;
  // The file's text, or undefined when the chat has nothing to save.
  fetch(ctx: RunContext, chat: Chat, dir: string): Promise<CallResult<string | undefined>>;
}

export async function chatFileState(dir: string, file: ChatFile): Promise<UnitState> {
  if (await exists(file.path(dir))) return "present";
  return (await readFailures(dir)).some((failure) => failure.unit === file.unit) ? "failed" : "missing";
}

// What verify expects of one chat: its state, or nothing for a chat no longer
// in chats.json (the account left it) whose file was never saved, since
// backup covers listed chats only.
export async function expectedChatFile(dir: string, file: ChatFile, listed: boolean): Promise<UnitState[]> {
  const state = await chatFileState(dir, file);
  return listed || state !== "missing" ? [state] : [];
}

export async function fetchChatFiles(ctx: RunContext, counters: Counters, chats: readonly Chat[], file: ChatFile): Promise<void> {
  await forEachItem(ctx, chats, (chat) =>
    contained(
      ctx,
      (cause) => unitError(file.module, file.unit, chat.id, cause, { chat_id: chat.id }),
      async () => {
        const dir = chatDir(ctx.root, chat.id);
        if ((await chatFileState(dir, file)) !== "missing") return;
        const result = await file.fetch(ctx, chat, dir);
        if (!result.ok) {
          if (result.error.kind !== "permanent") return ctx.error(unitError(file.module, file.unit, chat.id, result.error, { chat_id: chat.id }));
          return recordChatFailures(ctx, chat.id, [{ unit: file.unit, id: chat.id, error: result.error.detail, at: ctx.clock.now().toISOString() }]);
        }
        if (result.value === undefined) return;
        await writeFileAtomic(file.path(dir), result.value, ctx.tmp);
        counters[file.counter] = (counters[file.counter] ?? 0) + 1;
      },
    ),
  );
}

// ------------------------------------------- failures.jsonl outside chats/

// One line of calendar/, tasks/, im/ or people/failures.jsonl.
export interface FailureLine {
  readonly unit: string;
  readonly id: string;
  readonly error: ErrorDetail;
  readonly at: string;
  readonly [extra: string]: unknown;
}

export const failureLine = (ctx: RunContext, unit: string, id: string, error: ErrorDetail, extra: RawItem = {}): FailureLine => ({
  unit,
  id,
  ...extra,
  error,
  at: ctx.clock.now().toISOString(),
});

// Appends failures sorted by id, so concurrent work writes a deterministic file.
export async function recordFailures(ctx: RunContext, module: ModuleId, file: string, lines: FailureLine[]): Promise<void> {
  lines.sort(byKey((line) => line.id));
  await appendFailureLines(file, lines);
  for (const line of lines) ctx.failed({ module, unit: line.unit, id: line.id, error: line.error, at: line.at });
}

// A failed call is either collected for recording (permanent) or reported for the next run.
export function settle(ctx: RunContext, module: ModuleId, unit: string, id: string, error: CliError, failures: FailureLine[]): void {
  if (error.kind === "permanent") failures.push(failureLine(ctx, unit, id, error.detail));
  else ctx.error(unitError(module, unit, id, error));
}

// ------------------------------------------------ outputs refreshed each run

export function mergeByKey(
  live: readonly RawItem[],
  previous: readonly RawItem[],
  keyOf: (item: RawItem) => string | undefined,
): RawItem[] {
  const merged = [...live];
  const seen = new Set<string>();
  for (const item of live) {
    const key = keyOf(item);
    if (key !== undefined) seen.add(key);
  }
  for (const item of previous) {
    const key = keyOf(item);
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
  }
  return merged;
}

export const keyFieldOf = (field: string) => (item: RawItem): string | undefined => {
  const value = item[field];
  return typeof value === "string" && value !== "" ? value : undefined;
};

export function objectArray(value: unknown, bad: (detail: string) => Error): RawItem[] {
  if (!Array.isArray(value)) throw bad("not a JSON array");
  for (const item of value) {
    if (!isObject(item)) throw bad("an item is not a JSON object");
  }
  return value as RawItem[];
}

export async function readJsonIfExists(file: string): Promise<unknown | undefined> {
  const text = await readIfExists(file);
  if (text === undefined) return undefined;
  try {
    return parseJson(text);
  } catch {
    throw new ArchiveCorruptError(file, "not valid JSON");
  }
}

async function readExisting(file: string, format: "json" | "jsonl"): Promise<RawItem[]> {
  if (format === "jsonl") return objectArray(await readJsonl(file), (detail) => new ArchiveCorruptError(file, detail));
  const parsed = await readJsonIfExists(file);
  return parsed === undefined ? [] : objectArray(parsed, (detail) => new ArchiveCorruptError(file, detail));
}

export interface Refresh {
  readonly unit: string;
  readonly id: string;
  readonly path: string;
  readonly counter: string;
  readonly format: "json" | "jsonl";
  readonly keyField: string;
  list(): Promise<CallResult<readonly RawItem[]>>;
}

export async function refresh(
  ctx: RunContext,
  module: ModuleId,
  counters: Counters,
  failed: ReadonlySet<string>,
  failures: FailureLine[],
  output: Refresh,
): Promise<readonly RawItem[] | undefined> {
  if (failed.has(`${output.unit}:${output.id}`)) return undefined;
  let live: readonly RawItem[] | undefined;
  await contained(
    ctx,
    (cause) => unitError(module, output.unit, output.id, cause),
    async () => {
      const result = await output.list();
      if (!result.ok) {
        settle(ctx, module, output.unit, output.id, result.error, failures);
        return;
      }
      const previous = await readExisting(output.path, output.format);
      const merged = mergeByKey(result.value, previous, keyFieldOf(output.keyField));
      const text = output.format === "json" ? jsonText(merged) : jsonlText(merged);
      if (await writeIfChanged(output.path, text, ctx.tmp)) {
        counters[output.counter] = (counters[output.counter] ?? 0) + 1;
      }
      live = result.value;
    },
  );
  return live;
}
