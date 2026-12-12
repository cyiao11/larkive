// The people module: who is who. Per chat, the member list, fetched once.
// Then people/names.json, derived from the archive with the first source
// winning: members.json, people/users.jsonl (contact profiles an older tool
// saved), mentions, then people/sender_samples.jsonl. A sender none of those
// name gets its newest message sampled through mget with_sender_name=true,
// which names users of other tenants too. Backup and verify share readPeople.
import { join } from "node:path";
import { failedKeys } from "../archive/failureLog.ts";
import { appendJsonl, ArchiveCorruptError, listDir, readIfExists, readJsonl, repairJsonl, writeIfChanged } from "../archive/fs.ts";
import { chatDir, chatsDir, membersPath, namesPath, peopleDir, peopleFailuresPath, senderSamplesPath, threadsDir, usersPath } from "../archive/layout.ts";
import { forEachStoredMessage } from "../archive/messageStore.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext } from "../backup/module.ts";
import { byKey, localError, unitError } from "../backup/units.ts";
import type { Request } from "../feishu/endpoints.ts";
import { parseMessage, parsePage, ShapeError } from "../feishu/parse.ts";
import { isObject, parseJson } from "../json.ts";
import { isChatId, type CallResult, type ChatId, type Message, type MessageId, type RawItem, type UnitState } from "../types.ts";
import { countUnits, knownChatIds } from "./chats.ts";
import {
  contained,
  expectedChatFile,
  failureLine,
  fetchChatFiles,
  jsonText,
  MGET_BATCH,
  mget,
  parseMgetItems,
  recordFailures,
  withPageToken,
  type ChatFile,
  type FailureLine,
} from "./extras/common.ts";

// ---------------------------------------------------------------- members

const listMembers = (chatId: ChatId, pageToken: string | undefined): Request => ({
  path: `/open-apis/im/v1/chats/${chatId}/members`,
  params: withPageToken({ member_id_type: "open_id", page_size: "100" }, pageToken),
});

const parseObject = (raw: unknown): RawItem => {
  if (!isObject(raw)) throw new ShapeError("member item is not an object");
  return raw;
};

// Every page of the member list, the member_total the API reports, and when
// it was fetched in unix seconds.
async function fetchMembers(ctx: RunContext, chatId: ChatId): Promise<CallResult<string>> {
  const items: RawItem[] = [];
  const seen = new Set<string>();
  let memberTotal: unknown = null;
  let pageToken: string | undefined;
  for (;;) {
    const result = await ctx.caller.getJson(listMembers(chatId, pageToken));
    if (!result.ok) return result;
    const page = parsePage(result.value, parseObject);
    items.push(...page.items);
    if (isObject(result.value) && result.value.member_total !== undefined) memberTotal = result.value.member_total;
    if (!page.hasMore) break;
    if (seen.has(page.pageToken)) throw new ShapeError("member list repeated a page_token");
    seen.add(page.pageToken);
    pageToken = page.pageToken;
  }
  const fetchedAt = Math.floor(ctx.clock.now().getTime() / 1000);
  return { ok: true, value: jsonText({ fetched_at: fetchedAt, member_total: memberTotal, items }) };
}

const MEMBERS: ChatFile = {
  module: "people",
  unit: "members",
  path: membersPath,
  counter: "members",
  fetch: (ctx, chat) => fetchMembers(ctx, chat.id),
};

// ------------------------------------------------------------------ names

interface Newest {
  readonly messageId: MessageId;
  readonly createTimeMs: number;
}

export interface PeopleState {
  // open_id -> name; the first source wins.
  readonly names: ReadonlyMap<string, string>;
  // Every open_id that sent a chat or thread message, with its newest message.
  readonly senders: ReadonlyMap<string, Newest>;
  // Senders with a line in sender_samples.jsonl, named or not.
  readonly sampled: ReadonlySet<string>;
  // Senders with a line in people/failures.jsonl.
  readonly failed: ReadonlySet<string>;
}

const named = (value: unknown): value is string => typeof value === "string" && value !== "";
// Members and mentions say which kind of id they carry; senders always do.
const isOpenIdRef = (idType: unknown): boolean => idType === undefined || idType === "open_id";

// The [open_id, name] a sampled mget item carries, if any.
function sampleName(item: RawItem): readonly [id: string, name: unknown] | undefined {
  const sender = item.sender;
  return isObject(sender) && named(sender.id) ? [sender.id, sender.sender_name] : undefined;
}

async function readObjects(file: string): Promise<RawItem[]> {
  return (await readJsonl(file)).map((line) => {
    if (!isObject(line)) throw new ArchiveCorruptError(file, "a line is not a JSON object");
    return line;
  });
}

async function readMembers(dir: string): Promise<RawItem[]> {
  const file = membersPath(dir);
  const text = await readIfExists(file);
  if (text === undefined) return [];
  let value: unknown;
  try {
    value = parseJson(text);
  } catch {
    throw new ArchiveCorruptError(file, "not valid JSON");
  }
  if (!isObject(value) || !Array.isArray(value.items)) throw new ArchiveCorruptError(file, "has no items array");
  return value.items.filter(isObject);
}

// The chat's messages, then its thread messages.
async function forEachChatMessage(dir: string, visit: (message: Message) => void): Promise<void> {
  await forEachStoredMessage(dir, visit);
  for (const name of await listDir(threadsDir(dir))) {
    if (!name.endsWith(".jsonl")) continue;
    const file = join(threadsDir(dir), name);
    for (const record of await readJsonl(file)) {
      let message: Message;
      try {
        message = parseMessage(record);
      } catch (error) {
        if (error instanceof ShapeError) throw new ArchiveCorruptError(file, error.message);
        throw error;
      }
      visit(message);
    }
  }
}

export async function readPeople(root: string): Promise<PeopleState> {
  const chatIds = (await listDir(chatsDir(root))).filter(isChatId);
  const names = new Map<string, string>();
  const name = (id: unknown, value: unknown): void => {
    if (named(id) && named(value) && !names.has(id)) names.set(id, value);
  };

  for (const chatId of chatIds) {
    for (const member of await readMembers(chatDir(root, chatId))) {
      if (isOpenIdRef(member.member_id_type)) name(member.member_id, member.name);
    }
  }
  for (const user of await readObjects(usersPath(root))) name(user.open_id, user.name);

  const mentioned = new Map<string, string>();
  const senders = new Map<string, Newest>();
  for (const chatId of chatIds) {
    await forEachChatMessage(chatDir(root, chatId), (message) => {
      const { sender, mentions } = message.raw;
      if (isObject(sender) && sender.id_type === "open_id" && named(sender.id)) {
        const newest = senders.get(sender.id);
        const newer =
          newest === undefined ||
          message.createTimeMs > newest.createTimeMs ||
          (message.createTimeMs === newest.createTimeMs && message.id > newest.messageId);
        if (newer) senders.set(sender.id, { messageId: message.id, createTimeMs: message.createTimeMs });
      }
      for (const mention of Array.isArray(mentions) ? mentions : []) {
        if (isObject(mention) && isOpenIdRef(mention.id_type) && named(mention.id) && named(mention.name) && !mentioned.has(mention.id)) {
          mentioned.set(mention.id, mention.name);
        }
      }
    });
  }
  for (const [id, value] of mentioned) name(id, value);

  const sampled = new Set<string>();
  for (const item of await readObjects(senderSamplesPath(root))) {
    const sample = sampleName(item);
    if (sample === undefined) continue;
    sampled.add(sample[0]);
    name(...sample);
  }
  const failed = await failedKeys(peopleFailuresPath(root), (line) => (line.unit === "sender" && typeof line.id === "string" ? line.id : undefined));
  return { names, senders, sampled, failed };
}

const NOT_RETURNED = localError("mget did not return this sender's sampled message");

// Samples one batch: appends the items mget returned, in request order, and
// records a failure for every sender whose message it did not return.
async function sampleBatch(ctx: RunContext, batch: ReadonlyArray<readonly [string, Newest]>): Promise<RawItem[]> {
  const [first] = batch;
  if (first === undefined) return [];
  const result = await ctx.caller.getJson(mget(batch.map(([, newest]) => newest.messageId)));
  if (!result.ok && result.error.kind !== "permanent") {
    ctx.error(unitError("people", "sender", first[0], result.error));
    return [];
  }
  const returned = result.ok ? parseMgetItems(result.value) : new Map<string, RawItem>();
  const samples: RawItem[] = [];
  const failures: FailureLine[] = [];
  for (const [openId, newest] of batch) {
    const item = returned.get(newest.messageId);
    if (item !== undefined && sampleName(item)?.[0] === openId) samples.push(item);
    else failures.push(failureLine(ctx, "sender", openId, result.ok ? NOT_RETURNED : result.error.detail, { message_id: newest.messageId }));
  }
  await repairJsonl(senderSamplesPath(ctx.root));
  await appendJsonl(senderSamplesPath(ctx.root), samples);
  await recordFailures(ctx, "people", peopleFailuresPath(ctx.root), failures);
  return samples;
}

async function runNames(ctx: RunContext, counters: Counters): Promise<void> {
  await contained(
    ctx,
    (cause) => unitError("people", "names", "names", cause),
    async () => {
      const state = await readPeople(ctx.root);
      const names = new Map(state.names);
      const todo = [...state.senders]
        .filter(([id]) => !names.has(id) && !state.sampled.has(id) && !state.failed.has(id))
        .sort(byKey(([id]) => id));
      for (let start = 0; start < todo.length; start += MGET_BATCH) {
        const batch = todo.slice(start, start + MGET_BATCH);
        await contained(
          ctx,
          (cause) => unitError("people", "sender", batch[0]?.[0] ?? "", cause),
          async () => {
            for (const item of await sampleBatch(ctx, batch)) {
              const [id, value] = sampleName(item) ?? [];
              if (named(id) && named(value) && !names.has(id)) names.set(id, value);
              counters.samples = (counters.samples ?? 0) + 1;
            }
          },
        );
      }
      await writeIfChanged(namesPath(ctx.root), jsonText(Object.fromEntries([...names].sort(byKey(([id]) => id)))), ctx.tmp);
    },
  );
}

// ------------------------------------------------------------------- verify

async function verifyPeople(root: string): Promise<ModuleVerdict> {
  const memberStates: UnitState[] = [];
  const { ids, listed } = await knownChatIds(root);
  for (const chatId of ids) memberStates.push(...(await expectedChatFile(chatDir(root, chatId), MEMBERS, listed.has(chatId))));
  const members = countUnits(memberStates);
  const people = await readPeople(root);
  const senders = countUnits(
    [...people.senders.keys()].map((id): UnitState =>
      people.names.has(id) ? "present" : people.sampled.has(id) || people.failed.has(id) ? "failed" : "missing",
    ),
  );
  const notBackedUp = members.present + members.failed === 0 && (await listDir(peopleDir(root))).length === 0;
  return {
    id: "people",
    ...(notBackedUp ? { notBackedUp } : {}),
    units: [
      ["members", members],
      ["senders", senders],
    ],
    lines: [`names ${people.names.size}`],
    complete: !notBackedUp && members.missing === 0 && senders.missing === 0,
  };
}

export const peopleModule: BackupModule = {
  id: "people",
  counters: ["members", "samples"],
  steps: [
    { id: "members", scopes: ["im:chat.members:read"], run: async (ctx, counters) => fetchChatFiles(ctx, counters, await ctx.chats(), MEMBERS) },
    { id: "names", scopes: ["im:message:readonly"], run: runNames },
  ],
  verify: verifyPeople,
};
