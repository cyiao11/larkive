// Helpers every module shares: bounded fan-out, explicit pagination, the
// permanent-versus-retry decision, and per-call scratch directories.
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Request } from "../feishu/endpoints.ts";
import { parsePage, ShapeError } from "../feishu/parse.ts";
import { isObject } from "../json.ts";
import type { CallResult, CliError, ErrorDetail, RawItem } from "../types.ts";
import { RunStopped } from "./caller.ts";
import type { ModuleId, RunContext, UnitError } from "./module.ts";

export function unitError(
  module: ModuleId,
  unit: string,
  id: string,
  error: CliError | Error,
  extra: { readonly chat_id?: UnitError["chat_id"] } = {},
): UnitError {
  if (error instanceof Error) return { module, unit, id, kind: "shape", message: error.message, ...extra };
  return {
    module,
    unit,
    id,
    kind: error.kind,
    message: error.detail.message,
    ...(error.detail.hint === undefined ? {} : { hint: error.detail.hint }),
    ...extra,
  };
}

// Malformed API data fails just the unit it belongs to.
export async function guarded(ctx: RunContext, error: (shape: ShapeError) => UnitError, step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (thrown) {
    if (!(thrown instanceof ShapeError)) throw thrown;
    ctx.error(error(thrown));
  }
}

// Runs task for every item through the run-wide item limiter. The first
// unexpected error stops the run (queued tasks then fail fast with RunStopped)
// and is rethrown.
export async function forEachItem<T, R>(ctx: RunContext, items: readonly T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const settled = await Promise.allSettled(
    items.map((item) =>
      ctx.itemLimit(async () => {
        try {
          return await task(item);
        } catch (error) {
          if (!(error instanceof RunStopped)) ctx.stop(error);
          throw error;
        }
      }),
    ),
  );
  const rejected = settled.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason] : []));
  const stopper = rejected.find((reason) => !(reason instanceof RunStopped)) ?? rejected[0];
  if (stopper !== undefined) throw stopper;
  return settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
}

const parseRaw = (raw: unknown): RawItem => {
  if (!isObject(raw)) throw new ShapeError("list item is not an object");
  return raw;
};

// Every item of a paginated list, one call per page until has_more=false.
// itemsKey names the array ("items" for most endpoints, "files" for Drive).
export async function listAll<T = RawItem>(
  ctx: RunContext,
  request: (pageToken: string | undefined) => Request,
  options: { readonly itemsKey?: string; readonly parseItem?: (raw: unknown) => T } = {},
): Promise<CallResult<T[]>> {
  const parseItem = options.parseItem ?? (parseRaw as (raw: unknown) => T);
  const items: T[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  for (;;) {
    const result = await ctx.caller.getJson(request(pageToken));
    if (!result.ok) return result;
    const page = parsePage(result.value, parseItem, options.itemsKey);
    items.push(...page.items);
    if (!page.hasMore) return { ok: true, value: items };
    if (seen.has(page.pageToken)) throw new ShapeError("list response repeated a page_token");
    seen.add(page.pageToken);
    pageToken = page.pageToken;
  }
}

// A fresh directory under the run's scratch space, removed afterwards. Calls
// that save files (downloads, shortcuts) write there and the caller renames
// the result into place, so the archive never holds a partial file.
export async function withStaging<T>(ctx: RunContext, work: (dir: string) => Promise<T>): Promise<T> {
  const dir = join(ctx.tmp, randomUUID());
  await mkdir(dir, { recursive: true });
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// An ErrorDetail for a problem larkive detects itself (not a lark-cli error).
export const localError = (message: string): ErrorDetail => ({
  exitCode: null,
  type: "larkive",
  subtype: undefined,
  code: undefined,
  message,
  hint: undefined,
});

export const byKey = <T>(key: (item: T) => string) => (a: T, b: T): number => {
  const ka = key(a);
  const kb = key(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
};
