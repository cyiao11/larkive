// One message, rendered the way Feishu shows it, by msg_type. Pure: every
// lookup into the index goes through MessageLookup, so tests drive it with
// plain maps.
import type { RawItem } from "../../../types.ts";
import { avatar, dayKey, formatClock, formatDateTime, formatDay, formatDuration, formatOffset, formatStamp, type AvatarKind } from "../../format.ts";
import { html, join, type Html } from "../../html.ts";
import { icon } from "../../icons.ts";
import { T } from "../../text.ts";
import { link, renderRawCard, renderSimpleCard } from "./card.ts";
import { arr, contentOf, isRecalled, mentionsOf, MENTION_KEY, messageText, obj, postBody, str, systemText, type Obj } from "./content.ts";
import { systemTemplate } from "./system.ts";

export interface MessageLookup {
  readonly chatId: string;
  readonly ownerId: string | undefined;
  personName(openId: string): string | undefined;
  appName(appId: string): string | undefined;
  // The URL of a downloaded resource, or undefined when it is not in the archive.
  mediaUrl(key: string): string | undefined;
  // Why a resource could not be backed up, when backup recorded it.
  failure(key: string): string | undefined;
  card(messageId: string): unknown;
  merged(messageId: string): readonly RawItem[] | undefined;
  // A thread's reply count and its latest replies, newest first.
  thread(threadId: string): { readonly count: number; readonly latest: readonly RawItem[] };
  // How many timeline messages the chat has on the local day ms falls in.
  dayCount(ms: number): number;
  message(messageId: string): RawItem | undefined;
  chatName(chatId: string): string | undefined;
}

export const avatarKind = (sender: { id: string; kind: string }, lookup: MessageLookup): AvatarKind =>
  sender.id !== "" && sender.id === lookup.ownerId ? "me" : sender.kind === "app" ? "bot" : "person";

export function senderOf(item: RawItem, lookup: MessageLookup): { id: string; name: string; kind: string } {
  const sender = obj(item.sender);
  const id = str(sender.id);
  const kind = str(sender.sender_type);
  if (kind === "app") return { id, kind, name: lookup.appName(id) ?? (str(sender.sender_name) || T.bot) };
  if (kind === "user") return { id, kind, name: lookup.personName(id) ?? (str(sender.sender_name) || T.unknownPerson) };
  return { id, kind, name: kind === "anonymous" ? T.anonymous : "" };
}

const URL_PATTERN = /https?:\/\/[^\s<>"'，。；、）)]+/g;

// Plain text with links and @mentions.
function richText(text: string, item: RawItem): Html {
  const mentions = mentionsOf(item);
  const parts: Html[] = [];
  let cursor = 0;
  for (const match of text.matchAll(new RegExp(`${URL_PATTERN.source}|${MENTION_KEY.source}`, "g"))) {
    const at = match.index ?? 0;
    parts.push(html`${text.slice(cursor, at)}`);
    const token = match[0];
    if (token.startsWith("@")) {
      const name = token === "@_all" ? T.everyone : (mentions.get(token)?.name ?? token.slice(1));
      parts.push(html`<span class="at">@${name}</span>`);
    } else {
      parts.push(link(token, token));
    }
    cursor = at + token.length;
  }
  parts.push(html`${text.slice(cursor)}`);
  return join(parts);
}

function image(key: string, lookup: MessageLookup, extra = ""): Html {
  const url = lookup.mediaUrl(key);
  if (url === undefined) return missing(T.image, lookup.failure(key));
  return html`<a class="img${extra}" href="${url}" target="_blank"><img src="${url}" loading="lazy" alt="${T.image}"></a>`;
}

const missing = (what: string, why: string | undefined): Html =>
  html`<span class="missing" title="${why ?? ""}">${T.notBackedUp(what)}${why === undefined ? "" : html`<small>${why}</small>`}</span>`;

function postElement(element: Obj, item: RawItem, lookup: MessageLookup): Html {
  switch (element.tag) {
    case "text": {
      const styles = arr(element.style).map(str);
      let out = richText(str(element.text), item);
      if (styles.includes("bold")) out = html`<b>${out}</b>`;
      if (styles.includes("italic")) out = html`<i>${out}</i>`;
      if (styles.includes("underline")) out = html`<u>${out}</u>`;
      if (styles.includes("lineThrough")) out = html`<s>${out}</s>`;
      return out;
    }
    case "a":
      return link(str(element.href), str(element.text) || str(element.href));
    case "at":
      return html`<span class="at">@${str(element.user_name) || lookup.personName(str(element.user_id)) || ""}</span>`;
    case "img":
      return image(str(element.image_key), lookup, " inline");
    case "media":
      return video(str(element.file_key), str(element.image_key), lookup);
    case "emotion":
      return html`<span class="emoji">${T.emoji(str(element.emoji_type))}</span>`;
    case "code_block":
      return html`<pre><code>${str(element.text)}</code></pre>`;
    case "hr":
      return html`<hr>`;
    default:
      return html`${str(element.text)}`;
  }
}

const paragraphs = (rows: unknown, item: RawItem, lookup: MessageLookup): Html =>
  join(
    arr(rows).map((row) => html`<p>${join((Array.isArray(row) ? row : [row]).map((e) => postElement(obj(e), item, lookup)))}</p>`),
  );

function video(fileKey: string, coverKey: string, lookup: MessageLookup): Html {
  const url = lookup.mediaUrl(fileKey);
  const cover = coverKey === "" ? undefined : lookup.mediaUrl(coverKey);
  if (url !== undefined) return html`<video controls preload="none" src="${url}"${cover === undefined ? "" : html` poster="${cover}"`}></video>`;
  return html`<span class="video-missing">${cover === undefined ? "" : html`<img src="${cover}" loading="lazy" alt="">`}${missing(T.video, lookup.failure(fileKey))}</span>`;
}

// The extension a file card shows in its icon: "PDF", "XLSX".
const extOf = (name: string): string => /\.([A-Za-z0-9]{1,4})$/.exec(name)?.[1]?.toUpperCase() ?? "";

function fileCard(content: Obj, lookup: MessageLookup, folder: boolean): Html {
  const name = str(content.file_name) || T.file;
  const url = folder ? undefined : lookup.mediaUrl(str(content.file_key));
  const glyph = folder ? html`<span class="file-icon folder">${icon("folder")}</span>` : html`<span class="file-icon">${extOf(name)}</span>`;
  const body = html`${glyph}<span class="file-name">${name}</span>`;
  if (url !== undefined) return html`<a class="file" href="${url}" download="${name}">${body}<span class="meta"><span>${T.archivedLocally}</span><span>${T.download}</span></span></a>`;
  return html`<span class="file">${body}${folder ? html`<span class="meta"><span>${T.folderNotDownloadable}</span></span>` : missing(T.file, lookup.failure(str(content.file_key)))}</span>`;
}

const chip = (label: string, body: Html | string): Html => html`<div class="chip-card"><span class="chip-label">${label}</span>${body}</div>`;

const msTime = (value: unknown): string => {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? formatDateTime(ms) : "";
};

function mergedForward(item: RawItem, lookup: MessageLookup, depth: number): Html {
  const id = str(item.message_id);
  const items = lookup.merged(id);
  if (items === undefined) return missing(T.mergedForward, lookup.failure(id));
  return mergedTree(id, items, lookup, depth);
}

// The merged-forward response lists sub-items flat; upper_message_id links
// each to the merge_forward it sits in. The response also carries the forward
// it answered for, and a sub-item of an older response carries no
// upper_message_id at all, so only the response's own root (`rootId`) adopts
// those: a nested forward that adopted them would hold its own ancestor and
// nest for ever.
function mergedTree(containerId: string, items: readonly RawItem[], lookup: MessageLookup, depth: number, rootId: string = containerId): Html {
  const children = items.filter((sub) => {
    if (str(sub.message_id) === rootId) return false;
    const upper = str(sub.upper_message_id);
    return upper === containerId || (upper === "" && containerId === rootId);
  });
  const preview = children.slice(0, 4).map((sub) => {
    const name = senderOf(sub, lookup).name;
    const text = messageText(sub) || T.placeholder(str(sub.msg_type));
    return html`<div class="merged-line">${name === "" ? "" : `${name}${T.colon}`}${text.slice(0, 60)}</div>`;
  });
  const body = children.map((sub) => {
    const sender = senderOf(sub, lookup);
    const time = Number(sub.create_time);
    const inner =
      str(sub.msg_type) === "merge_forward" && depth < 4
        ? mergedTree(str(sub.message_id), items, lookup, depth + 1, rootId)
        : renderContent(sub, lookup, depth + 1);
    return html`<div class="merged-item" id="m-${str(sub.message_id)}"><div class="msg-head"><span class="name">${sender.name}</span><time>${Number.isFinite(time) ? formatDateTime(time) : ""}</time></div>${inner}</div>`;
  });
  return html`<details class="merged"><summary><span class="chip-label">${T.mergedForward}</span>${join(preview)}<span class="merged-count">${T.mergedCount(children.length)}</span></summary><div class="merged-body">${join(body)}</div></details>`;
}

type Renderer = (content: Obj, item: RawItem, lookup: MessageLookup, depth: number) => Html;

// msg_type -> body. A type not listed renders as a labelled placeholder with
// whatever text it carries.
const RENDERERS: ReadonlyMap<string, Renderer> = new Map<string, Renderer>([
  ["text", (c, item) => html`<div class="text">${richText(str(c.text), item)}</div>`],
  [
    "post",
    (c, item, lookup) => {
      const body = postBody(c);
      const title = str(body.title);
      return html`<div class="post">${title === "" ? "" : html`<div class="post-title">${title}</div>`}${paragraphs(body.content, item, lookup)}</div>`;
    },
  ],
  ["image", (c, _item, lookup) => image(str(c.image_key), lookup)],
  ["file", (c, _item, lookup) => fileCard(c, lookup, false)],
  ["folder", (c, _item, lookup) => fileCard(c, lookup, true)],
  [
    "audio",
    (c, _item, lookup) => {
      const url = lookup.mediaUrl(str(c.file_key));
      const length = Number(c.duration) > 0 ? formatDuration(Number(c.duration)) : "";
      if (url === undefined) return missing(T.voice, lookup.failure(str(c.file_key)));
      // static/app.js swaps the native controls for the play button and track.
      return html`<div class="voice"><audio controls preload="none" src="${url}"></audio><button type="button" class="voice-play" aria-label="${T.play}" hidden>${icon("play")}${icon("pause")}</button><span class="voice-track" hidden><i></i></span><time>${Number(c.duration) > 0 ? formatOffset(Number(c.duration)) : length}</time></div>`;
    },
  ],
  ["media", (c, _item, lookup) => html`${video(str(c.file_key), str(c.image_key), lookup)}${str(c.file_name) === "" ? "" : html`<small class="caption">${str(c.file_name)}</small>`}`],
  ["sticker", () => html`<span class="sticker">${T.sticker}</span>`],
  ["merge_forward", (_c, item, lookup, depth) => mergedForward(item, lookup, depth)],
  [
    "interactive",
    (c, item, lookup) => {
      const raw = lookup.card(str(item.message_id));
      return raw === undefined ? renderSimpleCard(c, (element) => postElement(element, item, lookup)) : renderRawCard(raw);
    },
  ],
  // The archive keeps the template the API sent; the Chinese UI says it in Chinese.
  ["system", (c) => html`${systemText({ ...c, template: systemTemplate(str(c.template)) })}`],
  [
    "todo",
    (c, item, lookup) => {
      const summary = obj(c.summary);
      const due = msTime(c.due_time);
      return chip(T.todo, html`<div>${str(summary.title)}${paragraphs(summary.content, item, lookup)}</div>${due === "" ? "" : html`<small>${T.due(due)}</small>`}`);
    },
  ],
  [
    "share_chat",
    (c, _item, lookup) => {
      const id = str(c.chat_id);
      const name = lookup.chatName(id);
      return chip(T.sharedChat, name === undefined ? html`${T.unknownChat}` : html`<a href="/chats/${id}">${name}</a>`);
    },
  ],
  ["share_user", (c, _item, lookup) => chip(T.sharedUser, lookup.personName(str(c.user_id)) ?? T.unknownPerson)],
  [
    "video_chat",
    (c) => {
      const start = Number(c.start_time);
      const end = Number(c.end_time);
      const length = end > start ? ` · ${formatDuration(end - start)}` : "";
      return chip(T.videoChat, html`<div>${str(c.topic)}</div><small>${msTime(c.start_time)}${length}</small>`);
    },
  ],
  ["calendar", (c) => chip(T.calendar, html`<div>${str(c.summary)}</div><small>${msTime(c.start_time)} – ${msTime(c.end_time)}</small>`)],
  [
    "share_calendar_event",
    (c) => chip(T.calendar, html`<div>${str(c.summary)}</div><small>${msTime(c.start_time)} – ${msTime(c.end_time)}</small>`),
  ],
  ["location", (c) => chip(T.location, html`<div>${str(c.name)}</div>`)],
  ["vote", (c) => chip(T.vote, html`<div>${str(c.topic)}</div><ul>${join(arr(c.options).map((o) => html`<li>${str(o)}</li>`))}</ul>`)],
  ["hongbao", () => html`<span class="sticker">${T.hongbao}</span>`],
]);

// The body of a message, without sender or time.
export function renderContent(item: RawItem, lookup: MessageLookup, depth = 0): Html {
  if (isRecalled(item)) return html`<span class="recalled">${T.recalled}</span>`;
  const type = str(item.msg_type);
  const content = contentOf(item);
  const render = RENDERERS.get(type);
  if (render !== undefined && content !== undefined) return render(content, item, lookup, depth);
  if (type === "merge_forward") return mergedForward(item, lookup, depth);
  const text = content === undefined ? "" : leafText(content);
  return html`<span class="unsupported">${T.placeholder(type)}${text === "" ? "" : html` ${text}`}</span>`;
}

// Every string in an unknown content object, for graceful degradation.
function leafText(content: Obj): string {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (typeof value === "string" && !/^[a-z]+_[\w-]{8,}$/.test(value)) out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(content);
  return out.join(" ").slice(0, 200);
}

export interface TimelineOptions {
  // The message the view was opened at.
  readonly anchor?: string | undefined;
  // The thread showing in the side panel.
  readonly openThread?: string | undefined;
}

const GROUP_GAP_MS = 5 * 60_000;

// Messages in time order, with day separators and Feishu-style grouping of
// consecutive messages from one sender. previous is the message just before
// the first one (or undefined), so separately loaded pages join seamlessly.
export function renderTimeline(items: readonly RawItem[], previous: RawItem | undefined, lookup: MessageLookup, options: TimelineOptions = {}): Html {
  const out: Html[] = [];
  let prev = previous;
  for (const item of items) {
    const time = Number(item.create_time);
    const newDay = prev === undefined || dayKey(Number(prev.create_time)) !== dayKey(time);
    if (newDay) out.push(html`<div class="day"><b>${formatDay(time)}</b><span>${T.dayCount(lookup.dayCount(time))}</span></div>`);
    const grouped =
      !newDay &&
      prev !== undefined &&
      str(prev.msg_type) !== "system" &&
      str(obj(prev.sender).id) === str(obj(item.sender).id) &&
      time - Number(prev.create_time) < GROUP_GAP_MS;
    out.push(renderMessage(item, lookup, { grouped, anchor: options.anchor, openThread: options.openThread }));
    prev = item;
  }
  return join(out);
}

export function renderMessage(
  item: RawItem,
  lookup: MessageLookup,
  // inThread: shown in the thread panel, without its own thread link. copy:
  // a second rendering of a message already on the page, so it has no id.
  options: { grouped?: boolean; anchor?: string | undefined; openThread?: string | undefined; inThread?: boolean; copy?: boolean } = {},
): Html {
  const id = str(item.message_id);
  const time = Number(item.create_time);
  const attrs = options.copy === true ? html`` : html`id="m-${id}" data-id="${id}" data-t="${String(time)}"`;
  if (str(item.msg_type) === "system") return html`<div class="sys" ${attrs}><span>${renderContent(item, lookup)}</span></div>`;
  const sender = senderOf(item, lookup);
  const kind = avatarKind(sender, lookup);
  const own = kind === "me";
  const classes = ["msg", own ? "own" : "", options.grouped === true ? "grouped" : "", options.anchor === id ? "anchor" : ""].filter(Boolean).join(" ");
  const parentId = str(item.parent_id);
  const parent = parentId !== "" && typeof item.thread_id !== "string" ? lookup.message(parentId) : undefined;
  const quote =
    parent === undefined
      ? ""
      : html`<a class="quote" href="?m=${parentId}">${T.replyTo(senderOf(parent, lookup).name)}${(messageText(parent) || T.placeholder(str(parent.msg_type))).slice(0, 80)}</a>`;
  const threadId = typeof item.thread_id === "string" && options.inThread !== true ? item.thread_id : undefined;
  const thread = threadId === undefined ? "" : threadLink(item, threadId, lookup, options.openThread === threadId);
  return html`<div class="${classes}" ${attrs}>${avatar(sender.name, kind)}<div class="msg-main"><div class="msg-head"><span class="name">${sender.name}</span><time title="${formatDateTime(time)}">${formatClock(time)}</time>${item.updated === true && !isRecalled(item) ? html`<span class="edited">${T.edited}</span>` : ""}</div>${quote}<div class="bubble t-${str(item.msg_type)}">${renderContent(item, lookup)}</div>${thread}</div></div>`;
}

// Under a thread's root: who replied, how many replies, and when the last one
// came. It opens the thread in the side panel (static/app.js), or reloads
// the page with the panel open.
function threadLink(root: RawItem, threadId: string, lookup: MessageLookup, open: boolean): Html {
  const info = lookup.thread(threadId);
  if (info.count === 0) return html``;
  const faces: Html[] = [];
  const seen = new Set<string>();
  for (const reply of info.latest) {
    const sender = senderOf(reply, lookup);
    const key = sender.id || sender.name;
    if (seen.has(key) || faces.length === 5) continue;
    seen.add(key);
    faces.push(avatar(sender.name, avatarKind(sender, lookup), true));
  }
  const last = Number(info.latest[0]?.create_time);
  const when = dayKey(last) === dayKey(Number(root.create_time)) ? formatClock(last) : formatStamp(last);
  return html`<a class="thread-link" href="/chats/${lookup.chatId}?m=${str(root.message_id)}&amp;thread=${threadId}" data-thread="/chats/${lookup.chatId}/threads/${threadId}" aria-expanded="${open ? "true" : "false"}"><span class="faces">${join(faces)}</span><b>${T.replies(info.count)}</b><span>${T.lastReply(when)}</span></a>`;
}

// The side panel's content: the root message, then every reply.
export function renderThreadPanel(root: RawItem | undefined, replies: readonly RawItem[], lookup: MessageLookup, anchor?: string): Html {
  const close = root === undefined ? `/chats/${lookup.chatId}` : `/chats/${lookup.chatId}?m=${str(root.message_id)}`;
  return html`<header class="pane-head">${icon("thread")}<h1>${T.thread}</h1><div class="meta"><span>${T.replies(replies.length)}</span></div><a class="iconbtn thread-close" href="${close}" aria-label="${T.close}" title="${T.close}">${icon("x")}</a></header><div class="thread-body">${root === undefined ? "" : html`<div class="thread-root">${renderMessage(root, lookup, { inThread: true, copy: true })}</div>`}<div class="replies-label">${T.replies(replies.length)}</div>${renderThreadReplies(replies, lookup, anchor)}</div>`;
}

export function renderThreadReplies(replies: readonly RawItem[], lookup: MessageLookup, anchor?: string): Html {
  let prev: RawItem | undefined;
  return join(
    replies.map((reply) => {
      const grouped =
        prev !== undefined && str(obj(prev.sender).id) === str(obj(reply.sender).id) && Number(reply.create_time) - Number(prev.create_time) < GROUP_GAP_MS;
      prev = reply;
      return renderMessage(reply, lookup, { grouped, anchor, inThread: true });
    }),
  );
}
