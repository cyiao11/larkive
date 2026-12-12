// Chats: the chat list by last activity, and a timeline that opens at the
// latest message or at any message, then streams more in both directions.
import type { DatabaseSync } from "node:sqlite";
import { isObject } from "../../../json.ts";
import type { RawItem } from "../../../types.ts";
import { avatar, dayBounds, formatWhen } from "../../format.ts";
import { html, join, type Html } from "../../html.ts";
import { icon } from "../../icons.ts";
import { emptyPane, listColumn } from "../../list.ts";
import { notFound, type HitView, type Plugin, type Reply, type RequestContext, type SearchRow } from "../../plugin.ts";
import { T } from "../../text.ts";
import { messageText, str } from "./content.ts";
import { CHATS_SCHEMA, CHATS_TABLES, indexChats } from "./index.ts";
import { avatarKind, renderThreadPanel, renderTimeline, senderOf, type MessageLookup } from "./render.ts";

const PAGE = 40;

const ICON = icon("chat");

const parse = (raw: unknown): RawItem => {
  const value: unknown = JSON.parse(String(raw));
  return isObject(value) ? value : {};
};

interface ChatRow {
  readonly id: string;
  readonly mode: string;
  readonly name: string;
  readonly count: number;
  readonly lastMs: number;
  readonly lastId: string;
}

const prepare = (db: DatabaseSync) => ({
    chats: db.prepare(`SELECT c.id, c.mode, c.name, c.peer, coalesce(s.count, 0) AS count, coalesce(s.last_ms, 0) AS last_ms, coalesce(s.last_id, '') AS last_id
      FROM chats c LEFT JOIN chat_stats s ON s.chat_id = c.id ORDER BY last_ms DESC`),
    chat: db.prepare("SELECT id, mode, name, peer FROM chats WHERE id = ?"),
    count: db.prepare("SELECT count, first_ms, last_ms FROM chat_stats WHERE chat_id = ?"),
    firstFrom: db.prepare("SELECT id FROM messages WHERE chat_id = ? AND in_timeline = 1 AND time_ms >= ? ORDER BY time_ms, id LIMIT 1"),
    message: db.prepare("SELECT raw, chat_id, thread_id, in_timeline, time_ms FROM messages WHERE id = ?"),
    latest: db.prepare("SELECT raw FROM messages WHERE chat_id = ? AND in_timeline = 1 ORDER BY time_ms DESC, id DESC LIMIT ?"),
    before: db.prepare("SELECT raw FROM messages WHERE chat_id = ? AND in_timeline = 1 AND (time_ms, id) < (?, ?) ORDER BY time_ms DESC, id DESC LIMIT ?"),
    after: db.prepare("SELECT raw FROM messages WHERE chat_id = ? AND in_timeline = 1 AND (time_ms, id) > (?, ?) ORDER BY time_ms ASC, id ASC LIMIT ?"),
    replies: db.prepare("SELECT raw FROM messages WHERE thread_id = ? AND in_timeline = 0 ORDER BY time_ms, id"),
    replyCount: db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id = ? AND in_timeline = 0"),
    latestReplies: db.prepare("SELECT raw FROM messages WHERE thread_id = ? AND in_timeline = 0 ORDER BY time_ms DESC, id DESC LIMIT 20"),
    dayCount: db.prepare("SELECT count(*) AS n FROM messages WHERE chat_id = ? AND in_timeline = 1 AND time_ms >= ? AND time_ms < ?"),
    threadRoot: db.prepare("SELECT raw FROM messages WHERE thread_id = ? AND in_timeline = 1 ORDER BY time_ms LIMIT 1"),
    media: db.prepare("SELECT name FROM media WHERE chat_id = ? AND key = ?"),
    mediaAnyChat: db.prepare("SELECT chat_id, name FROM media WHERE key = ? LIMIT 1"),
    failure: db.prepare("SELECT code, message FROM chat_failures WHERE chat_id = ? AND id = ?"),
    card: db.prepare("SELECT card FROM cards WHERE id = ?"),
    merged: db.prepare("SELECT raw FROM merged WHERE id = ?"),
    appName: db.prepare("SELECT name FROM app_names WHERE id = ?"),
});

// Prepared statements, per connection.
const statements = new WeakMap<DatabaseSync, ReturnType<typeof prepare>>();
function sql(db: DatabaseSync): ReturnType<typeof prepare> {
  const cached = statements.get(db) ?? prepare(db);
  statements.set(db, cached);
  return cached;
}

function chatName(row: Readonly<Record<string, unknown>>, ctx: RequestContext): string {
  const name = str(row.name);
  if (str(row.mode) === "p2p") return ctx.people.name(str(row.peer)) ?? (name || T.untitledChat);
  return name || T.untitledChat;
}

function lookupFor(ctx: RequestContext, chatId: string): MessageLookup {
  const q = sql(ctx.db);
  return {
    chatId,
    ownerId: ctx.people.ownerId,
    personName: (id) => ctx.people.name(id),
    appName: (id) => {
      const row = q.appName.get(id);
      return row === undefined ? undefined : str(row.name);
    },
    mediaUrl: (key) => (q.media.get(chatId, key) === undefined ? undefined : `/chats/${chatId}/media/${encodeURIComponent(key)}`),
    failure: (key) => {
      const row = q.failure.get(chatId, key);
      if (row === undefined) return undefined;
      return T.reason(row.code === null ? null : Number(row.code), str(row.message));
    },
    card: (id) => {
      const row = q.card.get(id);
      if (row === undefined) return undefined;
      try {
        return JSON.parse(str(row.card)) as unknown;
      } catch {
        return undefined;
      }
    },
    merged: (id) => {
      const row = q.merged.get(id);
      if (row === undefined) return undefined;
      const data: unknown = JSON.parse(str(row.raw));
      return isObject(data) && Array.isArray(data.items) ? data.items.filter(isObject) : [];
    },
    thread: (threadId) => {
      const count = Number(q.replyCount.get(threadId)?.n ?? 0);
      return { count, latest: count === 0 ? [] : q.latestReplies.all(threadId).map((row) => parse(row.raw)) };
    },
    dayCount: (ms) => {
      const day = dayBounds(ms);
      return Number(q.dayCount.get(chatId, day.start, day.end)?.n ?? 0);
    },
    message: (id) => {
      const row = q.message.get(id);
      return row === undefined ? undefined : parse(row.raw);
    },
    chatName: (id) => {
      const row = q.chat.get(id);
      return row === undefined ? undefined : chatName(row, ctx);
    },
  };
}

function chatRows(ctx: RequestContext): ChatRow[] {
  return sql(ctx.db)
    .chats.all()
    .map((row) => ({
      id: str(row.id),
      mode: str(row.mode),
      name: chatName(row, ctx),
      count: Number(row.count),
      lastMs: Number(row.last_ms),
      lastId: str(row.last_id),
    }));
}

interface ChatListItem extends ChatRow {
  readonly preview: string;
}

// The index does not change while the server runs, so the list is built once.
const listCache = new WeakMap<DatabaseSync, readonly ChatListItem[]>();

function chatListItems(ctx: RequestContext): readonly ChatListItem[] {
  const cached = listCache.get(ctx.db);
  if (cached !== undefined) return cached;
  const q = sql(ctx.db);
  const items = chatRows(ctx).map((chat) => {
    const last = chat.lastId === "" ? undefined : q.message.get(chat.lastId);
    let preview = "";
    if (last !== undefined) {
      const item = parse(last.raw);
      const sender = senderOf(item, lookupFor(ctx, chat.id)).name;
      const text = item.deleted === true ? T.recalled : messageText(item) || T.placeholder(str(item.msg_type));
      preview = (chat.mode === "p2p" || sender === "" ? text : `${sender}${T.colon}${text}`).replace(/\s+/g, " ").slice(0, 60);
    }
    return { ...chat, preview };
  });
  listCache.set(ctx.db, items);
  return items;
}

function chatList(ctx: RequestContext, active: string | undefined): Html {
  const chats = chatListItems(ctx);
  const items = chats.map(
    (chat) =>
      html`<a class="chat-item${chat.id === active ? " active" : ""}" href="/chats/${chat.id}" data-name="${chat.name.toLowerCase()}"${chat.id === active ? html` aria-current="page"` : ""}>${avatar(chat.name, chat.mode === "p2p" ? "person" : "group")}<b class="chat-name">${chat.name}</b><time>${formatWhen(chat.lastMs)}</time><span class="chat-preview">${chat.preview}</span></a>`,
  );
  return listColumn(T.chats, T.chatTotal(chats.length), T.chatFilter, join(items));
}

const cursorOf = (item: RawItem | undefined): string => (item === undefined ? "" : `${str(item.create_time)}:${str(item.message_id)}`);

function parseCursor(value: string | null): { time: number; id: string } | undefined {
  const match = /^(\d+):([\w-]+)$/.exec(value ?? "");
  return match === null ? undefined : { time: Number(match[1]), id: match[2] ?? "" };
}

// A slice of the timeline plus the cursors and end flags the JS layer needs.
function windowHtml(body: Html, first: RawItem | undefined, last: RawItem | undefined, olderDone: boolean, newerDone: boolean): Html {
  return html`<div class="page" data-before="${cursorOf(first)}" data-after="${cursorOf(last)}"${olderDone ? html` data-older-done="1"` : ""}${newerDone ? html` data-newer-done="1"` : ""}>${body}</div>`;
}

function older(ctx: RequestContext, chatId: string, cursor: { time: number; id: string }, limit: number): { items: RawItem[]; previous: RawItem | undefined; done: boolean } {
  const rows = sql(ctx.db).before.all(chatId, cursor.time, cursor.id, limit + 1).map((row) => parse(row.raw));
  const done = rows.length <= limit;
  const previous = done ? undefined : rows.pop();
  return { items: rows.reverse(), previous, done };
}

function newer(ctx: RequestContext, chatId: string, cursor: { time: number; id: string }, limit: number): { items: RawItem[]; done: boolean } {
  const rows = sql(ctx.db).after.all(chatId, cursor.time, cursor.id, limit + 1).map((row) => parse(row.raw));
  const done = rows.length <= limit;
  return { items: done ? rows : rows.slice(0, limit), done };
}

function timelinePage(ctx: RequestContext, chatId: string): Reply {
  const q = sql(ctx.db);
  const chat = q.chat.get(chatId);
  if (chat === undefined) return notFound;
  const lookup = lookupFor(ctx, chatId);
  const name = chatName(chat, ctx);
  // ?d=2026-04-10 opens at the first message on or after that day; a day
  // after the last message opens at the latest.
  const day = parseDay(ctx.url.searchParams.get("d"));
  const dayStart = ctx.url.searchParams.has("m") || day === undefined ? undefined : str(q.firstFrom.get(chatId, day)?.id);
  const target = ctx.url.searchParams.get("m") ?? dayStart ?? "";
  const targetRow = target === "" ? undefined : q.message.get(target);
  const stats = q.count.get(chatId);
  const count = Number(stats?.count ?? 0);
  // The online demo has no server to stream more from: it shows the whole chat.
  const size = ctx.staticSite === true ? Math.max(PAGE, count) : PAGE;

  let body: Html;
  // The message to reveal, and the one to center the timeline on when the
  // first is a thread reply in the side panel.
  let anchor: string | undefined;
  let center: string | undefined;
  let panel: Html | undefined;
  if (targetRow !== undefined && str(targetRow.chat_id) === chatId) {
    let at = parse(targetRow.raw);
    const reply = Number(targetRow.in_timeline) === 0 && typeof targetRow.thread_id === "string";
    const threadId = reply ? str(targetRow.thread_id) : (ctx.url.searchParams.get("thread") ?? "");
    if (reply) {
      const root = q.threadRoot.get(threadId);
      if (root !== undefined) at = parse(root.raw);
      center = str(at.message_id);
    }
    if (threadId !== "") panel = threadPanel(ctx, chatId, threadId, reply ? target : undefined);
    // A merged-forward sub-item is shown inside its container.
    anchor = dayStart === undefined ? (ctx.url.searchParams.get("sub") ?? target) : undefined;
    const cursor = { time: Number(at.create_time), id: str(at.message_id) };
    const before = older(ctx, chatId, cursor, size);
    const after = newer(ctx, chatId, cursor, size);
    const items = [...before.items, at, ...after.items];
    body = windowHtml(renderTimeline(items, before.previous, lookup, { anchor, openThread: threadId || undefined }), items[0], items.at(-1), before.done, after.done);
  } else {
    const rows = q.latest.all(chatId, size * 2 + 1).map((row) => parse(row.raw));
    const done = rows.length <= size * 2;
    const previous = done ? undefined : rows.pop();
    const items = rows.reverse();
    body = windowHtml(renderTimeline(items, previous, lookup), items[0], items.at(-1), done, true);
  }
  const kind = str(chat.mode) === "p2p" ? T.p2pChat : str(chat.mode) === "topic" ? T.topicChat : T.groupChat;
  return {
    kind: "page",
    title: name,
    nav: "chats",
    body: html`<div class="split">${chatList(ctx, chatId)}<div class="chat"><section class="pane chat-pane"><header class="pane-head"><h1>${name}</h1><div class="meta"><span>${kind}</span><span>${T.chatCount(count)}</span></div>${count === 0 ? "" : html`${jumpToDate(chatId, Number(stats?.first_ms), Number(stats?.last_ms))}<a class="btn" href="/search?plugin=chats&amp;within=${encodeURIComponent(`chats/${chatId}/`)}" data-search-within="chats/${chatId}/" data-search-plugin="chats" data-search-label="${name}">${icon("search")}${T.searchInChat}</a>`}</header><div class="timeline" data-chat="${chatId}"${anchor === undefined ? "" : html` data-anchor="${anchor}"`}${dayStart === undefined || dayStart === "" ? "" : html` data-day="${dayStart}"`}${center === undefined ? "" : html` data-center="${center}"`}>${count === 0 ? html`<p class="empty">${T.chatEmpty}</p>` : body}</div><footer class="pane-foot"><span>${T.readOnly}</span><a class="jump-latest" href="/chats/${chatId}" hidden>${icon("down")}${T.jumpLatest}</a></footer></section><aside class="thread-panel" aria-label="${T.threads}"${panel === undefined ? html` hidden` : ""}>${panel ?? ""}</aside></div></div>`,
  };
}

// "2026-04-10" as local midnight.
function parseDay(value: string | null): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
  if (match === null) return undefined;
  const ms = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

const isoDay = (ms: number): string => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

// A date field that reloads the chat at that day. static/app.js opens the
// browser's date picker from the button and submits on pick.
const jumpToDate = (chatId: string, firstMs: number, lastMs: number): Html =>
  html`<form class="jump-date" action="/chats/${chatId}"><label class="btn">${icon("calendar")}<span>${T.jumpToDate}</span><input type="date" name="d" required min="${isoDay(firstMs)}" max="${isoDay(lastMs)}" aria-label="${T.jumpToDate}"></label><button class="btn" type="submit">${T.go}</button></form>`;

function threadPanel(ctx: RequestContext, chatId: string, threadId: string, anchor?: string): Html {
  const q = sql(ctx.db);
  const root = q.threadRoot.get(threadId);
  const replies = q.replies.all(threadId).map((row) => parse(row.raw));
  return renderThreadPanel(root === undefined ? undefined : parse(root.raw), replies, lookupFor(ctx, chatId), anchor);
}

function windowFragment(ctx: RequestContext, chatId: string): Reply {
  const lookup = lookupFor(ctx, chatId);
  const before = parseCursor(ctx.url.searchParams.get("before"));
  const after = parseCursor(ctx.url.searchParams.get("after"));
  if (before !== undefined) {
    const page = older(ctx, chatId, before, PAGE);
    return { kind: "fragment", body: windowHtml(renderTimeline(page.items, page.previous, lookup), page.items[0], page.items.at(-1), page.done, false) };
  }
  if (after !== undefined) {
    const previous = lookup.message(after.id);
    const page = newer(ctx, chatId, after, PAGE);
    return { kind: "fragment", body: windowHtml(renderTimeline(page.items, previous, lookup), page.items[0], page.items.at(-1), false, page.done) };
  }
  return { kind: "status", status: 400, text: "before or after required" };
}

function hit(row: SearchRow, ctx: RequestContext): HitView | undefined {
  // Merged-forward sub-items are "<container id>/<sub-item id>".
  const [messageId = "", subId] = row.ref.split("/");
  const found = sql(ctx.db).message.get(messageId);
  if (found === undefined) return undefined;
  const chatId = str(found.chat_id);
  const chat = sql(ctx.db).chat.get(chatId);
  const lookup = lookupFor(ctx, chatId);
  const item = parse(found.raw);
  let from = senderOf(item, lookup);
  let time = Number(found.time_ms);
  if (subId !== undefined) {
    const sub = lookup.merged(messageId)?.find((candidate) => candidate.message_id === subId);
    if (sub !== undefined) {
      from = senderOf(sub, lookup);
      time = Number(sub.create_time);
    }
  }
  const sender = from.name;
  const kind = avatarKind(from, lookup);
  return {
    href: `/chats/${chatId}?m=${encodeURIComponent(messageId)}${subId === undefined ? "" : `&sub=${encodeURIComponent(subId)}`}`,
    icon: avatar(sender || T.chats, kind),
    title: sender || T.chats,
    meta: chat === undefined ? "" : chatName(chat, ctx),
    timeMs: time,
  };
}

const unitLabel = (unit: string): string => ({ media: T.mediaFiles, thread: T.threads, merged: T.mergedForwards, messages: T.messageListing })[unit] ?? unit;

function coverage(ctx: RequestContext): Html {
  const { db } = ctx;
  const modes = new Map(db.prepare("SELECT mode, count(*) AS n FROM chats GROUP BY mode").all().map((row) => [str(row.mode), Number(row.n)]));
  const messages = db.prepare("SELECT count(*) AS total, coalesce(sum(in_timeline = 0), 0) AS replies FROM messages").get() ?? {};
  const count = (table: string): number => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n ?? 0);
  const stat = (value: number, label: string): Html => html`<div class="stat"><b>${T.num(value)}</b><span>${label}</span></div>`;
  const names = new Map(db.prepare("SELECT id, mode, name, peer FROM chats").all().map((row) => [str(row.id), chatName(row, ctx)]));
  const groups = db.prepare("SELECT unit, code, message, count(*) AS n FROM chat_failures GROUP BY unit, code, message ORDER BY n DESC").all();
  const perChat = db.prepare("SELECT chat_id, count(*) AS n FROM chat_failures WHERE unit = ? AND code IS ? AND message = ? GROUP BY chat_id ORDER BY n DESC");
  const unsynced = db.prepare("SELECT id FROM chats WHERE synced = 0").all().map((row) => names.get(str(row.id)) ?? str(row.id));
  const failures = groups.map((group) => {
    const chats = perChat.all(str(group.unit), group.code ?? null, str(group.message)).map((row) => html`<a href="/chats/${str(row.chat_id)}">${names.get(str(row.chat_id)) ?? str(row.chat_id)}</a> ${Number(row.n)}`);
    return html`<tr><td>${unitLabel(str(group.unit))}</td><td>${T.reason(group.code === null ? null : Number(group.code), str(group.message))}<details><summary>${T.inChats(chats.length)}</summary><small>${joinWith(chats, T.listSep)}</small></details></td><td class="num">${T.num(Number(group.n))}</td></tr>`;
  });
  return html`<h2>${T.chats}</h2>
<div class="stats">${stat(modes.get("group") ?? 0, T.groupChats)}${stat(modes.get("topic") ?? 0, T.topicChats)}${stat(modes.get("p2p") ?? 0, T.p2pChats)}${stat(Number(messages.total ?? 0), T.messagesLabel)}${stat(Number(messages.replies ?? 0), T.threadReplies)}${stat(count("merged"), T.mergedForwards)}${stat(count("media"), T.mediaFiles)}</div>
${unsynced.length === 0 ? "" : html`<p class="lede bad">${T.unsynced(unsynced.join(T.listSep))}</p>`}
${failures.length === 0 ? html`<p class="lede ok">${T.noChatFailures}</p>` : html`<h2>${T.chatFailures}</h2><table class="table"><thead><tr><th>${T.kind}</th><th>${T.reasonLabel}</th><th class="num">${T.count}</th></tr></thead><tbody>${join(failures)}</tbody></table>`}`;
}

const joinWith = (items: readonly Html[], separator: string): Html => join(items.flatMap((item, i) => (i === 0 ? [item] : [html`${separator}`, item])));

export const chatsPlugin: Plugin = {
  id: "chats",
  get title() {
    return T.chats;
  },
  nav: ICON,
  schema: CHATS_SCHEMA,
  tables: CHATS_TABLES,
  index: indexChats,
  hit,
  coverage,
  routes: [
    { path: "/chats", handle: (ctx) => ({ kind: "page", title: T.chats, nav: "chats", body: html`<div class="split home">${chatList(ctx, undefined)}${emptyPane("chat", T.chatPick)}</div>` }) },
    { path: "/chats/:chat", handle: (ctx, params) => timelinePage(ctx, params.chat ?? "") },
    { path: "/chats/:chat/window", handle: (ctx, params) => windowFragment(ctx, params.chat ?? "") },
    {
      path: "/chats/:chat/threads/:thread",
      handle: (ctx, params) => ({ kind: "fragment", body: threadPanel(ctx, params.chat ?? "", params.thread ?? "") }),
    },
    {
      path: "/chats/:chat/media/:key",
      handle: (ctx, params) => {
        const row = sql(ctx.db).media.get(params.chat ?? "", params.key ?? "");
        return row === undefined ? notFound : { kind: "file", path: `chats/${params.chat ?? ""}/media/${str(row.name)}` };
      },
    },
  ],
};
