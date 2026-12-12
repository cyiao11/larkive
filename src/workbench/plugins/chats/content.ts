// Reading raw message items: the parsed body, mentions, and the plain text a
// message contributes to search and previews. Pure; no IO.
import { isObject } from "../../../json.ts";
import type { RawItem } from "../../../types.ts";

export type Obj = { readonly [key: string]: unknown };

export const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const arr = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
export const obj = (value: unknown): Obj => (isObject(value) ? value : {});

// body.content is a JSON string per msg_type; recalled messages carry a plain
// sentence instead. Anything unparseable comes back as undefined.
export function contentOf(item: RawItem): Obj | undefined {
  const text = obj(item.body).content;
  if (typeof text !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export const isRecalled = (item: RawItem): boolean => item.deleted === true;

// "@_user_1" -> mention, from the item's mentions list.
export function mentionsOf(item: RawItem): ReadonlyMap<string, { readonly id: string; readonly name: string }> {
  const map = new Map<string, { id: string; name: string }>();
  for (const mention of arr(item.mentions)) {
    const m = obj(mention);
    if (typeof m.key === "string") map.set(m.key, { id: str(m.id), name: str(m.name) });
  }
  return map;
}

export const MENTION_KEY = /@_user_\d+|@_all/g;

export function withMentionNames(text: string, item: RawItem): string {
  const mentions = mentionsOf(item);
  return text.replace(MENTION_KEY, (key) => (key === "@_all" ? "@所有人" : `@${mentions.get(key)?.name ?? key.slice(1)}`));
}

// A post body is { title, content } or wrapped in a locale key.
export function postBody(content: Obj): Obj {
  if ("content" in content || "title" in content) return content;
  for (const locale of ["zh_cn", "en_us", "ja_jp", ...Object.keys(content).sort()]) {
    if (isObject(content[locale])) return content[locale];
  }
  return {};
}

// Paragraph elements of post and simplified card content.
export function inlineText(element: Obj): string {
  switch (element.tag) {
    case "text":
    case "a":
    case "code_block":
    case "md":
    case "button":
      return str(element.text);
    case "at":
      return element.user_name !== undefined ? `@${str(element.user_name)}` : "";
    case "note":
      return arr(element.elements).map((e) => inlineText(obj(e))).join(" ");
    default:
      return str(element.text);
  }
}

const paragraphsText = (paragraphs: unknown): string =>
  arr(paragraphs)
    .map((paragraph) => (Array.isArray(paragraph) ? paragraph : [paragraph]).map((e) => inlineText(obj(e))).join(""))
    .filter((line) => line !== "")
    .join("\n");

// The text of a raw card (cards.jsonl json_card): every content string, in order.
export function cardText(card: unknown): string {
  const out: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (isObject(value)) {
      const property = obj(value.property);
      if (typeof property.content === "string" && property.content !== "") out.push(property.content);
      for (const [key, child] of Object.entries(value)) if (key !== "fallback" && typeof child === "object") walk(child);
    }
  };
  walk(card);
  return out.join(" ");
}

export function systemText(content: Obj): string {
  const names = (value: unknown): string => arr(value).map(str).join("、");
  return str(content.template).replace(/\{\{?(\w+)\}?\}/g, (_, key: string) => {
    const value = content[key];
    return Array.isArray(value) ? names(value) : str(value);
  });
}

// What a message contributes to search, by msg_type. Merged-forward
// sub-items are searchable on their own rows; a merge_forward itself has none.
const TEXT: ReadonlyMap<string, (content: Obj, item: RawItem) => string> = new Map([
  ["text", (c: Obj, item: RawItem) => withMentionNames(str(c.text), item)],
  ["post", (c: Obj) => [str(postBody(c).title), paragraphsText(postBody(c).content)].filter(Boolean).join("\n")],
  ["file", (c: Obj) => str(c.file_name)],
  ["folder", (c: Obj) => str(c.file_name)],
  ["media", (c: Obj) => str(c.file_name)],
  ["interactive", (c: Obj) => [str(c.title), paragraphsText(c.elements)].filter(Boolean).join("\n")],
  ["system", systemText],
  ["todo", (c: Obj) => [str(obj(c.summary).title), paragraphsText(obj(c.summary).content)].filter(Boolean).join("\n")],
  ["video_chat", (c: Obj) => str(c.topic)],
  ["calendar", (c: Obj) => str(c.summary)],
  ["share_calendar_event", (c: Obj) => str(c.summary)],
  ["vote", (c: Obj) => [str(c.topic), ...arr(c.options).map(str)].join("\n")],
  ["location", (c: Obj) => str(c.name)],
  ["hongbao", (c: Obj) => str(c.text)],
]);

export function messageText(item: RawItem): string {
  if (isRecalled(item)) return "";
  const content = contentOf(item);
  if (content === undefined) return "";
  const extract = TEXT.get(str(item.msg_type));
  return extract === undefined ? "" : extract(content, item);
}
