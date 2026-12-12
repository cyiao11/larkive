import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMessage, parseMessageLike } from "../src/feishu/parse.ts";
import { buildMergeChildren, extractResourceRefs, type MergeChildren } from "../src/feishu/resources.ts";
import type { MessageId, MessageLike } from "../src/types.ts";
import { demoMessage } from "./helpers.ts";

const message = (msgType: string, content: unknown, id = "om_demo_top") =>
  parseMessage(demoMessage({ id, createTime: 1704067200000, msgType, content }));
const sub = (id: string, msgType: string, content: unknown, upperMessageId?: string): MessageLike =>
  parseMessageLike(demoMessage({ id, createTime: 1704067200000, msgType, content, ...(upperMessageId ? { upperMessageId } : {}) }));
const noMerged = (): undefined => undefined;
const refs = (m: MessageLike, merged: (id: MessageId) => MergeChildren | undefined = noMerged) =>
  extractResourceRefs(m, merged).map((ref) => `${ref.type}:${ref.key}@${ref.ownerMessageId}`);

test("image: image_key, downloaded as image", () => {
  assert.deepEqual(refs(message("image", { image_key: "img_v3_demo_cat" })), ["image:img_v3_demo_cat@om_demo_top"]);
});

for (const msgType of ["file", "audio", "media", "video"]) {
  test(`${msgType}: file_key, downloaded as file`, () => {
    assert.deepEqual(
      refs(message(msgType, { file_key: "file_v3_demo_x", image_key: "img_v3_demo_cover", file_name: "x.bin" })),
      ["file:file_v3_demo_x@om_demo_top"],
    );
  });
}

test("post: inline img and media, plus non-folder attachments", () => {
  const post = {
    title: "demo",
    content: [
      [{ tag: "text", text: "hi" }, { tag: "img", image_key: "img_v3_demo_inline" }],
      [{ tag: "media", file_key: "file_v3_demo_clip", image_key: "img_v3_demo_clip_cover" }],
    ],
    files: [
      { file_key: "file_v3_demo_doc", file_name: "doc.pdf" },
      { file_key: "file_v3_demo_folder", file_name: "folder", is_folder: true },
    ],
  };
  assert.deepEqual(refs(message("post", post)), [
    "file:file_v3_demo_doc@om_demo_top",
    "image:img_v3_demo_inline@om_demo_top",
    "file:file_v3_demo_clip@om_demo_top",
  ]);
});

test("post: locale-wrapped body is unwrapped", () => {
  const post = { zh_cn: { title: "demo", content: [[{ tag: "img", image_key: "img_v3_demo_zh" }]] } };
  assert.deepEqual(refs(message("post", post)), ["image:img_v3_demo_zh@om_demo_top"]);
});

test("merge_forward: sub-items recurse and download through the top-level container", () => {
  const top = message("merge_forward", { content: "Merged and Forwarded Message" }, "om_demo_mf");
  const items = [
    sub("om_demo_mf", "merge_forward", {}),
    sub("om_demo_s1", "image", { image_key: "img_v3_demo_s1" }),
    sub("om_demo_nested", "merge_forward", {}, "om_demo_mf"),
    sub("om_demo_n1", "file", { file_key: "file_v3_demo_n1" }, "om_demo_nested"),
    sub("om_demo_n2", "post", { title: "", content: [[{ tag: "img", image_key: "img_v3_demo_n2" }]] }, "om_demo_nested"),
    sub("om_demo_s2", "sticker", { file_key: "file_v3_demo_sticker" }, "om_demo_mf"),
  ];
  const children = buildMergeChildren(top.id, items);
  assert.deepEqual(refs(top, (id) => (id === top.id ? children : undefined)), [
    "image:img_v3_demo_s1@om_demo_mf",
    "file:file_v3_demo_n1@om_demo_mf",
    "image:img_v3_demo_n2@om_demo_mf",
  ]);
  // Not fetched yet: nothing to extract, and nothing invented.
  assert.deepEqual(refs(top), []);
});

test("merge_forward: a cycle between nested forwards terminates", () => {
  const top = message("merge_forward", {}, "om_demo_mf");
  const items = [
    sub("om_demo_a", "merge_forward", {}, "om_demo_mf"),
    sub("om_demo_b", "merge_forward", {}, "om_demo_a"),
    sub("om_demo_a", "merge_forward", {}, "om_demo_b"),
    sub("om_demo_mf", "merge_forward", {}, "om_demo_b"),
    sub("om_demo_leaf", "image", { image_key: "img_v3_demo_leaf" }, "om_demo_b"),
  ];
  const children = buildMergeChildren(top.id, items);
  assert.deepEqual(refs(top, () => children), ["image:img_v3_demo_leaf@om_demo_mf"]);
});

test("sticker: nothing to download", () => {
  assert.deepEqual(refs(message("sticker", { file_key: "file_v3_demo_sticker" })), []);
});

test("other types and unusable content carry nothing", () => {
  assert.deepEqual(refs(message("text", { text: "img_v3_demo_not_a_ref" })), []);
  assert.deepEqual(refs(message("interactive", { elements: [] })), []);
  assert.deepEqual(refs(message("image", "not an object")), []);
  assert.deepEqual(refs(message("image", { image_key: "../escape" })), []);
});
