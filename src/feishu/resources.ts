// Pure: no IO. Mirrors lark-cli's own shortcuts/im/convert_lib/resource_extract.go.
import { isObject } from "../json.ts";
import { isResourceKey, type MessageId, type MessageLike, type ResourceRef, type ResourceType } from "../types.ts";

// parent message id -> its sub-items, for one merge_forward container.
export type MergeChildren = ReadonlyMap<MessageId, readonly MessageLike[]>;

type Content = { readonly [key: string]: unknown };

// The merged-forward response lists every sub-item flat. A sub-item names its
// parent in upper_message_id; one without it belongs to the container. The
// container may list itself, and is skipped.
export function buildMergeChildren(containerId: MessageId, items: readonly MessageLike[]): MergeChildren {
  const children = new Map<MessageId, MessageLike[]>();
  for (const item of items) {
    if (item.id === containerId && item.upperMessageId === undefined) continue;
    const parent = item.upperMessageId ?? containerId;
    children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  return children;
}

const keyRef = (key: unknown, owner: MessageId, type: ResourceType): ResourceRef[] =>
  isResourceKey(key) ? [{ ownerMessageId: owner, key, type }] : [];

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

// A post body is either { title, content } or wrapped in a locale key.
function postBody(content: Content): Content | undefined {
  if ("content" in content || "title" in content) return content;
  for (const locale of ["zh_cn", "en_us", "ja_jp", ...Object.keys(content).sort()]) {
    const body = content[locale];
    if (isObject(body)) return body;
  }
  return undefined;
}

function postRefs(content: Content, owner: MessageId): ResourceRef[] {
  // Attachment zone: folders cannot be downloaded through the resource endpoint.
  const attachments = asArray(content.files).flatMap((file) =>
    isObject(file) && file.is_folder !== true ? keyRef(file.file_key, owner, "file") : [],
  );
  const inline = asArray(postBody(content)?.content).flatMap((paragraph) =>
    asArray(paragraph).flatMap((element) => {
      if (!isObject(element)) return [];
      if (element.tag === "img") return keyRef(element.image_key, owner, "image");
      if (element.tag === "media") return keyRef(element.file_key, owner, "file");
      return [];
    }),
  );
  return [...attachments, ...inline];
}

const fileKeyRef = (content: Content, owner: MessageId): ResourceRef[] => keyRef(content.file_key, owner, "file");

// msg_type -> resources. A type not listed (sticker, text, ...) carries none.
const LEAF_RESOURCES: ReadonlyMap<string, (content: Content, owner: MessageId) => ResourceRef[]> = new Map([
  ["image", (content: Content, owner: MessageId) => keyRef(content.image_key, owner, "image")],
  ["file", fileKeyRef],
  ["audio", fileKeyRef],
  ["media", fileKeyRef],
  ["video", fileKeyRef],
  ["post", postRefs],
]);

// Whether a message of this type can carry a resource directly. Lets callers
// drop the content of everything else before holding many messages in memory.
export const carriesResources = (msgType: string): boolean => LEAF_RESOURCES.has(msgType);

function parseContent(content: string | undefined): Content | undefined {
  if (content === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(content);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function leafRefs(message: MessageLike, owner: MessageId): ResourceRef[] {
  const extract = LEAF_RESOURCES.get(message.msgType);
  const content = parseContent(message.content);
  return extract === undefined || content === undefined ? [] : extract(content, owner);
}

// Everything under a merge_forward downloads through the top-level container
// (owner); nested merge_forwards are expanded once each, which breaks cycles.
function mergedRefs(owner: MessageId, lookupId: MessageId, children: MergeChildren, visited: Set<MessageId>): ResourceRef[] {
  if (visited.has(lookupId)) return [];
  visited.add(lookupId);
  return (children.get(lookupId) ?? []).flatMap((sub) =>
    sub.msgType === "merge_forward" ? mergedRefs(owner, sub.id, children, visited) : leafRefs(sub, owner),
  );
}

// mergedChildren returns the sub-item tree of a top-level merge_forward, or
// undefined while merged/<id>.json is not on disk yet.
export function extractResourceRefs(
  message: MessageLike,
  mergedChildren: (containerId: MessageId) => MergeChildren | undefined,
): ResourceRef[] {
  if (message.msgType !== "merge_forward") return leafRefs(message, message.id);
  const children = mergedChildren(message.id);
  return children === undefined ? [] : mergedRefs(message.id, message.id, children, new Set());
}
