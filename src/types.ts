// The data shapes larkive passes around. External data (lark-cli output, Feishu
// API payloads, archive files) is parsed into these at the boundary:
// src/transport/ for lark-cli, src/feishu/parse.ts for API data, src/archive/
// for files on disk. Code past those boundaries trusts these types.

// ---------------------------------------------------------------- identifiers

// Ids become file and directory names, so a brand also certifies the id is a
// safe path segment. Real Feishu ids and keys are ASCII letters, digits, `_`
// and `-`.
export type ChatId = string & { readonly __brand: "ChatId" };
export type MessageId = string & { readonly __brand: "MessageId" };
export type ThreadId = string & { readonly __brand: "ThreadId" };
export type ResourceKey = string & { readonly __brand: "ResourceKey" };

const SAFE_SEGMENT = /^[A-Za-z0-9_-]{1,256}$/;
const isSafeSegment = (value: unknown): value is string => typeof value === "string" && SAFE_SEGMENT.test(value);

export const isChatId = (value: unknown): value is ChatId => isSafeSegment(value);
export const isMessageId = (value: unknown): value is MessageId => isSafeSegment(value);
export const isThreadId = (value: unknown): value is ThreadId => isSafeSegment(value);
export const isResourceKey = (value: unknown): value is ResourceKey => isSafeSegment(value);

// ------------------------------------------------------------------ API items

// A raw API item, stored byte-for-byte as lark-cli returned it (see parseJson).
export type RawItem = { readonly [key: string]: unknown };

export interface Chat {
  readonly id: ChatId;
  readonly name: string | undefined;
  readonly raw: RawItem;
}

// The fields resource extraction reads. Merged-forward sub-items are this shape.
export interface MessageLike {
  readonly id: MessageId;
  readonly msgType: string;
  // body.content: a JSON string whose shape depends on msgType.
  readonly content: string | undefined;
  // Set on merged-forward sub-items: the merge_forward they sit inside.
  readonly upperMessageId: MessageId | undefined;
}

// A chat or thread message.
export interface Message extends MessageLike {
  readonly createTimeMs: number;
  readonly threadId: ThreadId | undefined;
  readonly raw: RawItem;
}

// What deriving a chat's state needs from a message: everything but the raw item.
export type MessageSummary = Omit<Message, "raw">;

export type Page<T> = { readonly items: readonly T[] } & (
  | { readonly hasMore: true; readonly pageToken: string }
  | { readonly hasMore: false }
);

export interface Account {
  readonly open_id: string;
  readonly union_id: string | undefined;
  readonly tenant_key: string | undefined;
}

// --------------------------------------------------------------- resources

export type ResourceType = "image" | "file";

// One downloadable resource. ownerMessageId is the id the download endpoint
// accepts: the message itself, or the top-level merge_forward for anything
// inside a merged forward (the API rejects sub-item ids with 234003).
export interface ResourceRef {
  readonly ownerMessageId: MessageId;
  readonly key: ResourceKey;
  readonly type: ResourceType;
}

// ---------------------------------------------------------------- transport

// An array value is sent as a repeated query parameter (mget's message_ids).
export type QueryParams = Readonly<Record<string, string | readonly string[]>>;

// What lark-cli reports after saving a binary response with --output.
export interface Download {
  readonly contentType: string | undefined;
  readonly sizeBytes: number;
}

// The fields of lark-cli's error envelope larkive keeps. type, subtype and
// code are lark-cli's own taxonomy (errs.Problem); exitCode is its exit status.
export interface ErrorDetail {
  readonly exitCode: number | null;
  readonly type: string;
  readonly subtype: string | undefined;
  readonly code: number | undefined;
  readonly message: string;
  readonly hint: string | undefined;
}

// Every failed lark-cli call is exactly one of these, decided once at the
// boundary (src/transport/classify.ts). The retry policy switches on kind.
export type CliError =
  | { readonly kind: "rate_limited"; readonly retryAfterMs: number | undefined; readonly detail: ErrorDetail }
  | { readonly kind: "transient"; readonly detail: ErrorDetail }
  | { readonly kind: "auth"; readonly detail: ErrorDetail }
  | { readonly kind: "permanent"; readonly detail: ErrorDetail };

export type CallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: CliError };

export type OpenApiGetPath = `/open-apis/${string}`;

export const READ_ONLY_SHORTCUTS = [
  "minutes +search",
  "minutes +detail",
  "minutes +download",
  "note +detail",
  "drive +export",
  "im +flag-list",
] as const;

type ShortcutTuple<S extends string> = S extends `${infer Service} ${infer Cmd}` ? readonly [Service, Cmd, ...string[]] : never;

export type ReadOnlyShortcutArgs = ShortcutTuple<(typeof READ_ONLY_SHORTCUTS)[number]>;

export interface Transport {
  // GET an OpenAPI path; on success, value is the envelope's `data`.
  getJson(path: OpenApiGetPath, params: QueryParams): Promise<CallResult<unknown>>;
  // GET a binary resource and save it as `<dest.dir>/<dest.name>`.
  download(path: OpenApiGetPath, params: QueryParams, dest: { readonly dir: string; readonly name: string }): Promise<CallResult<Download>>;
  // Run a read-only lark-cli shortcut such as ["minutes", "+detail", ...] in
  // cwd; shortcuts that save files write them there. On success, value is the
  // envelope's `data`.
  shortcut(args: ReadOnlyShortcutArgs, cwd: string): Promise<CallResult<unknown>>;
  // The scopes the logged-in user granted, from lark-cli's local state (no
  // network); undefined when lark-cli cannot say.
  grantedScopes(): Promise<ReadonlySet<string> | undefined>;
  // lark-cli's version, such as "1.0.100".
  version(): Promise<string | undefined>;
}

// ------------------------------------------------------------- archive state

// sync is set once the message listing reached has_more=false. synced_at moves
// only when cursor_ms moves, so a run that finds nothing new changes no file.
export interface SyncInfo {
  readonly synced_at: string;
  readonly cursor_ms: number;
}

// messages, thread, merged and media belong to the chats module; members to
// people; pins, announcement and cards to extras.
export type FailureUnit = "messages" | "thread" | "merged" | "media" | "members" | "pins" | "announcement" | "cards";

// One line of chats/<chat_id>/failures.jsonl. id is the chat id for
// "messages" and the per-chat units, the thread id, the merge_forward message
// id, or the resource key.
export interface FailureRecord {
  readonly unit: FailureUnit;
  readonly id: string;
  readonly owner_message_ids?: readonly string[];
  readonly error: ErrorDetail;
  readonly at: string;
}

// Whether one expected unit is on disk. "failed" means a permanent failure is
// recorded for it, so neither backup nor verify expects it any more.
export type UnitState = "present" | "failed" | "missing";

export interface MediaNeed {
  readonly key: ResourceKey;
  readonly type: ResourceType;
  // Every message that references the key, in archive order. Download tries
  // them in turn: a recalled original can still be fetched through a forward.
  readonly owners: readonly MessageId[];
  readonly state: UnitState;
}

// Everything known about one chat, derived from the archive alone. Backup uses
// it to decide what to fetch next and verify uses it to report completeness.
export interface ChatState {
  readonly chatId: ChatId;
  readonly name: string | undefined;
  readonly sync: SyncInfo | undefined;
  readonly messagesFailed: boolean;
  readonly messageCount: number;
  readonly firstMessageMs: number | undefined;
  readonly lastMessageMs: number | undefined;
  readonly threads: ReadonlyMap<ThreadId, UnitState>;
  readonly merged: ReadonlyMap<MessageId, UnitState>;
  readonly media: ReadonlyMap<ResourceKey, MediaNeed>;
}

// ------------------------------------------------------------------ runtime

// Injected so tests control time, backoff sleeps and jitter.
export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
  random(): number;
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
};
