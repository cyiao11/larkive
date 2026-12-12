// A chat's ChatState, derived from its folder alone. Backup reads it to pick
// the next units to fetch; verify reads it to report completeness. Keeping one
// derivation for both is what makes "verify passes" mean "backup is done".
import { parseMessage, parseMergedItems, ShapeError } from "../feishu/parse.ts";
import { buildMergeChildren, carriesResources, extractResourceRefs, type MergeChildren } from "../feishu/resources.ts";
import { isObject, parseJson } from "../json.ts";
import {
  isMessageId,
  isThreadId,
  type ChatId,
  type ChatState,
  type FailureRecord,
  type FailureUnit,
  type MediaNeed,
  type Message,
  type MessageId,
  type MessageSummary,
  type MessageLike,
  type RawItem,
  type ResourceKey,
  type SyncInfo,
  type ThreadId,
  type UnitState,
} from "../types.ts";
import { ArchiveCorruptError, listDir, readIfExists, readJsonl } from "./fs.ts";
import { readFailures } from "./failures.ts";
import { chatDir, chatJsonPath, mediaDir, mediaKeyOf, mergedDir, mergedPath, threadPath, threadsDir } from "./layout.ts";
import { forEachStoredMessage } from "./messageStore.ts";

export interface ChatJson {
  readonly chat: RawItem | undefined;
  readonly sync: SyncInfo | undefined;
}

export async function readChatJson(dir: string): Promise<ChatJson> {
  const text = await readIfExists(chatJsonPath(dir));
  if (text === undefined) return { chat: undefined, sync: undefined };
  const value = parseJson(text);
  if (!isObject(value)) throw new ArchiveCorruptError(chatJsonPath(dir), "not a JSON object");
  const sync = isObject(value.sync) ? value.sync : undefined;
  return {
    chat: isObject(value.chat) ? value.chat : undefined,
    sync:
      sync !== undefined && typeof sync.synced_at === "string" && typeof sync.cursor_ms === "number"
        ? { synced_at: sync.synced_at, cursor_ms: sync.cursor_ms }
        : undefined,
  };
}

export interface ChatFiles {
  readonly chatId: ChatId;
  readonly chatJson: ChatJson;
  readonly messages: readonly MessageSummary[];
  readonly threads: ReadonlyMap<ThreadId, readonly MessageSummary[]>;
  readonly merged: ReadonlyMap<MessageId, readonly MessageLike[]>;
  readonly mediaKeys: ReadonlySet<string>;
  readonly failures: readonly FailureRecord[];
}

function stateOf(present: boolean, failed: boolean): UnitState {
  if (present) return "present";
  return failed ? "failed" : "missing";
}

export function deriveChatState(files: ChatFiles): ChatState {
  const failed = (unit: FailureUnit): ReadonlySet<string> =>
    new Set(files.failures.filter((failure) => failure.unit === unit).map((failure) => failure.id));
  const failedThreads = failed("thread");
  const failedMerged = failed("merged");
  const failedMedia = failed("media");

  const ids = new Set<string>();
  let firstMessageMs: number | undefined;
  let lastMessageMs: number | undefined;
  const threads = new Map<ThreadId, UnitState>();
  for (const message of files.messages) {
    ids.add(message.id);
    firstMessageMs = Math.min(firstMessageMs ?? message.createTimeMs, message.createTimeMs);
    lastMessageMs = Math.max(lastMessageMs ?? message.createTimeMs, message.createTimeMs);
    if (message.threadId !== undefined && !threads.has(message.threadId)) {
      threads.set(message.threadId, stateOf(files.threads.has(message.threadId), failedThreads.has(message.threadId)));
    }
  }

  // Chat messages first, then thread replies; a thread root appears in both.
  const sources: MessageSummary[] = [...files.messages, ...[...files.threads.values()].flat()];

  const merged = new Map<MessageId, UnitState>();
  for (const message of sources) {
    if (message.msgType === "merge_forward" && !merged.has(message.id)) {
      merged.set(message.id, stateOf(files.merged.has(message.id), failedMerged.has(message.id)));
    }
  }

  const childrenCache = new Map<MessageId, MergeChildren>();
  const mergedChildren = (containerId: MessageId): MergeChildren | undefined => {
    const items = files.merged.get(containerId);
    if (items === undefined) return undefined;
    const cached = childrenCache.get(containerId) ?? buildMergeChildren(containerId, items);
    childrenCache.set(containerId, cached);
    return cached;
  };

  const owners = new Map<ResourceKey, { type: MediaNeed["type"]; owners: MessageId[] }>();
  for (const message of sources) {
    for (const ref of extractResourceRefs(message, mergedChildren)) {
      const entry = owners.get(ref.key) ?? { type: ref.type, owners: [] };
      if (!entry.owners.includes(ref.ownerMessageId)) entry.owners.push(ref.ownerMessageId);
      owners.set(ref.key, entry);
    }
  }
  const media = new Map<ResourceKey, MediaNeed>();
  for (const [key, entry] of owners) {
    media.set(key, { key, ...entry, state: stateOf(files.mediaKeys.has(key), failedMedia.has(key)) });
  }

  const name = files.chatJson.chat?.name;
  return {
    chatId: files.chatId,
    name: typeof name === "string" ? name : undefined,
    sync: files.chatJson.sync,
    messagesFailed: files.failures.some((failure) => failure.unit === "messages"),
    messageCount: ids.size,
    firstMessageMs,
    lastMessageMs,
    threads,
    merged,
    media,
  };
}

function parseStoredItem<T>(file: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof ShapeError || error instanceof SyntaxError) throw new ArchiveCorruptError(file, error.message);
    throw error;
  }
}

// Drops the raw item, and the content of messages that cannot carry a resource.
const summarize = (message: Message): MessageSummary => ({
  id: message.id,
  msgType: message.msgType,
  content: carriesResources(message.msgType) ? message.content : undefined,
  upperMessageId: message.upperMessageId,
  createTimeMs: message.createTimeMs,
  threadId: message.threadId,
});

export async function readChatFiles(root: string, chatId: ChatId): Promise<ChatFiles> {
  const dir = chatDir(root, chatId);

  const threads = new Map<ThreadId, MessageSummary[]>();
  for (const name of await listDir(threadsDir(dir))) {
    const id = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : undefined;
    if (!isThreadId(id)) continue;
    const file = threadPath(dir, id);
    threads.set(
      id,
      (await readJsonl(file)).map((record) => summarize(parseStoredItem(file, () => parseMessage(record)))),
    );
  }

  const merged = new Map<MessageId, readonly MessageLike[]>();
  for (const name of await listDir(mergedDir(dir))) {
    const id = name.endsWith(".json") ? name.slice(0, -".json".length) : undefined;
    if (!isMessageId(id)) continue;
    const file = mergedPath(dir, id);
    const text = (await readIfExists(file)) ?? "";
    merged.set(
      id,
      parseStoredItem(file, () => parseMergedItems(parseJson(text))),
    );
  }

  const mediaKeys = new Set(
    (await listDir(mediaDir(dir))).filter((name) => !name.startsWith(".")).map(mediaKeyOf),
  );

  const messages: MessageSummary[] = [];
  await forEachStoredMessage(dir, (message) => messages.push(summarize(message)));

  return {
    chatId,
    chatJson: await readChatJson(dir),
    messages,
    threads,
    merged,
    mediaKeys,
    failures: await readFailures(dir),
  };
}

export async function readChatState(root: string, chatId: ChatId): Promise<ChatState> {
  return deriveChatState(await readChatFiles(root, chatId));
}
