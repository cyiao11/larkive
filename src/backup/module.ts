// What a backup module is. Each data type (chats, minutes, docs, ...) is one
// module made of steps; src/modules/index.ts lists them in run order. A step
// runs only when the user granted every scope it names.
import type { Scope } from "../scopes.ts";
import type { Account, Chat, ChatId, Clock, ErrorDetail } from "../types.ts";
import type { Caller } from "./caller.ts";
import type { Limiter } from "./pool.ts";

export const MODULE_IDS = ["chats", "people", "minutes", "recordings", "docs", "extras"] as const;
export type ModuleId = (typeof MODULE_IDS)[number];
export const isModuleId = (value: string): value is ModuleId => (MODULE_IDS as readonly string[]).includes(value);

// A module's live counts, keyed by the names in BackupModule.counters.
export type Counters = Record<string, number>;

// A unit that failed this run but was not recorded; the next run retries it.
export interface UnitError {
  readonly module: ModuleId;
  readonly unit: string;
  readonly id: string;
  readonly kind: string;
  readonly message: string;
  readonly hint?: string;
  readonly chat_id?: ChatId;
}

// A permanent failure a module recorded in one of its failures files.
export interface ReportedFailure {
  readonly module: ModuleId;
  readonly unit: string;
  readonly id: string;
  readonly error: ErrorDetail;
  readonly at: string;
  readonly chat_id?: ChatId;
}

export interface RunContext {
  readonly root: string;
  // Scratch space on the archive's filesystem; emptied at the start and end of every run.
  readonly tmp: string;
  readonly caller: Caller;
  readonly clock: Clock;
  readonly account: Account;
  readonly signal: AbortSignal;
  // How many chats (or other top-level units) run at once.
  readonly concurrency: number;
  // Run-wide bound on per-item calls, shared by every module.
  readonly itemLimit: Limiter;
  readonly media: boolean;
  // The chats this run covers (all, or those --chat named). The first call
  // lists the account's chats and writes chats.json.
  chats(): Promise<readonly Chat[]>;
  // Stops the run: no new transport call starts once this is called.
  stop(error: unknown): void;
  error(error: UnitError): void;
  failed(failure: ReportedFailure): void;
}

export interface Step {
  readonly id: string;
  readonly scopes: readonly Scope[];
  run(ctx: RunContext, counters: Counters): Promise<void>;
}

export interface UnitCounts {
  readonly expected: number;
  readonly present: number;
  readonly failed: number;
  readonly missing: number;
}

// What `larkive verify` reports for one module, derived from the archive alone.
export interface ModuleVerdict {
  readonly id: ModuleId;
  // Set when the archive holds nothing of this module yet.
  readonly notBackedUp?: boolean;
  readonly units: ReadonlyArray<readonly [label: string, counts: UnitCounts]>;
  // Optional detail above the summary, such as one line per chat.
  readonly lines: readonly string[];
  readonly complete: boolean;
}

export interface BackupModule {
  readonly id: ModuleId;
  // Counter names in display order. "done" and "total" display as done/total.
  readonly counters: readonly string[];
  readonly steps: readonly Step[];
  verify(root: string): Promise<ModuleVerdict>;
}
