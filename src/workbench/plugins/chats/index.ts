// Indexes chats/<chat_id>/: chat.json, the month files, threads, merged
// forwards, cards, failures and the media listing.
//
// Month files, cards.jsonl and failures.jsonl are appended to, so each is
// checked by size and mtime. threads/, merged/ and media/ only ever gain
// files by rename-into-place, which touches the directory, so an unchanged
// directory mtime means nothing inside changed and its files need no stat.
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { listDir } from "../../../archive/fs.ts";
import { mediaKeyOf } from "../../../archive/layout.ts";
import { createLimiter } from "../../../backup/pool.ts";
import { isObject } from "../../../json.ts";
import { isChatId, type RawItem } from "../../../types.ts";
import { dirVersion, fileVersion, READ_CONCURRENCY } from "../../indexer.ts";
import type { IndexContext } from "../../plugin.ts";
import { arr, cardText, contentOf, messageText, obj, str } from "./content.ts";

export const CHATS_SCHEMA = `
CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY, mode TEXT NOT NULL, name TEXT NOT NULL, peer TEXT NOT NULL, synced INTEGER NOT NULL, file_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS messages(id TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, time_ms INTEGER NOT NULL, thread_id TEXT, in_timeline INTEGER NOT NULL, raw TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS messages_timeline ON messages(chat_id, time_ms, id) WHERE in_timeline = 1;
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, time_ms) WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_file ON messages(file_id);
CREATE TABLE IF NOT EXISTS merged(id TEXT PRIMARY KEY, raw TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cards(id TEXT PRIMARY KEY, card TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS app_names(id TEXT PRIMARY KEY, name TEXT NOT NULL, file_id INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS media(chat_id TEXT NOT NULL, key TEXT NOT NULL, name TEXT NOT NULL, file_id INTEGER NOT NULL, PRIMARY KEY(chat_id, key));
CREATE TABLE IF NOT EXISTS chat_failures(chat_id TEXT NOT NULL, unit TEXT NOT NULL, id TEXT NOT NULL, code INTEGER, message TEXT NOT NULL, file_id INTEGER NOT NULL, PRIMARY KEY(chat_id, unit, id));
CREATE INDEX IF NOT EXISTS media_file ON media(file_id);
CREATE INDEX IF NOT EXISTS merged_file ON merged(file_id);
CREATE INDEX IF NOT EXISTS cards_file ON cards(file_id);
CREATE TABLE IF NOT EXISTS chat_stats(chat_id TEXT PRIMARY KEY, count INTEGER NOT NULL, first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL, last_id TEXT NOT NULL);
`;

export const CHATS_TABLES = ["chats", "messages", "merged", "cards", "app_names", "media", "chat_failures"] as const;

const SCAN_CONCURRENCY = 8;
const WRITTEN_ONCE = "once";

const timeOf = (item: RawItem): number => {
  const ms = Number(item.create_time);
  return Number.isSafeInteger(ms) ? ms : 0;
};

// Thread replies live behind their root; everything else is in the timeline.
// A root has thread_message_position -1; a reply also sent to the chat too.
function inTimeline(item: RawItem): boolean {
  if (typeof item.thread_id !== "string") return true;
  const position = item.thread_message_position;
  if (position !== undefined) return Number(position) < 0;
  return typeof item.root_id !== "string";
}

// A JSONL text as [item, raw line] pairs, so the index stores each line byte
// for byte. A torn last line from a crashed append is skipped.
function rawLines(text: string): Array<[RawItem, string]> {
  const out: Array<[RawItem, string]> = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isObject(parsed)) out.push([parsed, line]);
    } catch {
      continue;
    }
  }
  return out;
}

const lines = (text: string): RawItem[] => rawLines(text).map(([item]) => item);

const safeStat = (path: string) => stat(path).catch(() => undefined);

type Job = { readonly rel: string; readonly version: string; readonly apply: (text: string, fileId: number) => void };

export async function indexChats(ctx: IndexContext): Promise<void> {
  const { db, root } = ctx;
  const insertChat = db.prepare("INSERT OR REPLACE INTO chats(id, mode, name, peer, synced, file_id) VALUES (?, ?, ?, ?, ?, ?)");
  const insertMessage = db.prepare(
    "INSERT OR IGNORE INTO messages(id, chat_id, time_ms, thread_id, in_timeline, raw, file_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertMerged = db.prepare("INSERT OR REPLACE INTO merged(id, raw, file_id) VALUES (?, ?, ?)");
  const insertCard = db.prepare("INSERT OR REPLACE INTO cards(id, card, file_id) VALUES (?, ?, ?)");
  const insertAppName = db.prepare("INSERT OR REPLACE INTO app_names(id, name, file_id) VALUES (?, ?, ?)");
  const insertMedia = db.prepare("INSERT OR IGNORE INTO media(chat_id, key, name, file_id) VALUES (?, ?, ?, ?)");
  const insertFailure = db.prepare(
    "INSERT OR REPLACE INTO chat_failures(chat_id, unit, id, code, message, file_id) VALUES (?, ?, ?, ?, ?, ?)",
  );

  const addMessages = (chatId: string, text: string, fileId: number): void => {
    for (const [item, line] of rawLines(text)) {
      const id = str(item.message_id);
      if (id === "") continue;
      const time = timeOf(item);
      const threadId = typeof item.thread_id === "string" ? item.thread_id : null;
      const added = insertMessage.run(id, chatId, time, threadId, inTimeline(item) ? 1 : 0, line, fileId).changes === 1;
      if (added) ctx.addHit(fileId, id, time, messageText(item));
    }
  };

  const addMerged = (containerId: string, text: string, fileId: number): void => {
    insertMerged.run(containerId, text, fileId);
    for (const value of arr(obj(JSON.parse(text)).items)) {
      const item = obj(value);
      const id = str(item.message_id);
      if (id === "" || (id === containerId && item.upper_message_id === undefined)) continue;
      ctx.addHit(fileId, `${containerId}/${id}`, timeOf(item), messageText(item));
    }
  };

  const addCards = (text: string, fileId: number): void => {
    for (const item of lines(text)) {
      const id = str(item.message_id);
      const card = contentOf(item)?.json_card;
      if (id === "" || typeof card !== "string") continue;
      insertCard.run(id, card, fileId);
      const sender = obj(item.sender);
      if (sender.sender_type === "app" && str(sender.sender_name) !== "") insertAppName.run(str(sender.id), str(sender.sender_name), fileId);
      try {
        ctx.addHit(fileId, id, timeOf(item), cardText(JSON.parse(card)));
      } catch {
        // unparseable card JSON: the listing's simplified text still indexes it
      }
    }
  };

  const addFailures = (chatId: string, text: string, fileId: number): void => {
    for (const item of lines(text)) {
      const error = obj(item.error);
      const code = typeof error.code === "number" ? error.code : null;
      insertFailure.run(chatId, str(item.unit), str(item.id), code, str(error.message), fileId);
    }
  };

  const chatIds = (await listDir(join(root, "chats"))).filter(isChatId);
  const jobs: Job[] = [];
  // A changed write-once directory is recorded only after its files are read,
  // so an interrupted run re-checks them next time.
  const dirs: Array<[rel: string, version: string]> = [];

  const scanChat = async (chatId: string): Promise<void> => {
    const base = `chats/${chatId}`;
    const abs = join(root, "chats", chatId);
    const plain = async (name: string, apply: Job["apply"]): Promise<void> => {
      const info = await safeStat(join(abs, name));
      if (info?.isFile() !== true) return;
      const version = fileVersion(info);
      if (ctx.changed(`${base}/${name}`, version)) jobs.push({ rel: `${base}/${name}`, version, apply });
    };
    await plain("chat.json", (text, fileId) => {
      const parsed = obj(JSON.parse(text));
      const chat = obj(parsed.chat);
      insertChat.run(chatId, str(chat.chat_mode) || "group", str(chat.name), str(chat.p2p_target_id), isObject(parsed.sync) ? 1 : 0, fileId);
    });
    await plain("cards.jsonl", addCards);
    await plain("failures.jsonl", (text, fileId) => addFailures(chatId, text, fileId));
    for (const month of await listDir(join(abs, "messages"))) {
      if (/^\d{4}-\d{2}\.jsonl$/.test(month)) await plain(`messages/${month}`, (text, fileId) => addMessages(chatId, text, fileId));
    }

    const indexWriteOnceDir = async (dir: string, suffix: string, apply: (id: string) => Job["apply"]): Promise<void> => {
      const info = await safeStat(join(abs, dir));
      if (info?.isDirectory() !== true) return;
      const rel = `${base}/${dir}/`;
      if (!ctx.changed(rel, dirVersion(info))) return ctx.keep(rel);
      dirs.push([rel, dirVersion(info)]);
      for (const name of await listDir(join(abs, dir))) {
        if (!name.endsWith(suffix)) continue;
        const path = `${rel}${name}`;
        if (ctx.changed(path, WRITTEN_ONCE)) jobs.push({ rel: path, version: WRITTEN_ONCE, apply: apply(name.slice(0, -suffix.length)) });
      }
    };
    await indexWriteOnceDir("threads", ".jsonl", () => (text, fileId) => addMessages(chatId, text, fileId));
    await indexWriteOnceDir("merged", ".json", (id) => (text, fileId) => addMerged(id, text, fileId));

    const media = await safeStat(join(abs, "media"));
    if (media?.isDirectory() === true && ctx.changed(`${base}/media/`, dirVersion(media))) {
      const names = (await listDir(join(abs, "media"))).filter((name) => !name.startsWith("."));
      ctx.replace(`${base}/media/`, dirVersion(media), (fileId) => {
        for (const name of names) insertMedia.run(chatId, mediaKeyOf(name), name, fileId);
      });
    }
  };

  let scanned = 0;
  const scanLimit = createLimiter(SCAN_CONCURRENCY);
  await Promise.all(
    chatIds.map((chatId) =>
      scanLimit(async () => {
        await scanChat(chatId);
        ctx.progress(`scan ${++scanned}/${chatIds.length}`);
      }),
    ),
  );

  const limit = createLimiter(READ_CONCURRENCY);
  let done = 0;
  const failed: string[] = [];
  await Promise.all(
    jobs.map((job) =>
      limit(async () => {
        try {
          const text = await readFile(join(root, job.rel), "utf8");
          ctx.replace(job.rel, job.version, (fileId) => job.apply(text, fileId));
        } catch (error) {
          // Left unrecorded, so the next run tries the file again.
          failed.push(job.rel);
          ctx.warn(`${job.rel}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (++done % 200 === 0 || done === jobs.length) ctx.progress(`read ${done}/${jobs.length}`);
      }),
    ),
  );
  // A directory holding a file that failed stays unrecorded too, or the next
  // run would trust its mtime and never retry the file.
  for (const [rel, version] of dirs) if (!failed.some((path) => path.startsWith(rel))) ctx.replace(rel, version, () => {});

  if (jobs.length > 0 || db.prepare("SELECT count(*) AS n FROM chat_stats").get()?.n === 0) refreshStats(ctx);
}

// Per-chat counts and the latest timeline message, for the chat list.
function refreshStats(ctx: IndexContext): void {
  const { db } = ctx;
  db.exec("BEGIN");
  db.exec("DELETE FROM chat_stats");
  db.exec(`INSERT INTO chat_stats(chat_id, count, first_ms, last_ms, last_id)
    SELECT chat_id, count(*), min(time_ms), max(time_ms), '' FROM messages WHERE in_timeline = 1 GROUP BY chat_id`);
  const last = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND in_timeline = 1 ORDER BY time_ms DESC, id DESC LIMIT 1");
  const update = db.prepare("UPDATE chat_stats SET last_id = ? WHERE chat_id = ?");
  for (const row of db.prepare("SELECT chat_id FROM chat_stats").all()) {
    update.run(String(last.get(row.chat_id as string)?.id ?? ""), row.chat_id as string);
  }
  db.exec("COMMIT");
}
