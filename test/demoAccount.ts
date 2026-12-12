// A synthetic account that touches every row of the resource table, a UTC
// month boundary, multi-page listings, threads, nested merged forwards,
// a resource only reachable through a second owner, and one that is gone.
import type { RawItem } from "../src/types.ts";
import { demoDocs, demoDocsExports } from "./fake/docs.ts";
import { demoExtras } from "./fake/extras.ts";
import { demoMinutes, demoMinutesExports } from "./fake/minutes.ts";
import { demoPeople } from "./fake/people.ts";
import type { FakeAccount, FakeResource } from "./fakeFeishu.ts";
import { demoMessage, type DemoMessage } from "./helpers.ts";

const T0 = Date.parse("2024-01-31T23:00:00.000Z");
const at = (minutes: number): number => T0 + minutes * 60_000;

export const GROUP = "oc_demo_group";
export const P2P = "oc_demo_p2p";
export const EMPTY = "oc_demo_empty";

const bytes = (...parts: Array<string | number[]>): Uint8Array =>
  Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));
const PNG = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "demo png");
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], "demo jpeg");
const PDF = bytes("%PDF-1.4 demo");
const OPUS = bytes("OggS", Array(24).fill(0), "OpusHead demo");
const MP4 = bytes([0, 0, 0, 0x18], "ftypisom demo");

const inGroup = (message: DemoMessage): RawItem => demoMessage({ chatId: GROUP, ...message });

// 120 plain messages straddling the Jan/Feb boundary: three pages of 50.
const filler = Array.from({ length: 120 }, (_, i) => inGroup({ id: `om_demo_text_${String(i).padStart(3, "0")}`, createTime: at(i) }));

const groupMessages: RawItem[] = [
  ...filler,
  inGroup({ id: "om_demo_image", createTime: at(200), msgType: "image", content: { image_key: "img_v3_demo_cat" } }),
  inGroup({ id: "om_demo_file", createTime: at(201), msgType: "file", content: { file_key: "file_v3_demo_report", file_name: "r.pdf" } }),
  inGroup({ id: "om_demo_audio", createTime: at(202), msgType: "audio", content: { file_key: "file_v3_demo_voice", duration: 3000 } }),
  inGroup({ id: "om_demo_media", createTime: at(203), msgType: "media", content: { file_key: "file_v3_demo_clip", image_key: "img_v3_demo_cover" } }),
  inGroup({ id: "om_demo_sticker", createTime: at(204), msgType: "sticker", content: { file_key: "file_v3_demo_sticker" } }),
  inGroup({
    id: "om_demo_post",
    createTime: at(205),
    msgType: "post",
    content: {
      title: "demo",
      content: [[{ tag: "img", image_key: "img_v3_demo_inline" }]],
      files: [
        { file_key: "file_v3_demo_gone", file_name: "gone.txt" },
        { file_key: "file_v3_demo_folder", file_name: "f", is_folder: true },
      ],
    },
  }),
  inGroup({ id: "om_demo_mf1", createTime: at(206), msgType: "merge_forward", content: { content: "Merged and Forwarded Message" } }),
  inGroup({ id: "om_demo_root", createTime: at(207), threadId: "omt_demo_t1", content: { text: "thread root" } }),
];

const threadReplies: RawItem[] = [
  groupMessages.at(-1) ?? {},
  inGroup({ id: "om_demo_reply1", createTime: at(208), threadId: "omt_demo_t1" }),
  inGroup({ id: "om_demo_reply2", createTime: at(209), threadId: "omt_demo_t1", msgType: "image", content: { image_key: "img_v3_demo_reply" } }),
  inGroup({ id: "om_demo_mf2", createTime: at(210), threadId: "omt_demo_t1", msgType: "merge_forward", content: {} }),
];

const p2pMessages: RawItem[] = [
  demoMessage({ chatId: P2P, id: "om_demo_p1", createTime: at(300) }),
  // Recalled original: its image is only reachable through the forward below.
  demoMessage({ chatId: P2P, id: "om_demo_recalled", createTime: at(301), msgType: "image", content: { image_key: "img_v3_demo_shared" } }),
  demoMessage({ chatId: P2P, id: "om_demo_forward", createTime: at(302), msgType: "image", content: { image_key: "img_v3_demo_shared" } }),
];

const sub = (message: DemoMessage): RawItem => demoMessage({ chatId: GROUP, ...message });

const resource = (owners: string[], data: Uint8Array, contentType?: string): FakeResource => ({
  bytes: data,
  owners,
  ...(contentType === undefined ? {} : { contentType }),
});

export function demoAccount(): FakeAccount {
  return {
    chats: [
      { chat_id: GROUP, chat_mode: "group", name: "Demo group" },
      { chat_id: P2P, chat_mode: "p2p", name: "Demo friend" },
      { chat_id: EMPTY, chat_mode: "group", name: "Demo empty" },
    ],
    messages: new Map([
      [GROUP, groupMessages],
      [P2P, p2pMessages],
      [EMPTY, []],
    ]),
    threads: new Map([["omt_demo_t1", threadReplies]]),
    merged: new Map([
      [
        "om_demo_mf1",
        [
          sub({ id: "om_demo_mf1", createTime: at(206), msgType: "merge_forward" }),
          sub({ id: "om_demo_s1", createTime: at(10), msgType: "image", content: { image_key: "img_v3_demo_s1" }, upperMessageId: "om_demo_mf1" }),
          sub({ id: "om_demo_nested", createTime: at(11), msgType: "merge_forward", upperMessageId: "om_demo_mf1" }),
          sub({ id: "om_demo_n1", createTime: at(12), msgType: "file", content: { file_key: "file_v3_demo_n1" }, upperMessageId: "om_demo_nested" }),
        ],
      ],
      ["om_demo_mf2", [sub({ id: "om_demo_t_s1", createTime: at(13), msgType: "audio", content: { file_key: "file_v3_demo_t_s1" } })]],
    ]),
    resources: new Map([
      ["img_v3_demo_cat", resource(["om_demo_image"], PNG, "image/png")],
      ["file_v3_demo_report", resource(["om_demo_file"], PDF, "application/octet-stream")],
      ["file_v3_demo_voice", resource(["om_demo_audio"], OPUS)],
      ["file_v3_demo_clip", resource(["om_demo_media"], MP4, "video/mp4")],
      ["img_v3_demo_inline", resource(["om_demo_post"], JPEG, "image/jpeg")],
      ["img_v3_demo_s1", resource(["om_demo_mf1"], PNG, "image/png")],
      ["file_v3_demo_n1", resource(["om_demo_mf1"], PDF)],
      ["img_v3_demo_reply", resource(["om_demo_reply2"], JPEG, "image/jpeg")],
      ["file_v3_demo_t_s1", resource(["om_demo_mf2"], OPUS)],
      ["img_v3_demo_shared", resource(["om_demo_forward"], PNG, "image/png")],
    ]),
    exports: new Map([...demoMinutesExports(), ...demoDocsExports()]),
    people: demoPeople(),
    minutes: demoMinutes(),
    docs: demoDocs(),
    extras: demoExtras(),
  };
}

// Media the demo account should end with on disk, and the one key that is gone.
export const EXPECTED_MEDIA = [
  "file_v3_demo_clip.mp4",
  "file_v3_demo_n1.pdf",
  "file_v3_demo_report.pdf",
  "file_v3_demo_t_s1.opus",
  "file_v3_demo_voice.opus",
  "img_v3_demo_cat.png",
  "img_v3_demo_inline.jpg",
  "img_v3_demo_reply.jpg",
  "img_v3_demo_s1.png",
];
export const GONE_KEY = "file_v3_demo_gone";
