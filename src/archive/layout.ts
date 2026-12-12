import { join } from "node:path";
import type { ChatId, MessageId, ThreadId } from "../types.ts";

export const manifestPath = (root: string): string => join(root, "larkive.json");
export const entryPagePath = (root: string): string => join(root, "HOW_TO_OPEN.html");
export const chatListPath = (root: string): string => join(root, "chats.json");
export const chatsDir = (root: string): string => join(root, "chats");
export const chatDir = (root: string, chatId: ChatId): string => join(root, "chats", chatId);
export const runsDir = (root: string): string => join(root, "runs");
// Scratch space for atomic writes and downloads; emptied at the start of every run.
export const tmpDir = (root: string): string => join(root, ".tmp");
export const lockPath = (root: string): string => join(root, ".lock");

export const chatJsonPath = (dir: string): string => join(dir, "chat.json");
export const messagesDir = (dir: string): string => join(dir, "messages");
export const monthPath = (dir: string, month: string): string => join(dir, "messages", `${month}.jsonl`);
export const threadsDir = (dir: string): string => join(dir, "threads");
export const threadPath = (dir: string, threadId: ThreadId): string => join(dir, "threads", `${threadId}.jsonl`);
export const mergedDir = (dir: string): string => join(dir, "merged");
export const mergedPath = (dir: string, messageId: MessageId): string => join(dir, "merged", `${messageId}.json`);
export const mediaDir = (dir: string): string => join(dir, "media");
export const failuresPath = (dir: string): string => join(dir, "failures.jsonl");

// media/<key>.<ext>: the key is everything before the first dot.
export const mediaKeyOf = (fileName: string): string => fileName.split(".", 1)[0] ?? fileName;

// Per-chat files written by the people and extras modules.
export const membersPath = (dir: string): string => join(dir, "members.json");
export const pinsPath = (dir: string): string => join(dir, "pins.json");
export const announcementPath = (dir: string): string => join(dir, "announcement.json");
export const cardsPath = (dir: string): string => join(dir, "cards.jsonl");

// people/
export const peopleDir = (root: string): string => join(root, "people");
export const namesPath = (root: string): string => join(root, "people", "names.json");
export const senderSamplesPath = (root: string): string => join(root, "people", "sender_samples.jsonl");
// Contact profiles an earlier tool saved; read when present, never written.
export const usersPath = (root: string): string => join(root, "people", "users.jsonl");
export const peopleFailuresPath = (root: string): string => join(root, "people", "failures.jsonl");

// minutes/ (MinuteToken is a safe path segment)
export const minutesDir = (root: string): string => join(root, "minutes");
export const minutesIndexPath = (root: string): string => join(root, "minutes", "index.json");
export const minuteDir = (root: string, token: string): string => join(root, "minutes", token);
export const minuteJsonPath = (dir: string): string => join(dir, "minute.json");
export const minuteDetailPath = (dir: string): string => join(dir, "detail.json");
export const transcriptPath = (dir: string): string => join(dir, "transcript.txt");
export const noteDir = (dir: string): string => join(dir, "note");
export const noteDetailPath = (dir: string): string => join(dir, "note", "detail.json");
export const minutesFailuresPath = (root: string): string => join(root, "minutes", "failures.jsonl");
export const recordingsLogPath = (root: string): string => join(root, "minutes", "recordings.jsonl");
export const recordingsFailuresPath = (root: string): string => join(root, "minutes", "recordings_failures.jsonl");
// Files in minutes/<token>/ that are not the recording.
export const MINUTE_METADATA_FILES: ReadonlySet<string> = new Set(["minute.json", "detail.json", "transcript.txt"]);

// docs/ (entry paths come from docs/index.jsonl and are relative to the archive)
export const docsDir = (root: string): string => join(root, "docs");
export const docsIndexPath = (root: string): string => join(root, "docs", "index.jsonl");
export const docsFailuresPath = (root: string): string => join(root, "docs", "failures.jsonl");

// calendar/ (calendar and event ids pass through calendarSegment first)
export const calendarDir = (root: string): string => join(root, "calendar");
export const calendarsPath = (root: string): string => join(root, "calendar", "calendars.json");
export const calendarEventsPath = (root: string, calendar: string): string => join(root, "calendar", calendar, "events.jsonl");
export const attendeesPath = (root: string, calendar: string, event: string): string =>
  join(root, "calendar", calendar, "attendees", `${event}.json`);
export const calendarFailuresPath = (root: string): string => join(root, "calendar", "failures.jsonl");
// Calendar ids look like `<x>@group.calendar.feishu.cn`; event ids may hold `/`.
export const calendarSegment = (id: string): string => id.replaceAll("@", "_at_").replaceAll("/", "_");

// tasks/
export const myTasksPath = (root: string): string => join(root, "tasks", "my_tasks.jsonl");
export const tasklistsPath = (root: string): string => join(root, "tasks", "tasklists.jsonl");
export const tasklistTasksPath = (root: string, guid: string): string => join(root, "tasks", "tasklists", `${guid}.jsonl`);
export const tasksFailuresPath = (root: string): string => join(root, "tasks", "failures.jsonl");

// im/
export const flagsPath = (root: string): string => join(root, "im", "flags.json");
export const imFailuresPath = (root: string): string => join(root, "im", "failures.jsonl");
