// chats/<chat_id>/messages/<YYYY-MM>.jsonl: raw chat messages, bucketed by the
// UTC month of create_time, appended in API order (ascending create_time) and
// deduped by message_id. Existing lines are never rewritten, so the store also
// opens an archive another tool started, as long as it used the same layout.
import { mkdir } from "node:fs/promises";
import { parseMessage, ShapeError } from "../feishu/parse.ts";
import type { Message } from "../types.ts";
import { appendJsonl, ArchiveCorruptError, listDir, readJsonl, repairJsonl } from "./fs.ts";
import { messagesDir, monthPath } from "./layout.ts";

const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;

export function monthOf(createTimeMs: number): string {
  const date = new Date(createTimeMs);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function monthFiles(chatDir: string): Promise<string[]> {
  const months = (await listDir(messagesDir(chatDir))).flatMap((name) => MONTH_FILE.exec(name)?.slice(1, 2) ?? []);
  return months.map((month) => monthPath(chatDir, month));
}

function parseStored(record: unknown, file: string): Message {
  try {
    return parseMessage(record);
  } catch (error) {
    if (error instanceof ShapeError) throw new ArchiveCorruptError(file, error.message);
    throw error;
  }
}

// Visits every stored message, oldest month first, holding one month file in
// memory at a time. Read-only: a torn last line is skipped.
export async function forEachStoredMessage(chatDir: string, visit: (message: Message) => void): Promise<void> {
  for (const file of await monthFiles(chatDir)) {
    for (const record of await readJsonl(file)) visit(parseStored(record, file));
  }
}

export async function readStoredMessages(chatDir: string): Promise<Message[]> {
  const messages: Message[] = [];
  await forEachStoredMessage(chatDir, (message) => messages.push(message));
  return messages;
}

export interface MessageStore {
  // The largest create_time on disk, 0 for an empty chat. Resuming from here
  // is always safe: appends are in ascending order, so whatever a crash left
  // behind is a prefix of the full history.
  readonly cursorMs: number;
  // Appends the messages not already stored; returns how many it wrote.
  append(messages: readonly Message[]): Promise<number>;
}

export async function openMessageStore(chatDir: string): Promise<MessageStore> {
  const ids = new Set<string>();
  let cursorMs = 0;
  for (const file of await monthFiles(chatDir)) await repairJsonl(file);
  await forEachStoredMessage(chatDir, (message) => {
    ids.add(message.id);
    cursorMs = Math.max(cursorMs, message.createTimeMs);
  });
  return {
    get cursorMs() {
      return cursorMs;
    },
    async append(messages) {
      const byMonth = new Map<string, Message[]>();
      const batch = new Set<string>();
      for (const message of messages) {
        if (ids.has(message.id) || batch.has(message.id)) continue;
        batch.add(message.id);
        const month = monthOf(message.createTimeMs);
        byMonth.set(month, [...(byMonth.get(month) ?? []), message]);
      }
      if (batch.size === 0) return 0;
      await mkdir(messagesDir(chatDir), { recursive: true });
      for (const month of [...byMonth.keys()].sort()) {
        const monthMessages = byMonth.get(month) ?? [];
        await appendJsonl(
          monthPath(chatDir, month),
          monthMessages.map((message) => message.raw),
        );
        for (const message of monthMessages) {
          ids.add(message.id);
          cursorMs = Math.max(cursorMs, message.createTimeMs);
        }
      }
      return batch.size;
    },
  };
}
