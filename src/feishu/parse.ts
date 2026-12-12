// Feishu API payloads (the `data` of a lark-cli envelope, or a stored raw item)
// parsed into larkive's shapes. Anything that does not fit throws ShapeError.
import { isObject } from "../json.ts";
import {
  isChatId,
  isMessageId,
  isThreadId,
  type Account,
  type Chat,
  type Message,
  type MessageLike,
  type Page,
  type RawItem,
} from "../types.ts";

export class ShapeError extends Error {}

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

function parseMs(value: unknown): number | undefined {
  const ms = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

function optionalId<T>(raw: RawItem, field: string, isId: (value: unknown) => value is T): T | undefined {
  const value = optionalString(raw[field]);
  if (value === undefined) return undefined;
  if (!isId(value)) throw new ShapeError(`${field} ${JSON.stringify(value)} is not a valid id`);
  return value;
}

export function parseMessageLike(raw: unknown): MessageLike & { readonly raw: RawItem } {
  if (!isObject(raw)) throw new ShapeError("message item is not an object");
  const id = raw.message_id;
  if (!isMessageId(id)) throw new ShapeError(`message_id ${JSON.stringify(id)} is missing or not a valid id`);
  return {
    id,
    msgType: optionalString(raw.msg_type) ?? "",
    content: isObject(raw.body) ? optionalString(raw.body.content) : undefined,
    upperMessageId: optionalId(raw, "upper_message_id", isMessageId),
    raw,
  };
}

export function parseMessage(raw: unknown): Message {
  const base = parseMessageLike(raw);
  const createTimeMs = parseMs(base.raw.create_time);
  if (createTimeMs === undefined) {
    throw new ShapeError(`message ${base.id} has no valid create_time`);
  }
  return { ...base, createTimeMs, threadId: optionalId(base.raw, "thread_id", isThreadId) };
}

export function parseChat(raw: unknown): Chat {
  if (!isObject(raw)) throw new ShapeError("chat item is not an object");
  if (!isChatId(raw.chat_id)) throw new ShapeError(`chat_id ${JSON.stringify(raw.chat_id)} is missing or not a valid id`);
  return { id: raw.chat_id, name: optionalString(raw.name), raw };
}

// One page of a list endpoint: { items?, has_more, page_token? }. Drive
// lists name the array "files" and the token next_page_token.
export function parsePage<T>(data: unknown, parseItem: (raw: unknown) => T, itemsKey = "items"): Page<T> {
  if (!isObject(data)) throw new ShapeError("list response data is not an object");
  const items = data[itemsKey] ?? [];
  if (!Array.isArray(items)) throw new ShapeError(`list response ${itemsKey} is not an array`);
  const parsed = items.map(parseItem);
  if (data.has_more !== true) return { items: parsed, hasMore: false };
  const pageToken = optionalString(data.page_token) ?? optionalString(data.next_page_token);
  if (pageToken === undefined) throw new ShapeError("list response has has_more=true but no page_token");
  return { items: parsed, hasMore: true, pageToken };
}

// GET /im/v1/messages/<merge_forward id>: the container and its sub-items, flat.
export function parseMergedItems(data: unknown): readonly MessageLike[] {
  if (!isObject(data) || !Array.isArray(data.items)) throw new ShapeError("merged forward response has no items array");
  return data.items.map(parseMessageLike);
}

export function parseAccount(data: unknown): Account {
  if (!isObject(data) || optionalString(data.open_id) === undefined) {
    throw new ShapeError("user_info response has no open_id");
  }
  return {
    open_id: String(data.open_id),
    union_id: optionalString(data.union_id),
    tenant_key: optionalString(data.tenant_key),
  };
}
