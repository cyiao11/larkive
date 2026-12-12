// The extras module: the small API-only data around chats. Per chat, pinned
// messages, the group announcement and full card content, each fetched once.
// Account-wide, bookmarks, calendars and tasks, refreshed every run. Every
// step derives what is missing from disk, and verify uses the same readers.
import { failedKeys, unitKey } from "../archive/failureLog.ts";
import { readChatJson } from "../archive/chatState.ts";
import { ArchiveCorruptError, readIfExists, writeIfChanged } from "../archive/fs.ts";
import { announcementPath, cardsPath, chatDir, chatListPath, flagsPath, imFailuresPath, pinsPath } from "../archive/layout.ts";
import { forEachStoredMessage } from "../archive/messageStore.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext, UnitCounts } from "../backup/module.ts";
import { listAll, unitError } from "../backup/units.ts";
import type { Request } from "../feishu/endpoints.ts";
import { parseChat, ShapeError } from "../feishu/parse.ts";
import { isObject, parseJson } from "../json.ts";
import type { ChatId, MessageId, RawItem, UnitState } from "../types.ts";
import { countUnits, knownChatIds } from "./chats.ts";
import { readCalendarUnits, runCalendar } from "./extras/calendar.ts";
import {
  contained,
  exists,
  expectedChatFile,
  fetchChatFiles,
  jsonlText,
  jsonText,
  keyFieldOf,
  mapOk,
  mergeByKey,
  MGET_BATCH,
  mget,
  objectArray,
  parseMgetItems,
  readJsonIfExists,
  recordFailures,
  settle,
  stateOf,
  withPageToken,
  type ChatFile,
  type FailureLine,
} from "./extras/common.ts";
import { readTasksUnits, runTasks } from "./extras/tasks.ts";

// ------------------------------------------------------------- per chat

const listPins = (chatId: ChatId, pageToken: string | undefined): Request => ({
  path: "/open-apis/im/v1/pins",
  params: withPageToken({ chat_id: chatId, page_size: "50" }, pageToken),
});

const getAnnouncement = (chatId: ChatId): Request => ({ path: `/open-apis/im/v1/chats/${chatId}/announcement`, params: {} });

const isGroup = (chat: RawItem | undefined): boolean => chat?.chat_mode !== "p2p";

async function interactiveIds(dir: string): Promise<MessageId[]> {
  const ids: MessageId[] = [];
  await forEachStoredMessage(dir, (message) => {
    if (message.msgType === "interactive") ids.push(message.id);
  });
  return ids;
}

const PINS: ChatFile = {
  module: "extras",
  unit: "pins",
  path: pinsPath,
  counter: "pins",
  fetch: async (ctx, chat) => mapOk(await listAll(ctx, (token) => listPins(chat.id, token)), jsonText),
};

// Groups on the newer docx announcements answer with an error, recorded once.
const ANNOUNCEMENT: ChatFile = {
  module: "extras",
  unit: "announcement",
  path: announcementPath,
  counter: "announcements",
  fetch: async (ctx, chat) => mapOk(await ctx.caller.getJson(getAnnouncement(chat.id)), jsonText),
};

// mget with raw_card_content returns the card JSON as sent, for chats whose
// messages were listed without it. A chat without cards writes nothing.
const CARDS: ChatFile = {
  module: "extras",
  unit: "cards",
  path: cardsPath,
  counter: "cards",
  fetch: async (ctx, _chat, dir) => {
    const ids = await interactiveIds(dir);
    if (ids.length === 0) return { ok: true, value: undefined };
    const items: RawItem[] = [];
    for (let start = 0; start < ids.length; start += MGET_BATCH) {
      const result = await ctx.caller.getJson(mget(ids.slice(start, start + MGET_BATCH), { card_msg_content_type: "raw_card_content" }));
      if (!result.ok) return result;
      items.push(...parseMgetItems(result.value).values());
    }
    return { ok: true, value: jsonlText(items) };
  },
};

// ---------------------------------------------------------------- flags

const FLAG_LIST = ["im", "+flag-list", "--page-all", "--page-limit", "1000"] as const;
const FLAG_ARRAYS: ReadonlyArray<readonly [field: string, keyField: string]> = [
  ["flag_items", "item_id"],
  ["delete_flag_items", "item_id"],
  ["messages", "message_id"],
];

async function flagsState(root: string): Promise<UnitState> {
  return stateOf(await exists(flagsPath(root)), (await failedKeys(imFailuresPath(root), unitKey)).has("flags:flags"));
}

async function runFlags(ctx: RunContext, counters: Counters): Promise<void> {
  await contained(
    ctx,
    (cause) => unitError("extras", "flags", "flags", cause),
    async () => {
      if ((await failedKeys(imFailuresPath(ctx.root), unitKey)).has("flags:flags")) return;
      const failures: FailureLine[] = [];
      const result = await ctx.caller.shortcut(FLAG_LIST, ctx.tmp);
      if (!result.ok) {
        settle(ctx, "extras", "flags", "flags", result.error, failures);
        return recordFailures(ctx, "extras", imFailuresPath(ctx.root), failures);
      }
      if (!isObject(result.value)) throw new ShapeError("flag list data is not an object");
      if (result.value.has_more === true) {
        return ctx.error({ module: "extras", unit: "flags", id: "flags", kind: "transient", message: "the flag list still has more pages after 1000" });
      }
      const file = flagsPath(ctx.root);
      const previous = await readJsonIfExists(file);
      if (previous !== undefined && !isObject(previous)) throw new ArchiveCorruptError(file, "not a JSON object");
      const merged: Record<string, unknown> = { ...result.value };
      if (previous !== undefined) {
        for (const [field, keyField] of FLAG_ARRAYS) {
          const prevArray = previous[field];
          if (!Array.isArray(prevArray)) continue;
          const liveRaw = result.value[field];
          const liveItems = liveRaw === undefined ? [] : objectArray(liveRaw, (detail) => new ShapeError(`flag list ${field}: ${detail}`));
          const prevItems = objectArray(prevArray, (detail) => new ArchiveCorruptError(file, `${field}: ${detail}`));
          merged[field] = mergeByKey(liveItems, prevItems, keyFieldOf(keyField));
        }
      }
      if (await writeIfChanged(file, jsonText(merged), ctx.tmp)) counters.flags = (counters.flags ?? 0) + 1;
    },
  );
}

// --------------------------------------------------------------- verify

// Every chat the archive knows, with its raw item from chats.json or, for a
// chat no longer listed, from its chat.json.
async function knownChats(root: string): Promise<Array<{ readonly id: ChatId; readonly listed: boolean; readonly raw: RawItem | undefined }>> {
  const text = await readIfExists(chatListPath(root));
  const items = text === undefined ? [] : parseJson(text);
  const raws = new Map<ChatId, RawItem>();
  for (const chat of Array.isArray(items) ? items.map(parseChat) : []) raws.set(chat.id, chat.raw);
  const { ids, listed } = await knownChatIds(root);
  const chats = [];
  for (const id of ids) chats.push({ id, listed: listed.has(id), raw: raws.get(id) ?? (await readChatJson(chatDir(root, id))).chat });
  return chats;
}

async function verifyExtras(root: string): Promise<ModuleVerdict> {
  const pins: UnitState[] = [];
  const announcements: UnitState[] = [];
  const cards: UnitState[] = [];
  for (const chat of await knownChats(root)) {
    const dir = chatDir(root, chat.id);
    pins.push(...(await expectedChatFile(dir, PINS, chat.listed)));
    if (isGroup(chat.raw)) announcements.push(...(await expectedChatFile(dir, ANNOUNCEMENT, chat.listed)));
    if ((await interactiveIds(dir)).length > 0) cards.push(...(await expectedChatFile(dir, CARDS, chat.listed)));
  }
  const calendar = await readCalendarUnits(root);
  const tasks = await readTasksUnits(root);
  const units: Array<readonly [string, UnitCounts]> = [
    ["pins", countUnits(pins)],
    ["announcements", countUnits(announcements)],
    ["cards", countUnits(cards)],
    ["flags", countUnits([await flagsState(root)])],
    ["calendars", countUnits([calendar.calendars])],
    ["events", countUnits(calendar.events.map((unit) => unit.state))],
    ["attendees", countUnits(calendar.attendees.map((unit) => unit.state))],
    ["tasks", countUnits([tasks.myTasks, tasks.tasklists, ...tasks.lists.map((list) => list.state)])],
  ];
  const notBackedUp = units.every(([, counts]) => counts.present + counts.failed === 0);
  return {
    id: "extras",
    ...(notBackedUp ? { notBackedUp } : {}),
    units,
    lines: [],
    complete: !notBackedUp && units.every(([, counts]) => counts.missing === 0),
  };
}

export const extrasModule: BackupModule = {
  id: "extras",
  counters: ["pins", "announcements", "flags", "calendars", "events", "attendees", "tasks", "cards"],
  steps: [
    { id: "pins", scopes: ["im:message.pins:read"], run: async (ctx, counters) => fetchChatFiles(ctx, counters, await ctx.chats(), PINS) },
    {
      id: "announcements",
      scopes: ["im:chat.announcement:read"],
      run: async (ctx, counters) => fetchChatFiles(ctx, counters, (await ctx.chats()).filter((chat) => isGroup(chat.raw)), ANNOUNCEMENT),
    },
    { id: "flags", scopes: ["im:feed.flag:read"], run: runFlags },
    { id: "calendar", scopes: ["calendar:calendar:readonly", "calendar:calendar.event:read"], run: runCalendar },
    { id: "tasks", scopes: ["task:task:read", "task:tasklist:read"], run: runTasks },
    { id: "cards", scopes: ["im:message:readonly"], run: async (ctx, counters) => fetchChatFiles(ctx, counters, await ctx.chats(), CARDS) },
  ],
  verify: verifyExtras,
};
