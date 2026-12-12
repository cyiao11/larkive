// The chats module. Per chat: messages, then threads, merged forwards and
// media. Each later step re-derives what is missing from disk (readChatState),
// so a run that stopped anywhere resumes by doing only the difference.
import { randomUUID } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { readChatJson, readChatState } from "../archive/chatState.ts";
import { appendFailures, readFailures } from "../archive/failures.ts";
import { ArchiveCorruptError, listDir, readIfExists, writeFileAtomic, writeIfChanged } from "../archive/fs.ts";
import { chatDir, chatJsonPath, chatListPath, chatsDir, mediaDir, mergedPath, threadPath } from "../archive/layout.ts";
import { openMessageStore } from "../archive/messageStore.ts";
import { RunStopped } from "../backup/caller.ts";
import { mediaExtension } from "../backup/media.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext, UnitCounts } from "../backup/module.ts";
import { forEachLimit } from "../backup/pool.ts";
import { byKey, forEachItem, guarded, listAll, unitError } from "../backup/units.ts";
import { getMessage, getResource, listChatMessages, listThreadMessages } from "../feishu/endpoints.ts";
import { parseChat, parseMergedItems, parseMessage, parsePage, ShapeError } from "../feishu/parse.ts";
import { parseJson } from "../json.ts";
import { isChatId, type Chat, type ChatId, type ChatState, type CliError, type FailureRecord, type FailureUnit, type MediaNeed, type UnitState } from "../types.ts";

const failureOf = (ctx: RunContext, unit: FailureUnit, id: string, error: CliError, owners?: readonly string[]): FailureRecord => ({
  unit,
  id,
  ...(owners === undefined ? {} : { owner_message_ids: owners }),
  error: error.detail,
  at: ctx.clock.now().toISOString(),
});

const reportError = (ctx: RunContext, chatId: ChatId, unit: FailureUnit | "chat", id: string, error: CliError | Error): void =>
  ctx.error(unitError("chats", unit, id, error, { chat_id: chatId }));

// Appends permanent failures to chats/<chat_id>/failures.jsonl, sorted by id
// so concurrent work still writes a deterministic file. Shared with the
// people and extras modules, which record their per-chat units there too.
export async function recordChatFailures(ctx: RunContext, chatId: ChatId, failures: FailureRecord[]): Promise<void> {
  failures.sort(byKey((failure) => failure.id));
  await appendFailures(chatDir(ctx.root, chatId), failures);
  const module = (unit: FailureUnit) => (unit === "members" ? "people" : ["pins", "announcement", "cards"].includes(unit) ? "extras" : "chats");
  for (const failure of failures) {
    ctx.failed({ module: module(failure.unit), unit: failure.unit, id: failure.id, error: failure.error, at: failure.at, chat_id: chatId });
  }
}

// A failed unit is either recorded (permanent) or reported for the next run.
function settle(ctx: RunContext, chatId: ChatId, unit: FailureUnit, id: string, error: CliError, failures: FailureRecord[], owners?: readonly string[]): void {
  if (error.kind === "permanent") failures.push(failureOf(ctx, unit, id, error, owners));
  else reportError(ctx, chatId, unit, id, error);
}

const guardedUnit = (ctx: RunContext, chatId: ChatId, unit: FailureUnit, id: string, step: () => Promise<void>) =>
  guarded(ctx, (error) => unitError("chats", unit, id, error, { chat_id: chatId }), step);

// Appends new chat messages from the cursor on. Returns the cursor once the
// listing reached has_more=false, or undefined if this run could not finish it.
async function syncMessages(ctx: RunContext, counters: Counters, chat: Chat, dir: string): Promise<number | undefined> {
  const store = await openMessageStore(dir);
  // One second of overlap: start_time has second resolution and dedupe absorbs repeats.
  const startTimeSec = store.cursorMs === 0 ? undefined : Math.max(0, Math.floor(store.cursorMs / 1000) - 1);
  const seen = new Set<string>();
  let pageToken: string | undefined;
  for (;;) {
    const result = await ctx.caller.getJson(listChatMessages(chat.id, startTimeSec, pageToken));
    if (!result.ok) {
      const failures: FailureRecord[] = [];
      settle(ctx, chat.id, "messages", chat.id, result.error, failures);
      await recordChatFailures(ctx, chat.id, failures);
      return undefined;
    }
    const page = parsePage(result.value, parseMessage);
    counters.messages = (counters.messages ?? 0) + (await store.append(page.items));
    if (!page.hasMore) return store.cursorMs;
    if (seen.has(page.pageToken)) throw new ShapeError("message list repeated a page_token");
    seen.add(page.pageToken);
    pageToken = page.pageToken;
  }
}

async function writeChatJson(ctx: RunContext, chat: Chat, dir: string, completedCursorMs: number | undefined): Promise<void> {
  const previous = (await readChatJson(dir)).sync;
  const sync =
    completedCursorMs === undefined || previous?.cursor_ms === completedCursorMs
      ? previous
      : { synced_at: ctx.clock.now().toISOString(), cursor_ms: completedCursorMs };
  const text = JSON.stringify({ chat: chat.raw, ...(sync === undefined ? {} : { sync }) }, null, 2) + "\n";
  await writeIfChanged(chatJsonPath(dir), text, ctx.tmp);
}

async function fetchThreads(ctx: RunContext, counters: Counters, chat: Chat, dir: string): Promise<void> {
  const state = await readChatState(ctx.root, chat.id);
  const failures: FailureRecord[] = [];
  const missing = [...state.threads].flatMap(([threadId, unitState]) => (unitState === "missing" ? [threadId] : [])).sort();
  await forEachItem(ctx, missing, (threadId) =>
    guardedUnit(ctx, chat.id, "thread", threadId, async () => {
      const result = await listAll(ctx, (token) => listThreadMessages(threadId, token), { parseItem: parseMessage });
      if (!result.ok) return settle(ctx, chat.id, "thread", threadId, result.error, failures);
      const unique = [...new Map(result.value.map((message) => [message.id, message])).values()];
      const text = unique.map((message) => JSON.stringify(message.raw) + "\n").join("");
      await writeFileAtomic(threadPath(dir, threadId), text, ctx.tmp);
      counters.threads = (counters.threads ?? 0) + 1;
    }),
  );
  await recordChatFailures(ctx, chat.id, failures);
}

async function fetchMerged(ctx: RunContext, counters: Counters, chat: Chat, dir: string): Promise<void> {
  const state = await readChatState(ctx.root, chat.id);
  const failures: FailureRecord[] = [];
  const missing = [...state.merged].flatMap(([messageId, unitState]) => (unitState === "missing" ? [messageId] : [])).sort();
  await forEachItem(ctx, missing, (messageId) =>
    guardedUnit(ctx, chat.id, "merged", messageId, async () => {
      const result = await ctx.caller.getJson(getMessage(messageId));
      if (!result.ok) return settle(ctx, chat.id, "merged", messageId, result.error, failures);
      parseMergedItems(result.value);
      await writeFileAtomic(mergedPath(dir, messageId), JSON.stringify(result.value, null, 2) + "\n", ctx.tmp);
      counters.merged = (counters.merged ?? 0) + 1;
    }),
  );
  await recordChatFailures(ctx, chat.id, failures);
}

// Tries each message that references the key until one download succeeds.
async function downloadMedia(ctx: RunContext, counters: Counters, chat: Chat, dir: string, need: MediaNeed): Promise<FailureRecord | undefined> {
  let lastPermanent: CliError | undefined;
  for (const owner of need.owners) {
    const name = `${randomUUID()}-${need.key}`;
    const result = await ctx.caller.download(getResource(owner, need.key, need.type), { dir: ctx.tmp, name });
    if (result.ok) {
      const downloaded = join(ctx.tmp, name);
      const extension = await mediaExtension(downloaded, result.value.contentType);
      await rename(downloaded, join(mediaDir(dir), need.key + extension));
      counters.media = (counters.media ?? 0) + 1;
      counters.media_bytes = (counters.media_bytes ?? 0) + result.value.sizeBytes;
      return undefined;
    }
    if (result.error.kind !== "permanent") {
      reportError(ctx, chat.id, "media", need.key, result.error);
      return undefined;
    }
    lastPermanent = result.error;
  }
  return lastPermanent === undefined ? undefined : failureOf(ctx, "media", need.key, lastPermanent, need.owners);
}

async function fetchMedia(ctx: RunContext, counters: Counters, chat: Chat, dir: string): Promise<void> {
  const state = await readChatState(ctx.root, chat.id);
  const needs = [...state.media.values()].filter((need) => need.state === "missing").sort(byKey((need) => need.key));
  if (needs.length === 0) return;
  await mkdir(mediaDir(dir), { recursive: true });
  const outcomes = await forEachItem(ctx, needs, (need) => downloadMedia(ctx, counters, chat, dir, need));
  const failures = outcomes.flatMap((failure) => (failure === undefined ? [] : [failure]));
  await recordChatFailures(ctx, chat.id, failures);
}

async function backupChat(ctx: RunContext, counters: Counters, chat: Chat): Promise<void> {
  const dir = chatDir(ctx.root, chat.id);
  await mkdir(dir, { recursive: true });
  const messagesRecorded = (await readFailures(dir)).some((failure) => failure.unit === "messages");
  let completedCursorMs: number | undefined;
  if (!messagesRecorded) {
    await guardedUnit(ctx, chat.id, "messages", chat.id, async () => {
      completedCursorMs = await syncMessages(ctx, counters, chat, dir);
    });
  }
  await writeChatJson(ctx, chat, dir, completedCursorMs);
  await fetchThreads(ctx, counters, chat, dir);
  await fetchMerged(ctx, counters, chat, dir);
  if (ctx.media) await fetchMedia(ctx, counters, chat, dir);
}

async function runChats(ctx: RunContext, counters: Counters): Promise<void> {
  const chats = await ctx.chats();
  counters.total = chats.length;
  await forEachLimit(chats, ctx.concurrency, ctx.signal, async (chat) => {
    try {
      await backupChat(ctx, counters, chat);
    } catch (error) {
      if (error instanceof RunStopped) return;
      if (error instanceof ArchiveCorruptError || error instanceof ShapeError) {
        reportError(ctx, chat.id, "chat", chat.id, error);
        return;
      }
      ctx.stop(error);
    } finally {
      counters.done = (counters.done ?? 0) + 1;
    }
  });
}

// ------------------------------------------------------------------- verify

export interface ChatVerdict {
  readonly state: ChatState;
  // In the latest chats.json. A chat the account has left keeps its folder.
  readonly listed: boolean;
  readonly threads: UnitCounts;
  readonly merged: UnitCounts;
  readonly media: UnitCounts;
  readonly complete: boolean;
}

export function countUnits(states: Iterable<UnitState>): UnitCounts {
  const tally = { expected: 0, present: 0, failed: 0, missing: 0 };
  for (const state of states) {
    tally.expected++;
    tally[state]++;
  }
  return tally;
}

export const sumUnits = (counts: readonly UnitCounts[]): UnitCounts =>
  counts.reduce(
    (total, c) => ({
      expected: total.expected + c.expected,
      present: total.present + c.present,
      failed: total.failed + c.failed,
      missing: total.missing + c.missing,
    }),
    { expected: 0, present: 0, failed: 0, missing: 0 },
  );

// The ids in the latest chats.json, in list order.
export async function listedChatIds(root: string): Promise<ChatId[] | undefined> {
  const text = await readIfExists(chatListPath(root));
  if (text === undefined) return undefined;
  const items = parseJson(text);
  return Array.isArray(items) ? items.map((item) => parseChat(item).id) : [];
}

// Every chat the archive knows: the latest list, then folders of chats no
// longer listed.
export async function knownChatIds(root: string): Promise<{ readonly ids: ChatId[]; readonly listed: ReadonlySet<ChatId> }> {
  const listed = (await listedChatIds(root)) ?? [];
  const onDisk = (await listDir(chatsDir(root))).filter(isChatId);
  return { ids: [...listed, ...onDisk.filter((id) => !listed.includes(id))], listed: new Set(listed) };
}

export async function verifyChats(root: string): Promise<{ readonly chats: readonly ChatVerdict[]; readonly verdict: ModuleVerdict }> {
  const { ids, listed } = await knownChatIds(root);
  const chats: ChatVerdict[] = [];
  for (const chatId of ids) {
    const state = await readChatState(root, chatId);
    const threads = countUnits(state.threads.values());
    const merged = countUnits(state.merged.values());
    const media = countUnits([...state.media.values()].map((need) => need.state));
    const finished = state.sync !== undefined || state.messagesFailed;
    chats.push({
      state,
      listed: listed.has(chatId),
      threads,
      merged,
      media,
      complete: finished && threads.missing === 0 && merged.missing === 0 && media.missing === 0,
    });
  }
  const day = (ms: number | undefined): string => (ms === undefined ? "-" : new Date(ms).toISOString().slice(0, 10));
  const units = (label: string, c: UnitCounts): string =>
    `${label} ${c.present}/${c.expected}` + (c.failed > 0 ? ` (${c.failed} failed)` : "") + (c.missing > 0 ? ` [${c.missing} missing]` : "");
  const lines = chats.map((chat) => {
    const { state } = chat;
    const sync = state.sync !== undefined ? "synced" : state.messagesFailed ? "messages failed" : "NOT SYNCED";
    return [
      chat.complete ? "ok        " : "INCOMPLETE",
      state.chatId,
      JSON.stringify(state.name ?? ""),
      `messages ${state.messageCount} (${day(state.firstMessageMs)}..${day(state.lastMessageMs)})`,
      sync,
      units("threads", chat.threads),
      units("merged", chat.merged),
      units("media", chat.media),
      chat.listed ? "" : "(not in chat list)",
    ]
      .filter(Boolean)
      .join("  ");
  });
  const messages = chats.reduce((total, chat) => total + chat.state.messageCount, 0);
  const notBackedUp = (await readIfExists(chatListPath(root))) === undefined && chats.length === 0;
  const verdict: ModuleVerdict = {
    id: "chats",
    ...(notBackedUp ? { notBackedUp } : {}),
    lines: [...lines, `messages ${messages}`],
    units: [
      [
        "chats",
        countUnits(chats.map((chat): UnitState => (!chat.complete ? "missing" : chat.state.messagesFailed ? "failed" : "present"))),
      ],
      ["threads", sumUnits(chats.map((chat) => chat.threads))],
      ["merged", sumUnits(chats.map((chat) => chat.merged))],
      ["media", sumUnits(chats.map((chat) => chat.media))],
    ],
    complete: !notBackedUp && chats.every((chat) => chat.complete),
  };
  return { chats, verdict };
}

export const chatsModule: BackupModule = {
  id: "chats",
  counters: ["done", "total", "messages", "threads", "merged", "media", "media_bytes"],
  steps: [
    {
      id: "chats",
      scopes: ["im:chat:read", "im:message:readonly", "im:message.group_msg:get_as_user", "im:message.p2p_msg:get_as_user"],
      run: runChats,
    },
  ],
  verify: async (root) => (await verifyChats(root)).verdict,
};
