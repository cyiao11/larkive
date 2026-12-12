// `larkive backup`: account check, then each selected module's steps in table
// order (src/modules/index.ts). A step whose scopes the user has not granted
// is skipped and reported. Writes runs/<started_at>.json whatever the outcome.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { entryPageHtml } from "../archive/entryPage.ts";
import { writeFileAtomic, writeIfChanged } from "../archive/fs.ts";
import { chatListPath, entryPagePath, runsDir, tmpDir } from "../archive/layout.ts";
import { acquireLock } from "../archive/lock.ts";
import { ensureManifest, type Versions } from "../archive/manifest.ts";
import { assertOutsideGitWorkTree } from "../archive/root.ts";
import { listChats, userInfo } from "../feishu/endpoints.ts";
import { parseAccount, parseChat } from "../feishu/parse.ts";
import { MODULES } from "../modules/index.ts";
import { SCOPES, type Scope } from "../scopes.ts";
import { systemClock, type Chat, type Clock, type ErrorDetail, type Transport } from "../types.ts";
import { LARKIVE_VERSION } from "../version.ts";
import { AuthAbort, createCaller, DEFAULT_RETRY, RunStopped, type Caller, type RetryPolicy } from "./caller.ts";
import { MODULE_IDS, type Counters, type ModuleId, type ReportedFailure, type RunContext, type UnitError } from "./module.ts";
import { createLimiter } from "./pool.ts";
import { createRunStats, type RunStats } from "./progress.ts";
import { listAll } from "./units.ts";

export interface BackupOptions {
  readonly root: string;
  readonly transport: Transport;
  readonly clock?: Clock;
  // Default: every module, in table order.
  readonly modules?: readonly ModuleId[];
  readonly chatIds?: readonly string[];
  readonly concurrency?: number;
  readonly itemConcurrency?: number;
  readonly media?: boolean;
  readonly retry?: RetryPolicy;
  // Filled in as the run goes, for a progress display.
  readonly stats?: RunStats;
}

export type BackupStatus = "completed" | "completed_with_errors" | "aborted" | "failed";

export interface SkippedStep {
  readonly module: ModuleId;
  readonly step: string;
  readonly missing_scopes: readonly Scope[];
  // Some missing scope is required, so the archive cannot be complete.
  readonly required: boolean;
}

export interface RunReport {
  readonly started_at: string;
  readonly finished_at: string;
  readonly duration_ms: number;
  readonly status: BackupStatus;
  readonly versions: Versions;
  readonly options: {
    readonly modules: readonly ModuleId[];
    readonly chats: readonly string[] | "all";
    readonly concurrency: number;
    readonly media: boolean;
  };
  readonly counts: Partial<Record<ModuleId, Counters>>;
  readonly skipped: readonly SkippedStep[];
  readonly permanent_failures: readonly ReportedFailure[];
  readonly errors: readonly UnitError[];
  readonly abort?: ErrorDetail;
  readonly fatal?: string;
}

export class RunError extends Error {}

async function fetchChats(ctx: RunContext): Promise<Chat[]> {
  const result = await listAll(ctx, listChats, { parseItem: parseChat });
  if (!result.ok) throw new RunError(`could not list chats: ${result.error.detail.message}`);
  return result.value;
}

function selectChats(chats: readonly Chat[], wanted: readonly string[] | undefined): Chat[] {
  if (wanted === undefined || wanted.length === 0) return [...chats];
  const unknown = wanted.filter((id) => !chats.some((chat) => chat.id === id));
  if (unknown.length > 0) throw new RunError(`not in the chat list of this account: ${unknown.join(", ")}`);
  return chats.filter((chat) => wanted.includes(chat.id));
}

const REQUIRED: ReadonlySet<string> = new Set(SCOPES.filter((entry) => entry.need === "required").map((entry) => entry.scope));

export async function runBackup(options: BackupOptions): Promise<{ readonly report: RunReport; readonly reportPath: string }> {
  const clock = options.clock ?? systemClock;
  const concurrency = options.concurrency ?? 4;
  const media = options.media ?? true;
  const selected = MODULES.filter((module) => (options.modules ?? MODULE_IDS).includes(module.id));
  const root = options.root;
  const tmp = tmpDir(root);
  const startedAt = clock.now();

  await assertOutsideGitWorkTree(root);
  await mkdir(root, { recursive: true });
  const lock = await acquireLock(root);
  try {
    await rm(tmp, { recursive: true, force: true });
    await mkdir(tmp, { recursive: true });

    const controller = new AbortController();
    const caller: Caller = createCaller({ transport: options.transport, clock, policy: options.retry ?? DEFAULT_RETRY, signal: controller.signal });
    const stats = options.stats ?? createRunStats();
    stats.planned = selected.map((module) => module.id);
    const errors: UnitError[] = [];
    const failures: ReportedFailure[] = [];
    const skipped: SkippedStep[] = [];
    let stopper: unknown;
    const stop = (error: unknown): void => {
      stopper ??= error;
      controller.abort();
    };
    const versions: Versions = { larkive_version: LARKIVE_VERSION, lark_cli_version: await options.transport.version() };

    try {
      const accountResult = await caller.getJson(userInfo());
      if (!accountResult.ok) throw new RunError(`could not read the logged-in account: ${accountResult.error.detail.message}`);
      const account = parseAccount(accountResult.value);
      await ensureManifest({ root, tmpDir: tmp, account, now: clock.now(), versions });
      await writeIfChanged(entryPagePath(root), entryPageHtml(), tmp);
      const granted = await options.transport.grantedScopes();

      let chats: Promise<Chat[]> | undefined;
      const ctx: RunContext = {
        root,
        tmp,
        caller,
        clock,
        account,
        signal: controller.signal,
        concurrency,
        itemLimit: createLimiter(options.itemConcurrency ?? 8),
        media,
        chats: () =>
          (chats ??= fetchChats(ctx).then(async (all) => {
            await writeIfChanged(chatListPath(root), JSON.stringify(all.map((chat) => chat.raw), null, 2) + "\n", tmp);
            return selectChats(all, options.chatIds);
          })),
        stop,
        error: (error) => {
          errors.push(error);
          stats.errors++;
        },
        failed: (failure) => {
          failures.push(failure);
          stats.failures++;
        },
      };

      for (const module of selected) {
        if (controller.signal.aborted) break;
        const counters: Counters = Object.fromEntries(module.counters.map((key) => [key, 0]));
        stats.modules.push({ id: module.id, keys: module.counters, counters });
        stats.current = module.id;
        for (const step of module.steps) {
          if (controller.signal.aborted) break;
          const missing = granted === undefined ? [] : step.scopes.filter((scope) => !granted.has(scope));
          if (missing.length > 0) {
            skipped.push({ module: module.id, step: step.id, missing_scopes: missing, required: missing.some((scope) => REQUIRED.has(scope)) });
            continue;
          }
          try {
            await step.run(ctx, counters);
          } catch (error) {
            if (!(error instanceof RunStopped)) stop(error);
          }
        }
      }
    } catch (error) {
      stop(error);
    }

    const incomplete = errors.length > 0 || skipped.some((step) => step.required);
    const status: BackupStatus =
      stopper instanceof AuthAbort ? "aborted" : stopper !== undefined ? "failed" : incomplete ? "completed_with_errors" : "completed";
    const finishedAt = clock.now();
    const report: RunReport = {
      started_at: startedAt.toISOString(),
      finished_at: finishedAt.toISOString(),
      duration_ms: finishedAt.getTime() - startedAt.getTime(),
      status,
      versions,
      options: { modules: selected.map((module) => module.id), chats: options.chatIds?.length ? options.chatIds : "all", concurrency, media },
      counts: Object.fromEntries(stats.modules.map((module) => [module.id, module.counters])),
      skipped,
      permanent_failures: failures,
      errors,
      ...(stopper instanceof AuthAbort ? { abort: stopper.detail } : {}),
      ...(status === "failed" ? { fatal: stopper instanceof Error ? (stopper.stack ?? stopper.message) : String(stopper) } : {}),
    };
    const reportPath = join(runsDir(root), `${report.started_at.replaceAll(":", "-")}.json`);
    await writeFileAtomic(reportPath, JSON.stringify(report, null, 2) + "\n", tmp);
    return { report, reportPath };
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await lock.release();
  }
}
