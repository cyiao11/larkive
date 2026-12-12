import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { readChatState } from "./archive/chatState.ts";
import { entryPageHtml } from "./archive/entryPage.ts";
import { monthOf } from "./archive/messageStore.ts";
import type { Lang } from "./lang.ts";
import { isChatId, type FailureRecord } from "./types.ts";

export const DEMO = {
  ownerOpenId: "ou_demo_me",
  chats: {
    launch: "oc_demo_launch",
    p2p: "oc_demo_p2p_lilei",
    reading: "oc_demo_reading",
    eng: "oc_demo_eng",
    quiet: "oc_demo_quiet",
  },
  threadId: "omt_demo_t1",
  threadRootId: "om_demo_launch_t1_root",
  mergeForwardId: "om_demo_launch_merge",
  quoteReplyId: "om_demo_launch_quote_1",
  minutes: { weekly: "obcn_demo_weekly", retro: "obcn_demo_retro" },
  docToken: "demo_doc_launch_plan",
  // Search terms of each language's archive. uniquePhrase appears in exactly
  // one message and nowhere else; commonWord in many messages, and in Minutes
  // and docs too.
  zh: { uniquePhrase: "离线缓存方案", commonWord: "灰度", englishWord: "rollout" },
  en: { uniquePhrase: "offline caching proposal", commonWord: "rollout" },
} as const;

export class DemoTargetError extends Error {}

export interface DemoOptions {
  // Adds what only exists to exercise the failure and unknown paths: the two
  // media download failures (234002, 234037), the retro Minute's missing
  // recording (2091005), the Base export failure (91403) and an unknown
  // message type. The showroom leaves them out, so every Minute plays, every
  // export is on disk and no failure file is written.
  readonly edgeCases?: boolean | undefined;
}

type Item = Record<string, unknown>;

// The archive's language, as a choice between texts written side by side.
type L = <T>(zh: T, en: T) => T;
const picker = (lang: Lang): L => (lang === "zh" ? (zh) => zh : (_zh, en) => en);

// ------------------------------------------------------------------- people

const TENANT = "demo_tenant";

const PEOPLE = {
  me: { id: "ou_demo_me", zh: "林晓", en: "Jamie Lin" },
  wang: { id: "ou_demo_wang", zh: "王小明", en: "Daniel Wong" },
  lilei: { id: "ou_demo_lilei", zh: "李雷", en: "Leo Martinez" },
  han: { id: "ou_demo_hanmeimei", zh: "韩梅梅", en: "Hannah Brooks" },
  zhang: { id: "ou_demo_zhangwei", zh: "张伟", en: "Marcus Webb" },
  alice: { id: "ou_demo_alice", zh: "Alice Chen", en: "Alice Chen" },
  bob: { id: "ou_demo_bob", zh: "Bob Smith", en: "Bob Smith" },
  priya: { id: "ou_demo_priya", zh: "Priya Natarajan", en: "Priya Natarajan" },
} as const;
type Who = keyof typeof PEOPLE;
type Sender = Who | "bot" | "system";

// The colleagues who write in English whatever the archive's language is.
const SPEAKS_ENGLISH: ReadonlySet<Who> = new Set<Who>(["alice", "bob", "priya"]);

const BOT = { id: "cli_demo_bot", zh: "Aurora 助手", en: "Aurora Bot" } as const;

const nameOf = (l: L, who: Who): string => l(PEOPLE[who].zh, PEOPLE[who].en);

function senderOf(from: Sender): Item {
  if (from === "system") return { id: "", id_type: "", sender_type: "", tenant_key: "" };
  if (from === "bot") return { id: BOT.id, id_type: "app_id", sender_type: "app", tenant_key: TENANT };
  return { id: PEOPLE[from].id, id_type: "open_id", sender_type: "user", tenant_key: TENANT };
}

// --------------------------------------------------------- time and chance

// Wall-clock time in Asia/Shanghai, as epoch milliseconds.
const at = (day: string, time: string): number => Date.parse(`${day}T${time}+08:00`);
const DAY_MS = 86_400_000;
const cstMinute = (ms: number): string => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

// The backup run that "made" this archive, just after the last message.
const RUN_START = Date.parse("2026-05-20T10:00:00.000Z");
const RUN_END = Date.parse("2026-05-20T10:03:12.480Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const unixSeconds = (ms: number): number => Math.floor(ms / 1000);

interface Rng {
  next(): number;
  int(n: number): number;
  pick<T>(values: readonly T[]): T;
}

// mulberry32: tiny, seeded, and the same sequence on every machine.
function rng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  return {
    next,
    int,
    pick: <T>(values: readonly T[]): T => {
      const value = values[int(values.length)];
      if (value === undefined) throw new Error("pick from an empty list");
      return value;
    },
  };
}

function seedOf(text: string): number {
  let hash = 2_166_136_261;
  for (const char of text) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16_777_619);
  return hash >>> 0;
}

// Message times for filler: per day a count from countFor, spread over
// working hours (09:30 to 19:00, 17:00 on the last day).
function schedule(random: Rng, from: string, to: string, countFor: (day: string, weekday: number) => number): number[] {
  const times: number[] = [];
  for (let day = Date.parse(`${from}T00:00:00Z`); day <= Date.parse(`${to}T00:00:00Z`); day += DAY_MS) {
    const date = new Date(day).toISOString().slice(0, 10);
    const count = countFor(date, new Date(day).getUTCDay());
    const end = date === to ? 17 * 60 : 19 * 60;
    for (let i = 0; i < count; i++) {
      times.push(at(date, "00:00:00") + (570 + random.int(end - 570)) * 60_000 + random.int(60_000));
    }
  }
  return times.sort((a, b) => a - b);
}

// ---------------------------------------------------------------- binaries

type Rgb = readonly [number, number, number];
const hex = (value: string): Rgb => [
  Number.parseInt(value.slice(1, 3), 16),
  Number.parseInt(value.slice(3, 5), 16),
  Number.parseInt(value.slice(5, 7), 16),
];
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng(width: number, height: number, pixels: Buffer): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit RGB, no interlace
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

interface Canvas {
  rect(x: number, y: number, w: number, h: number, color: Rgb): void;
  circle(cx: number, cy: number, r: number, color: Rgb): void;
  // An upward isosceles triangle with its apex at (x, y).
  triangle(x: number, y: number, size: number, color: Rgb): void;
  shade(color: (x: number, y: number) => Rgb): void;
  png(): Buffer;
}

function canvas(width: number, height: number, background: string): Canvas {
  const pixels = Buffer.alloc(width * height * 3);
  const set = (x: number, y: number, color: Rgb): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    pixels.set(color, (y * width + x) * 3);
  };
  const rect = (x: number, y: number, w: number, h: number, color: Rgb): void => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) set(xx, yy, color);
  };
  rect(0, 0, width, height, hex(background));
  return {
    rect,
    circle(cx, cy, r, color) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (dx * dx + dy * dy <= r * r) set(cx + dx, cy + dy, color);
    },
    triangle(x, y, size, color) {
      for (let i = 0; i < size; i++) rect(x - Math.floor(i / 2), y + i, i + 1, 1, color);
    },
    shade(color) {
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) set(x, y, color(x, y));
    },
    png: () => encodePng(width, height, pixels),
  };
}

// Text-like lines: a row of rounded-off bars, for mockups and screenshots.
function lines(c: Canvas, random: Rng, x: number, y: number, maxWidth: number, count: number, gap: number, colors: readonly Rgb[]): void {
  for (let i = 0; i < count; i++) c.rect(x, y + i * gap, 20 + random.int(maxWidth - 20), 3, random.pick(colors));
}

const IMAGES: Record<string, () => Buffer> = {
  img_v3_demo_arch: () => {
    const c = canvas(320, 200, "#f6f8fa");
    const boxes: Array<[number, number, string]> = [[20, 30, "#1f6feb"], [125, 30, "#2da44e"], [230, 30, "#bf8700"], [125, 130, "#8250df"]];
    for (const [x, y, color] of boxes) {
      c.rect(x + 3, y + 3, 70, 40, hex("#d0d7de"));
      c.rect(x, y, 70, 40, hex(color));
      c.rect(x + 10, y + 17, 50, 4, hex("#ffffff"));
    }
    c.rect(90, 49, 35, 3, hex("#57606a"));
    c.rect(195, 49, 35, 3, hex("#57606a"));
    c.rect(159, 70, 3, 60, hex("#57606a"));
    c.circle(265, 150, 22, hex("#cf222e"));
    c.rect(195, 149, 48, 3, hex("#57606a"));
    return c.png();
  },
  img_v3_demo_cover: () => {
    const c = canvas(320, 180, "#0b1d3a");
    const sky = hex("#0b1d3a");
    const horizon = hex("#173f6b");
    const glow = hex("#3ddc97");
    const violet = hex("#9b5de5");
    c.shade((x, y) => {
      const base = mix(sky, horizon, y / 180);
      const band = Math.exp(-((y - (70 + 22 * Math.sin(x / 38))) ** 2) / 260);
      const high = Math.exp(-((y - (40 + 14 * Math.sin(x / 25 + 1))) ** 2) / 120);
      return mix(mix(base, glow, band * 0.85), violet, high * 0.5);
    });
    c.rect(0, 150, 320, 30, hex("#06111f"));
    for (const [x, h] of [[30, 18], [80, 26], [150, 14], [210, 30], [280, 20]] as const) c.triangle(x, 150 - h, h * 2, hex("#06111f"));
    return c.png();
  },
  img_v3_demo_mockup_home: () => {
    const c = canvas(120, 200, "#ffffff");
    const random = rng(1);
    c.rect(0, 0, 120, 24, hex("#1f6feb"));
    c.rect(8, 9, 40, 6, hex("#ffffff"));
    c.rect(8, 32, 104, 14, hex("#eaeef2"));
    const thumbs = ["#ffb4a2", "#b5e48c", "#a0c4ff", "#ffd6a5"];
    thumbs.forEach((color, i) => {
      c.rect(8, 56 + i * 32, 24, 24, hex(color));
      lines(c, random, 38, 60 + i * 32, 70, 3, 7, [hex("#8c959f"), hex("#d0d7de")]);
    });
    c.rect(0, 184, 120, 16, hex("#f6f8fa"));
    for (let i = 0; i < 4; i++) c.circle(15 + i * 30, 192, 4, hex(i === 0 ? "#1f6feb" : "#8c959f"));
    return c.png();
  },
  img_v3_demo_thread_chart: () => {
    const c = canvas(240, 160, "#ffffff");
    c.rect(20, 10, 2, 130, hex("#57606a"));
    c.rect(20, 138, 210, 2, hex("#57606a"));
    [24, 46, 70, 96, 120].forEach((height, i) => {
      c.rect(36 + i * 38, 138 - height, 24, height, mix(hex("#a0c4ff"), hex("#1f6feb"), i / 4));
    });
    return c.png();
  },
  img_v3_demo_whiteboard: () => {
    const c = canvas(256, 160, "#fdfdf8");
    const random = rng(2);
    const notes: Array<[number, number, string]> = [[14, 14, "#ffd33d"], [92, 22, "#ff8fab"], [170, 12, "#8ecae6"], [30, 88, "#b7e4c7"], [120, 92, "#ffd33d"], [190, 86, "#ff8fab"]];
    for (const [x, y, color] of notes) {
      c.rect(x + 2, y + 2, 60, 52, hex("#e1e4e8"));
      c.rect(x, y, 60, 52, hex(color));
      lines(c, random, x + 6, y + 10, 46, 4, 9, [hex("#3d3d3d")]);
    }
    return c.png();
  },
  // A photo of the room's whiteboard after the kickoff: boxes and arrows.
  img_v3_demo_board: () => {
    const c = canvas(260, 170, "#f7f7f2");
    const random = rng(7);
    c.rect(0, 0, 260, 170, hex("#e9e9e2"));
    c.rect(10, 10, 240, 150, hex("#fbfbf6"));
    for (const [x, y, color] of [[28, 30, "#1f6feb"], [112, 30, "#cf222e"], [196, 30, "#2da44e"]] as const) {
      c.rect(x, y, 44, 30, hex("#fbfbf6"));
      for (const [dx, dy, w, h] of [[0, 0, 44, 2], [0, 28, 44, 2], [0, 0, 2, 30], [42, 0, 2, 30]] as const) c.rect(x + dx, y + dy, w, h, hex(color));
      lines(c, random, x + 6, y + 10, 32, 2, 8, [hex("#57606a")]);
    }
    for (const x of [72, 156]) {
      c.rect(x, 44, 38, 2, hex("#57606a"));
      c.rect(x + 36, 41, 6, 6, hex("#57606a"));
    }
    c.rect(50, 74, 2, 26, hex("#57606a"));
    c.circle(134, 112, 26, hex("#ffd33d"));
    lines(c, random, 30, 92, 90, 4, 12, [hex("#3d3d3d"), hex("#8c959f")]);
    lines(c, random, 172, 100, 64, 3, 12, [hex("#3d3d3d")]);
    return c.png();
  },
  img_v3_demo_team: () => {
    const c = canvas(300, 200, "#ffe8d6");
    c.shade((_x, y) => mix(hex("#ffe8d6"), hex("#ddbea9"), y / 200));
    const shirts = ["#1f6feb", "#2da44e", "#cf222e", "#8250df", "#bf8700"];
    const skins = ["#f1c27d", "#e0ac69", "#c68642", "#ffdbac", "#8d5524"];
    shirts.forEach((shirt, i) => {
      const x = 40 + i * 55;
      c.rect(x - 20, 120, 40, 80, hex(shirt));
      c.circle(x, 95, 20, hex(skins[i] ?? "#f1c27d"));
      c.rect(x - 20, 72, 40, 10, hex("#3b2f2f"));
    });
    return c.png();
  },
  img_v3_demo_launch_party: () => {
    const c = canvas(300, 200, "#2b1748");
    const random = rng(3);
    const colors = ["#ffd33d", "#ff8fab", "#3ddc97", "#8ecae6", "#ffffff"].map(hex);
    for (let i = 0; i < 160; i++) c.rect(random.int(300), random.int(200), 3 + random.int(4), 2 + random.int(3), random.pick(colors));
    for (const [x, y, color] of [[110, 80, "#ff595e"], [150, 64, "#ffca3a"], [190, 84, "#1982c4"]] as const) {
      c.rect(x, y + 28, 1, 70, hex("#d0d7de"));
      c.circle(x, y, 26, hex(color));
    }
    return c.png();
  },
  img_v3_demo_cat: () => {
    const c = canvas(160, 120, "#e8f0fe");
    const fur = hex("#f4a259");
    c.triangle(52, 18, 34, fur);
    c.triangle(108, 18, 34, fur);
    c.circle(80, 66, 40, fur);
    c.circle(64, 58, 6, hex("#1b1b1b"));
    c.circle(96, 58, 6, hex("#1b1b1b"));
    c.circle(66, 56, 2, hex("#ffffff"));
    c.circle(98, 56, 2, hex("#ffffff"));
    c.triangle(80, 72, 8, hex("#e5989b"));
    for (const y of [76, 82]) {
      c.rect(30, y, 26, 1, hex("#5c4033"));
      c.rect(104, y, 26, 1, hex("#5c4033"));
    }
    return c.png();
  },
  img_v3_demo_lunch: () => {
    const c = canvas(200, 150, "#c8a165");
    c.shade((x) => (Math.floor(x / 25) % 2 === 0 ? hex("#c8a165") : hex("#b88d52")));
    c.circle(100, 75, 62, hex("#f6f6f6"));
    c.circle(100, 75, 50, hex("#ffffff"));
    c.circle(82, 62, 16, hex("#ffd166"));
    c.circle(82, 62, 7, hex("#f4a261"));
    c.circle(118, 66, 14, hex("#e63946"));
    c.circle(96, 98, 15, hex("#52b788"));
    c.circle(124, 94, 9, hex("#52b788"));
    return c.png();
  },
  img_v3_demo_error: () => {
    const c = canvas(280, 160, "#1e1e1e");
    const random = rng(4);
    c.rect(0, 0, 280, 16, hex("#333333"));
    for (const [i, color] of ["#ff5f56", "#ffbd2e", "#27c93f"].entries()) c.circle(10 + i * 12, 8, 4, hex(color));
    lines(c, random, 10, 26, 220, 6, 10, [hex("#9cdcfe"), hex("#d4d4d4")]);
    lines(c, random, 10, 90, 250, 3, 10, [hex("#f14c4c")]);
    lines(c, random, 10, 124, 160, 3, 10, [hex("#6a9955")]);
    return c.png();
  },
  img_v3_demo_figma_home: () => {
    const c = canvas(256, 160, "#ffffff");
    c.rect(0, 0, 48, 160, hex("#24292f"));
    for (let i = 0; i < 6; i++) c.rect(10, 16 + i * 18, 28, 4, hex(i === 1 ? "#ffffff" : "#8c959f"));
    c.rect(48, 0, 208, 22, hex("#f6f8fa"));
    const cards = ["#cdb4db", "#ffc8dd", "#bde0fe", "#a2d2ff", "#caffbf", "#fdffb6"];
    cards.forEach((color, i) => c.rect(60 + (i % 3) * 64, 34 + Math.floor(i / 3) * 62, 54, 52, hex(color)));
    return c.png();
  },
  img_v3_demo_figma_settings: () => {
    const c = canvas(256, 160, "#f6f8fa");
    const random = rng(5);
    c.rect(0, 0, 256, 26, hex("#ffffff"));
    c.rect(12, 10, 60, 6, hex("#24292f"));
    for (let i = 0; i < 5; i++) {
      const y = 36 + i * 24;
      c.rect(12, y, 232, 20, hex("#ffffff"));
      lines(c, random, 20, y + 8, 120, 1, 0, [hex("#57606a")]);
      const on = i % 2 === 0;
      c.rect(212, y + 5, 22, 10, hex(on ? "#2da44e" : "#d0d7de"));
      c.circle(on ? 229 : 217, y + 10, 5, hex("#ffffff"));
    }
    return c.png();
  },
  img_v3_demo_bookshelf: () => {
    const c = canvas(240, 160, "#f2e9e4");
    const random = rng(6);
    const spines = ["#9a031e", "#0f4c5c", "#e36414", "#5f0f40", "#2a9d8f", "#264653", "#e9c46a"].map(hex);
    for (const shelf of [70, 150]) {
      let x = 10;
      while (x < 225) {
        const w = 8 + random.int(10);
        const h = 34 + random.int(26);
        c.rect(x, shelf - h, w, h, random.pick(spines));
        x += w + 2;
      }
      c.rect(0, shelf, 240, 6, hex("#6f4e37"));
    }
    return c.png();
  },
};

interface Tone {
  readonly startMs: number;
  readonly endMs: number;
  readonly hz: number;
}

// PCM mono, 8 kHz 16-bit by default: soft tones with a speech-like wobble,
// silence between. A long recording takes `quiet`, the smallest shape
// browsers still play (4 kHz 8-bit), so half an hour stays a few megabytes.
interface WavFormat {
  readonly rate: number;
  readonly bits: 8 | 16;
}

const WAV: WavFormat = { rate: 8000, bits: 16 };
const WAV_QUIET: WavFormat = { rate: 4000, bits: 8 };

function encodeWav(durationMs: number, tones: readonly Tone[], format: WavFormat = WAV): Buffer {
  const { rate, bits } = format;
  const width = bits / 8;
  const samples = Math.round((durationMs * rate) / 1000);
  // Silence: zero for signed 16-bit samples, the midpoint for unsigned 8-bit ones.
  const data = Buffer.alloc(samples * width, bits === 8 ? 128 : 0);
  for (const tone of tones) {
    const from = Math.max(0, Math.ceil((tone.startMs * rate) / 1000));
    const to = Math.min(samples, Math.ceil((tone.endMs * rate) / 1000));
    for (let i = from; i < to; i++) {
      const ms = (i * 1000) / rate;
      const envelope = Math.min(1, (ms - tone.startMs) / 40, (tone.endMs - ms) / 40);
      const wobble = 0.65 + 0.35 * Math.sin((2 * Math.PI * 4 * ms) / 1000);
      const phase = (2 * Math.PI * tone.hz * i) / rate;
      const value = 0.18 * envelope * wobble * (Math.sin(phase) + 0.3 * Math.sin(2 * phase)) / 1.3;
      if (bits === 8) data.writeUInt8(128 + Math.round(value * 127), i);
      else data.writeInt16LE(Math.round(value * 32_767), i * 2);
    }
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * width, 28);
  header.writeUInt16LE(width, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// One A4 page with ASCII lines of Helvetica, and a correct xref table.
// A stored (uncompressed) zip, the container .docx uses. Fixed timestamps keep
// it deterministic.
function encodeZip(files: ReadonlyArray<readonly [name: string, data: string]>): Buffer {
  const DOS_TIME = 0;
  const DOS_DATE = (2026 - 1980) << 9 | (5 << 5) | 20;
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of files) {
    const nameBytes = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const xmlEscape = (text: string): string => text.replace(/[&<>"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char] ?? char);

// A Word document with one paragraph per non-empty Markdown line, markup dropped.
function encodeDocx(markdown: string): Buffer {
  const paragraphs = markdown
    .split("\n")
    .map((line) => line.replace(/<[^>]+>/g, "").replace(/^\s*(#+|[-*>]|\d+\.|- \[[ x]\])\s*/, "").replace(/\*\*|\|/g, " ").trim())
    .filter((line) => line !== "" && !/^-+$/.test(line));
  const body = paragraphs.map((text) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`).join("");
  return encodeZip([
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ],
    ["word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`],
  ]);
}

// A workbook with one sheet of inline strings, the shape `drive +export`
// returns for a sheet or a Base.
function encodeXlsx(sheetName: string, rows: ReadonlyArray<readonly string[]>): Buffer {
  const column = (n: number): string => (n < 26 ? String.fromCharCode(65 + n) : column(Math.floor(n / 26) - 1) + String.fromCharCode(65 + (n % 26)));
  const body = rows
    .map((cells, r) => {
      const inline = cells.map((cell, c) => `<c r="${column(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(cell)}</t></is></c>`).join("");
      return `<row r="${r + 1}">${inline}</row>`;
    })
    .join("");
  return encodeZip([
    [
      "[Content_Types].xml",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ],
    [
      "_rels/.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEscape(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    ],
    [
      "xl/worksheets/sheet1.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`,
    ],
  ]);
}

function encodePdf(textLines: readonly string[]): Buffer {
  const escape = (text: string): string => text.replace(/[\\()]/g, (char) => `\\${char}`);
  const stream = ["BT", "/F1 22 Tf", "72 760 Td", ...textLines.flatMap((line, i) => [...(i === 0 ? [] : ["/F1 12 Tf", "0 -28 Td"]), `(${escape(line)}) Tj`]), "ET"].join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const VOICE_MS = 3000;
const VOICE_TONES: readonly Tone[] = [
  { startMs: 150, endMs: 1300, hz: 240 },
  { startMs: 1500, endMs: 2850, hz: 280 },
];

// The launch teaser. Encoding a real video codec would take a dependency, so
// the demo's video is a soundtrack behind its cover image: the workbench plays
// it in a <video> and keeps showing the poster, as it does for a silent clip.
const TEASER_MS = 12_000;
const TEASER_TONES: readonly Tone[] = [
  { startMs: 200, endMs: 2600, hz: 196 },
  { startMs: 2900, endMs: 5400, hz: 262 },
  { startMs: 5700, endMs: 8600, hz: 330 },
  { startMs: 8900, endMs: 11_800, hz: 294 },
];

// Every downloadable resource the demo references, by key. A key verify
// expects but this table lacks fails writeDemoArchive loudly.
const assets = (l: L): Record<string, { readonly ext: string; readonly bytes: () => Buffer }> => ({
  ...Object.fromEntries(Object.entries(IMAGES).map(([key, draw]) => [key, { ext: "png", bytes: draw }])),
  file_v3_demo_plan: { ext: "pdf", bytes: () => encodePdf(["Aurora Launch Plan", "Version 1.0 ships on 2026-05-18.", "Rollout: 5% / 20% / 50% / 100%."]) },
  file_v3_demo_voice: { ext: "wav", bytes: () => encodeWav(VOICE_MS, VOICE_TONES) },
  file_v3_demo_launch_video: { ext: "wav", bytes: () => encodeWav(TEASER_MS, TEASER_TONES) },
  file_v3_demo_budget: {
    ext: "csv",
    bytes: () => Buffer.from(l("项目,金额（元）\n云服务,12000\n测试设备,8000\n发布会场地,15000\n", "Item,Amount (USD)\nCloud hosting,12000\nTest devices,8000\nLaunch event venue,15000\n")),
  },
});

// ----------------------------------------------------------------- messages

interface Spec {
  readonly at: number;
  readonly from: Sender;
  readonly type: string;
  // An object is stored JSON-encoded in body.content; a string is stored as is.
  readonly content: object | string;
  // Filler gets `<chat prefix>_<nnnn>`; anything referenced elsewhere is named.
  readonly id?: string;
  readonly fields?: Item;
  // A quote reply: parent_id and root_id name the quoted message.
  readonly quote?: string;
  // A thread root ({ id }) or reply ({ id, root }).
  readonly thread?: { readonly id: string; readonly root?: string };
  // A thread reply that only threads/<id>.jsonl holds, not the chat listing.
  readonly threadOnly?: boolean;
}

const sortKeys = (item: Item): Item => Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

interface ItemInput {
  readonly id: string;
  readonly chatId: string;
  readonly chatType: string;
  readonly at: number;
  readonly from: Sender;
  readonly type: string;
  readonly content: object | string;
  readonly fields?: Item;
}

function messageItem(input: ItemInput): Item {
  return sortKeys({
    body: { content: typeof input.content === "string" ? input.content : JSON.stringify(input.content) },
    chat_id: input.chatId,
    chat_type: input.chatType,
    create_time: String(input.at),
    deleted: false,
    message_id: input.id,
    msg_type: input.type,
    sender: senderOf(input.from),
    update_time: String(input.at),
    updated: false,
    ...input.fields,
  });
}

const text = (body: string): { type: string; content: object } => ({ type: "text", content: { text: body } });

function mentioning(l: L, body: string, who: readonly Who[]): { type: string; content: object; fields: Item } {
  return {
    type: "text",
    content: { text: body },
    fields: {
      mentions: who.map((person, i) => ({ id: PEOPLE[person].id, id_type: "open_id", key: `@_user_${i + 1}`, name: nameOf(l, person), tenant_key: TENANT })),
    },
  };
}

const system = (template: string, fromUser: string, toChatters?: readonly string[]): { type: string; content: object } => ({
  type: "system",
  content: { template, from_user: [fromUser], ...(toChatters === undefined ? {} : { to_chatters: toChatters }), divider_text: {} },
});

interface ChatData {
  readonly id: string;
  readonly raw: Item;
  readonly members: readonly Who[];
  readonly listing: readonly Item[];
  readonly threads: ReadonlyMap<string, readonly Item[]>;
  readonly merged: ReadonlyMap<string, { readonly items: readonly Item[] }>;
  readonly cards: readonly Item[];
  readonly failures: readonly FailureRecord[];
  // Written to media/ although nothing makes verify expect it.
  readonly extraMedia: readonly string[];
}

interface ChatInput {
  readonly raw: Item;
  readonly chatType: "group" | "p2p";
  readonly members: readonly Who[];
  readonly prefix: string;
  readonly specs: readonly Spec[];
}

function buildMessages(input: ChatInput): { listing: Item[]; threads: Map<string, Item[]> } {
  const chatId = String(input.raw.chat_id);
  const sorted = [...input.specs].sort((a, b) => a.at - b.at);
  const listing: Item[] = [];
  const threads = new Map<string, Item[]>();
  let position = 0;
  let serial = 0;
  for (const spec of sorted) {
    serial++;
    const fields: Item = { ...spec.fields };
    if (!spec.threadOnly) fields.message_position = String(++position);
    if (spec.quote !== undefined) Object.assign(fields, { parent_id: spec.quote, root_id: spec.quote });
    const thread = spec.thread;
    if (thread !== undefined) {
      const replies = threads.get(thread.id) ?? [];
      fields.thread_id = thread.id;
      if (thread.root === undefined) fields.thread_message_position = "-1";
      else Object.assign(fields, { root_id: thread.root, parent_id: thread.root, thread_message_position: String(replies.length) });
    }
    const item = messageItem({
      id: spec.id ?? `${input.prefix}_${String(serial).padStart(4, "0")}`,
      chatId,
      chatType: input.chatType,
      at: spec.at,
      from: spec.from,
      type: spec.type,
      content: spec.content,
      fields,
    });
    if (!spec.threadOnly) listing.push(item);
    if (thread !== undefined) threads.set(thread.id, [...(threads.get(thread.id) ?? []), item]);
  }
  return { listing, threads };
}

function groupChat(id: string, name: string, mode: string, owner: Who, description: string): Item {
  return {
    avatar: "",
    chat_id: id,
    chat_mode: mode,
    chat_status: "normal",
    description,
    external: false,
    name,
    owner_id: PEOPLE[owner].id,
    owner_id_type: "open_id",
    tenant_key: TENANT,
  };
}

// --------------------------------------------------------------- filler text

const FEATURES = ["智能搜索", "夜间模式", "快速分享", "新手引导", "云同步", "消息置顶"];
const FEATURES_EN = ["Smart Search", "Night Mode", "Quick Share", "Onboarding", "Cloud Sync"];

// The launch group's everyday talk, one list per language. Bob, Priya and
// often Alice draw from rolloutLines instead.
const ZH_LINES = [
  "{feature}的灰度比例今天调到 {pct}%，目前没有异常",
  "灰度用户反馈{feature}加载有点慢，我看下",
  "灰度第 {day} 天，崩溃率 {crash}%，比上周低",
  "我觉得可以先灰度 {pct}% 再看数据",
  "今天的站会我请假，进度更新在文档里了",
  "{feature}的设计稿更新了，大家看下 [微笑]",
  "收到 [OK]",
  "好的，我下午跟进",
  "测试环境已经部署 build {build}",
  "{feature}的埋点加好了，明天出数据",
  "发布清单第 {n} 项已完成",
  "这个 bug 复现了，iOS 17 上必现",
  "文案再确认一下，“{feature}”这个叫法用户能看懂吗？",
  "周五前能合进主干吗？",
  "接口文档在这里 https://example.com/aurora/api/{n}",
  "辛苦大家 [赞]",
  "+1",
  "这个需求下个版本再做吧",
  "多语言翻译还差 {n} 条",
  "安卓包已上传，等待商店审核",
  "今天几点开会？",
  "我这边没问题 [呲牙]",
  "今日进展：\n1. {feature}联调完成\n2. 修复 {n} 个 bug\n3. 明天开始压测",
  "压测结果：QPS {qps}，P99 {p99}ms，符合预期",
  "{feature}的入口要不要放到首页？",
  "这个问题我开了缺陷单，优先级 P1",
  "文档更新了，改动在「发布清单」那一节",
  "刚和客服对了一下，发布当天安排两个人值班",
  "商店审核通过了，明天可以放量",
  "崩溃日志我贴到缺陷单里了",
  "监控那边没报警，应该只是网络抖动",
];

const LAUNCH_LINES_EN = [
  "Bumped {featureEn} to {pct}% this morning, nothing unusual so far.",
  "A few beta users say {featureEn} is slow to load. Looking into it.",
  "Day {day} of the rollout: crash rate {crash}%, down from last week.",
  "Let's hold at {pct}% and see what the numbers say.",
  "Skipping standup today, my update is in the doc.",
  "New {featureEn} designs are up, have a look [Smile]",
  "Got it",
  "Sure, I'll follow up this afternoon.",
  "Build {build} is on staging.",
  "Analytics events for {featureEn} are in, first numbers tomorrow.",
  "Item {n} on the launch checklist is done.",
  "Reproduced the bug. Happens every time on iOS 17.",
  "Quick copy check: will people know what \"{featureEn}\" means?",
  "Can we get this merged before Friday?",
  "API docs are here https://example.com/aurora/api/{n}",
  "Great work, everyone [Thumbsup]",
  "+1",
  "Let's push this to the next release.",
  "{n} strings still need translating.",
  "Android build is uploaded, waiting on store review.",
  "What time is the meeting today?",
  "All good on my end [Grin]",
  "Today:\n1. {featureEn} integration done\n2. Fixed {n} bugs\n3. Load testing starts tomorrow",
  "Load test: {qps} QPS, P99 {p99}ms, within target.",
  "Should {featureEn} get a spot on the home screen?",
  "Filed a bug for this one, priority P1.",
  "Updated the doc, the changes are in the launch checklist section.",
  "Talked to support: two people are on call for launch day.",
  "Store review passed, we can ramp up tomorrow.",
  "Attached the crash log to the bug.",
  "No alerts from monitoring, probably just a network blip.",
];

// Rollout talk. The English speakers always get the English lines
// (rolloutLines(picker("en"))); the Chinese speakers get this archive's.
const rolloutLines = (l: L): readonly string[] => [
  l("{feature}的灰度到 {pct}% 了，指标看着挺正常", "Rollout for {featureEn} is at {pct}% now, metrics look healthy."),
  l("build {build} 已经推到测试环境了", "Pushed build {build} to staging."),
  l("谁有空帮我看下这个 PR？https://example.com/aurora/pr/{pr}", "Can someone review my PR? https://example.com/aurora/pr/{pr}"),
  l("我看没问题，可以合", "LGTM"),
  l("{feature}的文案还得再过一遍", "The {featureEn} copy needs one more pass."),
  l("灰度版本的无崩溃率到 99.{n}% 了", "Crash-free sessions at 99.{n}% on the beta."),
  l("错误率超过 1% 我就先把灰度停了", "I'll pause the rollout if the error rate goes above 1%."),
  l("下午四点对一下进度？", "Sync at 4pm?"),
  l("谢啦 [赞]", "Thanks! [Thumbsup]"),
  l("{feature}测试那边已经验收通过", "QA signed off on {featureEn}."),
  l("提醒一下，测试环境要停 10 分钟", "Heads up: staging will be down for 10 minutes."),
  l("大盘更新了，现在能按地区看灰度数据", "Updated the dashboard, rollout by region is there now."),
];

const DESIGN_LINES = [
  "Updated the spacing tokens, please take a look.",
  "Can we stick to the 8pt grid on {featureEn}?",
  "I prefer option B, the hierarchy is clearer.",
  "The empty state for {featureEn} still feels heavy.",
  "Pushed new icons to the shared library.",
  "Let's review the {featureEn} flow on Thursday.",
  "Contrast looks better now. Approved.",
  "Could we try a lighter shade for the secondary button?",
  "Prototype link: https://example.com/aurora/proto/{n}",
  "Accessibility pass done for {featureEn}, two small issues left.",
  "Motion spec is in the doc, 200ms ease-out everywhere.",
  "Nice, ship it.",
  "Dark mode tokens are in the shared library now.",
  "Can we drop the shadow on the cards?",
  "The {featureEn} empty state still needs its copy.",
  "Rounded the corners to 8px, it matches the rest now.",
];

const P2P_LINES = [
  "中午一起吃饭吗？",
  "今天要加班吗",
  "那个接口我改好了，你再试一下",
  "好嘞",
  "明天见",
  "我先下了 [再见]",
  "灰度那边你帮我盯一下",
  "你那边测试机还够用吗",
  "刚开完会，晚点回你",
  "这个需求我没太看懂，方便聊两句吗",
  "OK 没问题",
  "周末去爬山吗 [呲牙]",
  "文档我看完了，写得挺清楚",
  "你下午有空吗？帮我过一下代码",
  "已提交，build {build}",
  "哈哈哈",
  "收到",
  "咖啡要不要带一杯？",
  "明天站会我来主持吧",
  "我把日志发群里了",
  "这个我下午看，先把手里的改完",
  "你先合吧，我这边没意见",
  "会议室换到 3 楼了",
  "刚才那条消息忽略，我发错群了",
  "明天上午我有面试，站会你先开",
  "行，那就这么定",
];

const P2P_LINES_EN = [
  "Lunch?",
  "Staying late today?",
  "Fixed that endpoint, can you try again?",
  "Cool",
  "See you tomorrow",
  "Heading out [Wave]",
  "Can you keep an eye on the rollout for me?",
  "Do you have enough test devices?",
  "Just got out of a meeting, back in a bit",
  "Not sure I follow this requirement. Got a minute to talk it through?",
  "OK, no problem",
  "Up for a hike this weekend? [Grin]",
  "Read the doc, it's really clear",
  "Free this afternoon? Could use a second pair of eyes on my code",
  "Pushed, build {build}",
  "haha",
  "Got it",
  "Want me to grab you a coffee?",
  "I can run standup tomorrow",
  "Posted the logs in the group",
  "I'll look at it this afternoon, finishing something first",
  "Go ahead and merge, no objections here",
  "The room moved to the third floor",
  "Ignore that last message, wrong chat",
  "I have an interview tomorrow morning, can you start standup?",
  "Sounds good, let's do that",
];

// Day 1 of the rollout is the day the launch group was created, so every
// message of one day reports the same day number.
const ROLLOUT_START = at("2026-04-01", "00:00:00");
const rolloutDay = (atMs: number): number => Math.floor((atMs - ROLLOUT_START) / DAY_MS) + 1;

function fill(template: string, random: Rng, atMs: number): string {
  const slots: Record<string, () => string> = {
    feature: () => random.pick(FEATURES),
    featureEn: () => random.pick(FEATURES_EN),
    pct: () => random.pick(["5", "10", "20", "30", "50"]),
    build: () => String(100 + random.int(60)),
    n: () => String(2 + random.int(9)),
    pr: () => String(400 + random.int(200)),
    crash: () => `0.${String(10 + random.int(30))}`,
    qps: () => String(1200 + random.int(800)),
    p99: () => String(80 + random.int(120)),
    day: () => String(rolloutDay(atMs)),
  };
  return template.replace(/\{(\w+)\}/g, (match, slot: string) => slots[slot]?.() ?? match);
}

// Picks a line the chat has not used in its last `memory` picks, so a chat
// never repeats itself in its recent messages.
function freshPick(random: Rng, memory: number): (pool: readonly string[]) => string {
  const recent: string[] = [];
  return (pool) => {
    const fresh = pool.filter((line) => !recent.includes(line));
    const line = random.pick(fresh.length === 0 ? pool : fresh);
    recent.push(line);
    if (recent.length > memory) recent.shift();
    return line;
  };
}

// --------------------------------------------------------------------- chats

const LAUNCH = DEMO.chats.launch;
const VIDEO_KEY = "file_v3_demo_launch_video";
// The photo of the kickoff whiteboard. With edge cases it is the one Feishu
// no longer has (234002), so the chat shows how a lost resource reads.
const BOARD_IMAGE_KEY = "img_v3_demo_board";
const DELETED_IMAGE_KEY = "img_v3_demo_deleted";
const LAUNCH_THREAD = { id: DEMO.threadId, root: DEMO.threadRootId };
const PRIYA_JOINS = at("2026-04-08", "09:35:00");

function buildCard(l: L, build: number, passed: boolean, minutes: number): { listing: object; card: object } {
  const status = passed ? l("通过", "passed") : l("失败", "failed");
  const title = l("Aurora 每日构建", "Aurora nightly build");
  const viewLog = l("查看日志", "View log");
  const rebuild = l("重新构建", "Rebuild");
  const took = l(`耗时 ${minutes} 分钟`, `Took ${minutes} min`);
  const log = `https://example.com/build/${build}`;
  const listing = {
    title,
    elements: [
      [{ tag: "text", text: `${l("构建", "Build")} #${build} ${status} ` }, { tag: "a", href: log, text: viewLog }],
      [{ tag: "button", text: rebuild, type: "primary" }],
      [{ tag: "hr" }],
      [{ tag: "note", elements: [{ tag: "text", text: took }] }],
    ],
  };
  const jsonCard = {
    header: { id: "h1", tag: "card_header", property: { template: passed ? "blue" : "red", title: { id: "t1", tag: "plain_text", property: { content: title } } } },
    body: {
      elements: [
        {
          id: "m1",
          tag: "markdown",
          property: {
            elements: [
              { id: "x1", tag: "text", property: { content: `${l("构建", "Build")} #${build} ` } },
              { id: "x2", tag: "text", property: { content: status, textStyle: { attributes: ["bold"] } } },
              { id: "x3", tag: "link", property: { content: viewLog, url: { url: log } } },
            ],
          },
        },
        { id: "c1", tag: "column_set", property: { columns: [{ id: "k1", tag: "column", property: { elements: [{ id: "p1", tag: "plain_text", property: { content: took } }] } }] } },
        { id: "hr1", tag: "hr", property: {} },
        { id: "b1", tag: "button", property: { text: { id: "bt1", tag: "plain_text", property: { content: rebuild } }, type: "primary" } },
      ],
    },
    config: {},
  };
  return { listing, card: { card_schema: 2, json_attachment: {}, json_card: JSON.stringify(jsonCard) } };
}

const CARDS: ReadonlyArray<{ id: string; at: number; build: number; passed: boolean; minutes: number }> = [
  { id: "om_demo_launch_card_128", at: at("2026-04-13", "09:05:12"), build: 128, passed: true, minutes: 6 },
  { id: "om_demo_launch_card_131", at: at("2026-04-21", "09:05:40"), build: 131, passed: false, minutes: 9 },
  { id: "om_demo_launch_card_135", at: at("2026-05-11", "09:04:58"), build: 135, passed: true, minutes: 5 },
];

const KICKOFF_ID = "om_demo_launch_kickoff";
const VIDEO_MESSAGE_ID = "om_demo_launch_video";
const DELETED_IMAGE_ID = "om_demo_launch_whiteboard_photo";
const FOLDER_MESSAGE_ID = "om_demo_launch_folder";

function launchSpecs(l: L, edge: boolean): Spec[] {
  const t1 = (day: string, time: string, from: Who, body: string, extra: Partial<Spec> = {}): Spec => ({ at: at(day, time), from, ...text(body), thread: LAUNCH_THREAD, ...extra });
  return [
    { id: "om_demo_launch_created", at: at("2026-04-01", "09:30:00"), from: "system", ...system("{from_user} created a group chat", nameOf(l, "wang")) },
    {
      id: "om_demo_launch_invited",
      at: at("2026-04-01", "09:30:04"),
      from: "system",
      ...system("{from_user} invited {to_chatters} to the group", nameOf(l, "wang"), (["me", "lilei", "han", "zhang", "alice", "bob"] as const).map((who) => nameOf(l, who))),
    },
    {
      id: KICKOFF_ID,
      at: at("2026-04-01", "09:42:10"),
      from: "wang",
      type: "post",
      content: {
        title: l("Aurora 发布项目启动", "Aurora launch kickoff"),
        content: [
          [
            { tag: "text", text: l("目标：", "Goal: "), style: ["bold"] },
            { tag: "text", text: l("5 月 18 日发布 Aurora 1.0，详细计划见 ", "ship Aurora 1.0 on May 18. Details are in the ") },
            { tag: "a", href: "https://example.com/aurora/plan", text: l("发布计划", "launch plan") },
          ],
          [{ tag: "at", user_id: PEOPLE.bob.id, user_name: nameOf(l, "bob") }, { tag: "text", text: " please own the beta rollout dashboard." }],
          [{ tag: "img", image_key: "img_v3_demo_arch" }],
          [{ tag: "text", text: l("大家加油 ", "Let's make it happen ") }, { tag: "emotion", emoji_type: "THUMBSUP" }],
          [{ tag: "code_block", language: "js", text: 'const aurora = { version: "1.0.0", rollout: [5, 20, 50, 100] };' }],
          [{ tag: "hr" }],
          [{ tag: "media", file_key: VIDEO_KEY, image_key: "img_v3_demo_cover" }],
        ],
      },
    },
    { at: at("2026-04-01", "10:05:31"), from: "me", ...text(l("收到，我来整理发布清单 [OK]", "On it. I'll pull together the launch checklist.")) },
    { at: at("2026-04-02", "10:20:00"), from: "wang", ...mentioning(l, l("@_user_1 发布清单的初稿周五前给我可以吗？", "@_user_1 could I get a first draft of the checklist by Friday?"), ["me"]) },
    {
      id: "om_demo_launch_todo",
      at: at("2026-04-02", "10:24:45"),
      from: "me",
      type: "todo",
      content: { task_id: "demo_task_1", summary: { title: "", content: [[{ tag: "text", text: l("整理发布清单", "Draft the launch checklist") }]] }, due_time: String(at("2026-04-03", "18:00:00")) },
    },
    { id: "om_demo_launch_plan", at: at("2026-04-03", "16:40:12"), from: "me", type: "file", content: { file_key: "file_v3_demo_plan", file_name: l("Aurora 发布计划.pdf", "Aurora Launch Plan.pdf") } },
    {
      id: "om_demo_launch_calendar",
      at: at("2026-04-07", "11:02:00"),
      from: "wang",
      type: "calendar",
      content: { summary: l("Aurora 发布评审", "Aurora launch review"), start_time: String(at("2026-04-17", "14:00:00")), end_time: String(at("2026-04-17", "15:00:00")), open_calendar_id: "demo_cal", open_event_id: "demo_event_1" },
    },
    { id: "om_demo_launch_invite_priya", at: PRIYA_JOINS, from: "system", ...system("{from_user} invited {to_chatters} to the group", nameOf(l, "me"), [nameOf(l, "priya")]) },
    { at: at("2026-04-08", "09:37:20"), from: "priya", ...text(l("Hi all, Priya here. I'll handle localization and the overseas launch.", "Hi all, Priya here. I'm looking after localization and the international launch.")) },
    { at: at("2026-04-09", "10:18:02"), from: "han", ...text(l("首页新版设计稿 [微笑]", "New home screen designs [Smile]")) },
    { id: "om_demo_launch_mockup", at: at("2026-04-09", "10:18:30"), from: "han", type: "image", content: { image_key: "img_v3_demo_mockup_home" } },
    { id: DEMO.quoteReplyId, at: at("2026-04-09", "10:31:44"), from: "wang", ...text(l("首页这版不错 [赞]，搜索框可以再大一点", "Love this one. Could the search bar be a bit bigger?")), quote: "om_demo_launch_mockup" },
    { id: LAUNCH_THREAD.root, at: at("2026-04-10", "10:15:00"), from: "alice", ...text("Beta rollout checklist: reply in this thread with your item."), thread: { id: LAUNCH_THREAD.id } },
    t1("2026-04-10", "10:22:10", "zhang", l("监控大盘已经配好了，告警发到这个群", "Monitoring dashboard is set up. Alerts will post to this group.")),
    t1("2026-04-10", "10:40:33", "bob", "Feature flags are wired on all three platforms.", { threadOnly: true }),
    t1("2026-04-10", "11:05:09", "me", l("灰度名单我来出，今天下班前给到", "I'll pick the beta cohort and send it over by end of day.")),
    { at: at("2026-04-10", "14:30:27"), from: "priya", type: "image", content: { image_key: "img_v3_demo_thread_chart" }, thread: LAUNCH_THREAD, threadOnly: true },
    t1("2026-04-13", "09:50:00", "alice", "Checklist is complete, closing this thread. Thanks all!", { threadOnly: true }),
    { at: at("2026-04-14", "16:10:00"), from: "alice", ...text("Design discussions happen here:") },
    { id: "om_demo_launch_share_chat", at: at("2026-04-14", "16:10:20"), from: "alice", type: "share_chat", content: { chat_id: DEMO.chats.eng } },
    { id: DEMO.mergeForwardId, at: at("2026-04-15", "15:20:05"), from: "me", type: "merge_forward", content: "Merged and Forwarded Message" },
    { at: at("2026-04-15", "15:20:40"), from: "me", ...text(l("把设计评审和合作方的结论转过来，大家知悉", "FYI, forwarding what we decided in design review and with the partner.")) },
    { at: at("2026-04-16", "11:00:00"), from: "priya", ...mentioning(l, "@_user_1 could you confirm the rollout schedule for Thursday?", ["zhang"]) },
    {
      id: "om_demo_launch_vote",
      at: at("2026-04-16", "11:12:30"),
      from: "zhang",
      type: "vote",
      content: { topic: l("灰度发布放在哪天？", "Which day should the rollout start?"), options: l(["周三", "周四"], ["Wednesday", "Thursday"]) },
    },
    {
      id: "om_demo_launch_meeting",
      at: at("2026-04-17", "15:02:11"),
      from: "wang",
      type: "video_chat",
      content: { topic: l("Aurora 发布评审", "Aurora launch review"), meet_number: "123456789", start_time: String(at("2026-04-17", "14:00:00")), end_time: String(at("2026-04-17", "15:01:30")) },
    },
    { id: "om_demo_launch_recalled", at: at("2026-04-20", "17:45:00"), from: "lilei", type: "text", content: "This message was recalled", fields: { deleted: true } },
    {
      id: "om_demo_launch_edited",
      at: at("2026-04-20", "18:02:10"),
      from: "zhang",
      ...text(l("彩排时间改到周四下午 3 点（已更正）", "Rollback drill moved to Thursday at 3pm")),
      fields: { updated: true, update_time: String(at("2026-04-20", "18:05:42")) },
    },
    {
      id: VIDEO_MESSAGE_ID,
      at: at("2026-04-22", "14:58:00"),
      from: "zhang",
      type: "media",
      content: { file_key: VIDEO_KEY, file_name: l("Aurora 发布预告.mp4", "Aurora launch teaser.mp4"), duration: TEASER_MS, image_key: "img_v3_demo_cover" },
    },
    { id: DELETED_IMAGE_ID, at: at("2026-04-22", "15:12:19"), from: "bob", type: "image", content: { image_key: edge ? DELETED_IMAGE_KEY : BOARD_IMAGE_KEY } },
    {
      id: "om_demo_launch_quote_2",
      at: at("2026-04-22", "15:30:00"),
      from: "me",
      ...text(
        edge
          ? l("视频超过下载上限了，我本地另存一份", "This one is over the download limit, so I'm saving a copy locally.")
          : l("预告片剪得不错，发布会上可以直接用 [赞]", "Nice cut. We can use this at the launch event [Thumbsup]"),
      ),
      quote: VIDEO_MESSAGE_ID,
    },
    { id: "om_demo_launch_sticker", at: at("2026-04-24", "17:20:55"), from: "lilei", type: "sticker", content: { file_key: "file_v3_demo_sticker" } },
    { id: FOLDER_MESSAGE_ID, at: at("2026-04-27", "11:20:03"), from: "han", type: "folder", content: { file_key: "file_v3_demo_folder_design", file_name: l("设计稿", "Designs") } },
    ...(edge
      ? [{ id: "om_demo_launch_future", at: at("2026-04-29", "10:44:00"), from: "priya", type: "demo_future_type", content: { anything: "a message type this larkive does not know yet" } } satisfies Spec]
      : []),
    { id: "om_demo_launch_hongbao", at: at("2026-04-30", "17:58:00"), from: "wang", type: "hongbao", content: { text: l("[红包]", "[Red Packet]") } },
    { at: at("2026-04-30", "17:58:30"), from: "wang", ...text(l("五一快乐，节后冲刺！", "Enjoy the long weekend, everyone. Final push when we're back!")) },
    {
      id: "om_demo_launch_rehearsal",
      at: at("2026-05-06", "10:00:00"),
      from: "me",
      type: "share_calendar_event",
      content: { summary: l("Aurora 发布会彩排", "Aurora launch event rehearsal"), start_time: String(at("2026-05-15", "10:00:00")), end_time: String(at("2026-05-15", "12:00:00")), open_calendar_id: "demo_cal", open_event_id: "demo_event_2" },
    },
    {
      id: "om_demo_launch_offline",
      at: at("2026-05-12", "10:30:00"),
      from: "lilei",
      ...text(l(`我写了一版${DEMO.zh.uniquePhrase}，大家有空看看 https://example.com/aurora/offline-cache`, `Wrote up an ${DEMO.en.uniquePhrase}, have a look when you get a chance https://example.com/aurora/offline-cache`)),
    },
    { id: "om_demo_launch_quote_3", at: at("2026-05-12", "11:02:16"), from: "bob", ...text("Nice write-up, I left comments in the doc."), quote: "om_demo_launch_offline" },
    { at: at("2026-05-14", "09:40:00"), from: "wang", ...mentioning(l, l("@_user_1 @_user_2 发布会彩排定在周五上午，记得带测试机", "@_user_1 @_user_2 rehearsal is Friday morning, bring your test devices"), ["bob", "me"]) },
    { at: at("2026-05-15", "18:20:00"), from: "alice", ...text("Launch day runbook:\n1. 09:00 freeze main\n2. 10:00 rollout to 100%\n3. 11:00 press release\nhttps://example.com/aurora/runbook") },
    {
      id: "om_demo_launch_released",
      at: at("2026-05-18", "10:01:00"),
      from: "wang",
      type: "post",
      content: {
        title: l("Aurora 1.0 正式发布", "Aurora 1.0 is live"),
        content: [
          [{ tag: "text", text: l("Aurora 1.0 今天上午 10 点全量发布！", "Aurora 1.0 rolled out to 100% at 10am today!"), style: ["bold"] }],
          [{ tag: "text", text: l("感谢每一位同学，发布说明见 ", "Huge thanks to every one of you. Here are the ") }, { tag: "a", href: "https://example.com/aurora/release-notes", text: l("Release notes", "release notes") }],
          [{ tag: "img", image_key: "img_v3_demo_launch_party" }],
        ],
      },
    },
    { at: at("2026-05-18", "16:30:00"), from: "me", type: "image", content: { image_key: "img_v3_demo_team" } },
    { at: at("2026-05-18", "16:30:40"), from: "me", ...text(l("发布合影 [赞]", "Launch day team photo [Thumbsup]")) },
    { at: at("2026-05-20", "16:30:00"), from: "me", ...text(l("复盘纪要在妙记里，大家补充一下", "Retro notes are in Minutes. Add anything I missed.")) },
    ...CARDS.map(({ id, at: time, build, passed, minutes }): Spec => ({ id, at: time, from: "bot", type: "interactive", content: buildCard(l, build, passed, minutes).listing })),
  ];
}

function launchFiller(l: L): Spec[] {
  const random = rng(seedOf(LAUNCH));
  const launchWeek = (day: string): boolean => (day >= "2026-04-13" && day <= "2026-04-17") || (day >= "2026-05-11" && day <= "2026-05-19");
  const times = schedule(random, "2026-04-01", "2026-05-20", (day, weekday) => {
    if (weekday === 0 || weekday === 6 || (day >= "2026-05-01" && day <= "2026-05-05")) return random.next() < 0.25 ? 1 : 0;
    if (launchWeek(day)) return 14 + random.int(10);
    const roll = random.next();
    return roll < 0.2 ? random.int(3) : roll < 0.8 ? 5 + random.int(7) : 12 + random.int(8);
  });
  const weighted: readonly Who[] = ["wang", "wang", "wang", "wang", "me", "me", "me", "alice", "alice", "alice", "zhang", "zhang", "zhang", "han", "han", "lilei", "lilei", "bob", "bob", "priya", "priya"];
  const everyday = l(ZH_LINES, LAUNCH_LINES_EN);
  const rollout = rolloutLines(l);
  const rolloutEn = rolloutLines(picker("en"));
  const pick = freshPick(random, 24);
  return times.map((time) => {
    const members = time < PRIYA_JOINS ? weighted.filter((who) => who !== "priya") : weighted;
    const from = random.pick(members);
    // Bob and Priya write in English, Alice mostly; the others turn to rollout
    // talk now and then, in the archive's language.
    const english = SPEAKS_ENGLISH.has(from) ? (from === "alice" ? random.next() < 0.6 : true) : random.next() < 0.15;
    const pool = !english ? everyday : SPEAKS_ENGLISH.has(from) ? rolloutEn : rollout;
    return { at: time, from, ...text(fill(pick(pool), random, time)) };
  });
}

function launchMerged(l: L): Item[] {
  const sub = (id: string, chatId: string, time: number, from: Who, type: string, content: object | string, upper: string): Item =>
    messageItem({ id, chatId, chatType: "group", at: time, from, type, content, fields: { upper_message_id: upper } });
  const nested = "om_demo_merge_nested";
  return [
    messageItem({ id: DEMO.mergeForwardId, chatId: LAUNCH, chatType: "group", at: at("2026-04-15", "15:20:05"), from: "me", type: "merge_forward", content: "Merged and Forwarded Message" }),
    sub("om_demo_merge_sub_1", DEMO.chats.eng, at("2026-04-14", "16:02:00"), "alice", "text", { text: "Proposal: ship Night Mode behind a flag for the first week." }, DEMO.mergeForwardId),
    sub("om_demo_merge_sub_2", DEMO.chats.eng, at("2026-04-14", "16:04:30"), "bob", "text", { text: "Agreed, and keep the old theme as a fallback." }, DEMO.mergeForwardId),
    sub("om_demo_merge_sub_3", DEMO.chats.eng, at("2026-04-14", "16:06:10"), "priya", "image", { image_key: "img_v3_demo_whiteboard" }, DEMO.mergeForwardId),
    sub(nested, "oc_demo_partner", at("2026-04-15", "11:30:00"), "han", "merge_forward", "Merged and Forwarded Message", DEMO.mergeForwardId),
    sub("om_demo_merge_nested_1", "oc_demo_partner", at("2026-04-15", "11:10:00"), "zhang", "text", { text: l("合作方确认 5 月 18 日同步上线", "The partner confirmed they'll go live with us on May 18.") }, nested),
    sub("om_demo_merge_nested_2", "oc_demo_partner", at("2026-04-15", "11:12:40"), "wang", "text", { text: l("收到，市场物料按这个时间准备", "Great, marketing will plan around that date.") }, nested),
  ];
}

const mediaFailure = (key: string, owners: readonly string[], code: number, message: string): FailureRecord => ({
  unit: "media",
  id: key,
  owner_message_ids: owners,
  error: { exitCode: 1, type: "api", subtype: undefined, code, message, hint: undefined },
  at: iso(RUN_START + 61_000),
});

function launchChat(l: L, edge: boolean): ChatData {
  const input: ChatInput = {
    raw: groupChat(LAUNCH, l("Aurora 发布项目组", "Aurora Launch"), "group", "wang", l("Aurora 1.0 发布协作群", "Everything for the Aurora 1.0 launch")),
    chatType: "group",
    members: ["wang", "me", "lilei", "han", "zhang", "alice", "bob", "priya"],
    prefix: "om_demo_launch",
    specs: [...launchSpecs(l, edge), ...launchFiller(l)],
  };
  const { listing, threads } = buildMessages(input);
  const cardsById = new Map(CARDS.map((card) => [card.id, buildCard(l, card.build, card.passed, card.minutes).card]));
  const cards = listing.flatMap((item) => {
    const card = cardsById.get(String(item.message_id));
    if (card === undefined) return [];
    return [sortKeys({ ...item, body: { content: JSON.stringify(card) }, sender: sortKeys({ ...senderOf("bot"), sender_name: l(BOT.zh, BOT.en) }) })];
  });
  return {
    id: LAUNCH,
    raw: input.raw,
    members: input.members,
    listing,
    threads,
    merged: new Map([[DEMO.mergeForwardId, { items: launchMerged(l) }]]),
    cards,
    // Sorted by id, as backup appends them.
    failures: edge
      ? [
          mediaFailure(VIDEO_KEY, [KICKOFF_ID, VIDEO_MESSAGE_ID], 234037, "Downloaded file size exceeds limit."),
          mediaFailure(DELETED_IMAGE_KEY, [DELETED_IMAGE_ID], 234002, "resource deleted"),
        ].sort((a, b) => (a.id < b.id ? -1 : 1))
      : [],
    extraMedia: ["img_v3_demo_cover"],
  };
}

// A 1:1 reads as a back and forth: whoever wrote last is answered, never
// answered by themselves, and either of them may open the day.
function p2pChatter(l: L, random: Rng, pick: (pool: readonly string[]) => string): Spec[] {
  const localDay = (ms: number): number => Math.floor((ms + 8 * 3_600_000) / DAY_MS);
  const times = schedule(random, "2026-04-01", "2026-05-20", (_day, weekday) => (weekday === 0 || weekday === 6 ? 0 : random.next() < 0.4 ? 2 + random.int(4) : 0));
  let previous: { readonly who: Who; readonly at: number } | undefined;
  return times.map((time): Spec => {
    const answering = previous !== undefined && localDay(previous.at) === localDay(time) ? previous.who : undefined;
    const from: Who = answering === undefined ? (random.next() < 0.5 ? "me" : "lilei") : answering === "me" ? "lilei" : "me";
    previous = { who: from, at: time };
    return { at: time, from, ...text(fill(pick(l(P2P_LINES, P2P_LINES_EN)), random, time)) };
  });
}

function p2pChat(l: L): ChatData {
  const random = rng(seedOf(DEMO.chats.p2p));
  const pick = freshPick(random, 18);
  const specs: Spec[] = [
    { at: at("2026-04-02", "10:12:00"), from: "lilei", ...text(l("帮我看下这个报错", "Can you take a look at this error?")) },
    { at: at("2026-04-02", "10:12:20"), from: "lilei", type: "image", content: { image_key: "img_v3_demo_error" } },
    { at: at("2026-04-02", "10:15:41"), from: "me", ...text(l("缓存目录没权限，改一下启动参数就好", "It can't write to the cache directory. Point it somewhere else with the startup flag and you're set.")) },
    { at: at("2026-04-07", "12:05:00"), from: "me", type: "image", content: { image_key: "img_v3_demo_lunch" } },
    { at: at("2026-04-07", "12:05:30"), from: "me", ...text(l("今天的午饭，楼下新开的", "Lunch today, from the new place downstairs")) },
    { id: "om_demo_p2p_voice", at: at("2026-04-14", "18:20:00"), from: "lilei", type: "audio", content: { file_key: "file_v3_demo_voice", duration: VOICE_MS } },
    { at: at("2026-04-16", "15:00:00"), from: "me", ...text(l("预算表发你了，帮我核一下", "Here's the budget. Could you double-check the numbers?")) },
    { at: at("2026-04-16", "15:00:30"), from: "me", type: "file", content: { file_key: "file_v3_demo_budget", file_name: l("Aurora 预算.csv", "Aurora Budget.csv") } },
    { at: at("2026-04-20", "11:40:00"), from: "lilei", type: "sticker", content: { file_key: "file_v3_demo_sticker" } },
    { at: at("2026-04-24", "14:10:00"), from: "me", ...text(l("这是 Priya，海外市场负责人，你可以直接找她", "This is Priya, she runs the international launch. Feel free to reach out to her directly.")) },
    { at: at("2026-04-24", "14:10:20"), from: "me", type: "share_user", content: { user_id: PEOPLE.priya.id } },
    {
      at: at("2026-04-28", "18:40:00"),
      from: "lilei",
      type: "location",
      content: l({ name: "望京 SOHO", longitude: "116.48", latitude: "39.99" }, { name: "Raffles Place MRT Station", longitude: "103.85", latitude: "1.28" }),
    },
    { at: at("2026-04-28", "18:40:15"), from: "lilei", ...text(l("在这儿等你", "I'm by the exit, see you in a bit")) },
    { at: at("2026-05-09", "11:00:00"), from: "lilei", type: "image", content: { image_key: "img_v3_demo_cat" } },
    { at: at("2026-05-09", "11:00:20"), from: "lilei", ...text(l("我家猫 [呲牙]", "Meet my cat [Grin]")) },
    ...p2pChatter(l, random, pick),
  ];
  const raw: Item = {
    avatar: "",
    chat_id: DEMO.chats.p2p,
    chat_mode: "p2p",
    chat_status: "normal",
    description: "",
    external: false,
    p2p_target_id: PEOPLE.lilei.id,
    tenant_key: TENANT,
  };
  const { listing, threads } = buildMessages({ raw, chatType: "p2p", members: ["me", "lilei"], prefix: "om_demo_p2p", specs });
  return { id: DEMO.chats.p2p, raw, members: ["me", "lilei"], listing, threads, merged: new Map(), cards: [], failures: [], extraMedia: [] };
}

function readingChat(l: L): ChatData {
  const topics: ReadonlyArray<{ day: string; from: Who; root: string; replies: ReadonlyArray<[Who, string]>; image?: string }> = [
    {
      day: "2026-04-03",
      from: "han",
      root: l("本月共读：《设计心理学》第一章，周五前读完来聊", "This month: The Design of Everyday Things. Read chapter 1 by Friday and we'll talk it over."),
      replies: [
        ["me", l("示能和意符这两个概念太有用了", "Affordances vs. signifiers is such a useful distinction.")],
        ["alice", "Chapter 1 made me rethink our settings page."],
        ["zhang", l("门把手的例子印象很深", "I'll never look at a door handle the same way again.")],
        ["han", l("下周继续第二章", "Chapter 2 next week.")],
      ],
    },
    {
      day: "2026-04-10",
      from: "alice",
      root: "Book pick: The Mythical Man-Month, chapter 2 discussion",
      replies: [
        ["priya", "Adding people to a late project still makes it later."],
        ["me", l("我们的发布排期正好可以对照一下", "Hits close to home with our launch schedule.")],
        ["alice", "Next week: chapter 3, The Surgical Team."],
      ],
    },
    {
      day: "2026-04-17",
      from: "zhang",
      root: l("《思考，快与慢》读后感，欢迎拍砖", "Finished Thinking, Fast and Slow. Hot takes welcome."),
      replies: [
        ["han", l("系统一和系统二的划分很直观", "The System 1 / System 2 split is so intuitive.")],
        ["me", l("锚定效应在定价页上很明显", "Anchoring is all over our pricing page.")],
        ["priya", "The planning fallacy chapter is very relevant to launches."],
        ["zhang", l("确实，我们的排期也有乐观偏差", "Guilty. Our estimates have the same optimism bias.")],
        ["alice", "Loved the part on loss aversion."],
        ["han", l("下次聊聊书里的实验设计", "Next time let's dig into how the experiments were set up.")],
      ],
    },
    {
      day: "2026-04-24",
      from: "priya",
      root: "Anyone read Shape Up? It's free online.",
      replies: [
        ["alice", "Yes! The appetite idea fits small teams well."],
        ["me", l("我们可以试试六周一个周期", "We could try six-week cycles.")],
      ],
    },
    {
      day: "2026-05-08",
      from: "me",
      root: l("下个月读什么？先提名，下周投票", "What should we read next month? Nominate now, vote next week."),
      image: "img_v3_demo_bookshelf",
      replies: [
        ["han", l("我提名《写给大家看的设计书》", "I nominate The Non-Designer's Design Book.")],
        ["alice", "The Design of Everyday Things, the full book this time?"],
        ["zhang", l("《人月神话》后半本", "The second half of The Mythical Man-Month.")],
        ["priya", "Thinking in Systems, please."],
        ["me", l("我把书架拍给大家参考", "Here's my shelf, in case it helps.")],
      ],
    },
  ];
  const specs = topics.flatMap((topic, i): Spec[] => {
    const thread = { id: `omt_demo_reading_${i + 1}`, root: `om_demo_reading_topic_${i + 1}` };
    const replies = topic.replies.map(([from, body], j): Spec => ({ at: at(topic.day, "14:00:00") + (j + 1) * 47 * 60_000, from, ...text(body), thread, threadOnly: true }));
    const image: Spec[] = topic.image === undefined ? [] : [{ at: at(topic.day, "18:30:00"), from: "me", type: "image", content: { image_key: topic.image }, thread, threadOnly: true }];
    return [{ id: thread.root, at: at(topic.day, "14:00:00"), from: topic.from, ...text(topic.root), thread: { id: thread.id } }, ...replies, ...image];
  });
  const raw = groupChat(DEMO.chats.reading, l("读书会 Reading club", "Book club"), "topic", "han", l("每周一本书 / one book a week", "What we're reading, one thread per book"));
  const members: Who[] = ["han", "me", "alice", "priya", "zhang"];
  const { listing, threads } = buildMessages({ raw, chatType: "group", members, prefix: "om_demo_reading", specs });
  return { id: DEMO.chats.reading, raw, members, listing, threads, merged: new Map(), cards: [], failures: [], extraMedia: [] };
}

// Already in English in both archives.
function engChat(l: L): ChatData {
  const random = rng(seedOf(DEMO.chats.eng));
  const pick = freshPick(random, 11);
  const specs: Spec[] = [
    { at: at("2026-04-06", "09:30:00"), from: "system", ...system("{from_user} created a group chat", nameOf(l, "alice")) },
    { at: at("2026-04-08", "10:00:00"), from: "alice", ...text("Home v2 for review, comments welcome.") },
    { at: at("2026-04-08", "10:00:20"), from: "alice", type: "image", content: { image_key: "img_v3_demo_figma_home" } },
    {
      at: at("2026-04-15", "17:30:00"),
      from: "alice",
      type: "post",
      content: {
        title: "Design review notes 04-15",
        content: [
          [{ tag: "text", text: "Decisions", style: ["bold"] }],
          [{ tag: "text", text: "1. Ship the new navigation." }],
          [{ tag: "text", text: "2. Night Mode rollout behind a flag." }],
          [{ tag: "a", href: "https://example.com/aurora/figma", text: "Figma file" }],
        ],
      },
    },
    { at: at("2026-04-21", "11:00:00"), from: "bob", type: "image", content: { image_key: "img_v3_demo_figma_settings" } },
    { at: at("2026-04-21", "11:00:40"), from: "bob", ...text("Settings page, second pass.") },
    { at: at("2026-04-21", "11:20:00"), from: "priya", ...mentioning(l, "@_user_1 the contrast on the toggles fails WCAG AA.", ["bob"]) },
    ...schedule(random, "2026-04-06", "2026-05-15", (_day, weekday) => (weekday === 0 || weekday === 6 ? 0 : random.next() < 0.6 ? 1 + random.int(3) : 0)).map(
      (time): Spec => ({ at: time, from: random.pick<Who>(["alice", "alice", "bob", "priya", "me", "han"]), ...text(fill(pick(DESIGN_LINES), random, time)) }),
    ),
  ];
  const raw = groupChat(DEMO.chats.eng, "Design reviews", "group", "alice", "Weekly design reviews for Aurora");
  const members: Who[] = ["alice", "bob", "priya", "me", "han"];
  const { listing, threads } = buildMessages({ raw, chatType: "group", members, prefix: "om_demo_eng", specs });
  return { id: DEMO.chats.eng, raw, members, listing, threads, merged: new Map(), cards: [], failures: [], extraMedia: [] };
}

function quietChat(l: L): ChatData {
  const specs: Spec[] = [
    { at: at("2026-04-07", "11:50:00"), from: "system", ...system("{from_user} created a group chat", nameOf(l, "zhang")) },
    { at: at("2026-04-07", "11:52:10"), from: "zhang", ...text(l("今天吃什么？", "Lunch plans?")) },
    { at: at("2026-04-07", "11:53:02"), from: "lilei", ...text(l("楼下新开的面馆 [色]", "That new ramen place downstairs [Drool]")) },
  ];
  const raw = groupChat(DEMO.chats.quiet, l("Aurora 午饭群", "Lunch crew"), "group", "zhang", "");
  const members: Who[] = ["zhang", "me", "lilei"];
  const { listing, threads } = buildMessages({ raw, chatType: "group", members, prefix: "om_demo_quiet", specs });
  return { id: DEMO.chats.quiet, raw, members, listing, threads, merged: new Map(), cards: [], failures: [], extraMedia: [] };
}

// ------------------------------------------------------------------- minutes

interface Turn {
  readonly ms: number;
  readonly who: Who;
  readonly text: string;
}

const clockOf = (ms: number): string => {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}.${pad(ms % 1000, 3)}`;
};

function renderTranscript(l: L, start: string, duration: string, keywords: readonly string[], turns: readonly Turn[]): string {
  return `${start} CST|${duration}\n\nKeywords:\n${keywords.join(", ")}\n\n` + turns.map((turn) => `${nameOf(l, turn.who)} ${clockOf(turn.ms)} \n${turn.text}\n\n`).join("");
}

const WEEKLY_MS = 25_000;
const weeklyTurns = (l: L): Turn[] => [
  { ms: 500, who: "me", text: l("大家好，我们开始周会。", "Morning, everyone. Let's get started.") },
  { ms: 4200, who: "alice", text: "Quick update on the beta rollout." },
  { ms: 6000, who: "alice", text: "We are at five percent, crash-free sessions are above 99.6." },
  { ms: 7800, who: "wang", text: l("好，灰度下周扩大到百分之二十。", "Good. Let's take it to twenty percent next week.") },
  { ms: 9400, who: "zhang", text: l("监控告警的阈值我已经调过了。", "I've already tuned the alert thresholds.") },
  { ms: 11000, who: "bob", text: "The dashboard now shows rollout by region." },
  { ms: 12600, who: "han", text: l("新手引导的设计稿周三定稿。", "Onboarding designs are final on Wednesday.") },
  { ms: 14100, who: "priya", text: "Japanese and German localization is done." },
  { ms: 15700, who: "lilei", text: l("安卓低端机启动耗时还偏高，我在查。", "Cold start on low-end Android is still slow. I'm on it.") },
  { ms: 17200, who: "me", text: l("这个问题列为发布阻塞项。", "Let's call that a launch blocker.") },
  { ms: 18600, who: "alice", text: l("Agreed, let's track it in the bug base.", "Agreed, let's track it in the bug tracker.") },
  { ms: 20000, who: "wang", text: l("发布会彩排定在五月十五日。", "The launch rehearsal is on May fifteenth.") },
  { ms: 21500, who: "bob", text: "I'll prepare the rollback plan." },
  { ms: 22900, who: "me", text: l("好的，今天就到这里，谢谢大家。", "Great, that's all for today. Thanks, everyone.") },
  { ms: 24000, who: "alice", text: l("Thanks everyone!", "Thanks, all!") },
];

const VOICE_HZ: Record<Who, number> = { me: 220, wang: 196, lilei: 175, han: 262, zhang: 165, alice: 294, bob: 147, priya: 330 };

// One tone per turn in the speaker's pitch, ending just before the next turn.
// A meeting whose turns lie minutes apart caps each one (`maxMs`), so the
// recording is speech and pauses rather than one long drone.
const tonesOf = (turns: readonly Turn[], durationMs: number, maxMs = Infinity): Tone[] =>
  turns.map((turn, i) => ({ startMs: turn.ms, endMs: Math.min((turns[i + 1]?.ms ?? durationMs) - 250, turn.ms + maxMs), hz: VOICE_HZ[turn.who] }));

const retroTurns = (l: L): Turn[] => [
  { ms: 3_200, who: "wang", text: l("我们开始复盘，先看数据。", "Let's start the retro. Numbers first.") },
  { ms: 95_400, who: "alice", text: "Day one: rollout reached 100% with no rollback." },
  { ms: 260_000, who: "zhang", text: l("崩溃率稳定在百分之零点一五。", "Crash rate held steady at zero point one five percent.") },
  { ms: 512_800, who: "bob", text: "The press release went out ten minutes late." },
  { ms: 780_000, who: "me", text: l("下次发布清单要提前一周冻结。", "Next time we freeze the launch checklist a week earlier.") },
  { ms: 1_105_600, who: "priya", text: l("Overseas downloads beat our forecast by twenty percent.", "International downloads beat our forecast by twenty percent.") },
  { ms: 1_420_000, who: "han", text: l("新手引导的完成率比预期高。", "More people finished onboarding than we expected.") },
  { ms: 1_740_300, who: "wang", text: l("复盘就到这里，行动项我会同步到群里。", "That's a wrap. I'll post the action items in the group.") },
];

interface MinuteDef {
  readonly token: string;
  readonly title: string;
  readonly day: string;
  readonly time: string;
  readonly durationMs: number;
  readonly durationLabel: string;
  readonly keywords: readonly string[];
  readonly turns: readonly Turn[];
  readonly summary: string;
  readonly todos: ReadonlyArray<{ content: string; is_done: boolean; todo_id: string }>;
  readonly chapters: ReadonlyArray<{ start: number; stop: number; title: string; summary: string }>;
  readonly recording?: string | undefined;
  readonly recordingFormat?: WavFormat | undefined;
  readonly recordingToneMs?: number | undefined;
}

const minutes = (l: L, edge: boolean): MinuteDef[] => [
  {
    token: DEMO.minutes.weekly,
    title: l("Aurora 周会", "Aurora weekly sync"),
    day: "2026-04-20",
    time: "10:00:00",
    durationMs: WEEKLY_MS,
    durationLabel: "25s",
    keywords: l(["发布", "灰度", "Aurora"], ["launch", "rollout", "Aurora"]),
    turns: weeklyTurns(l),
    summary: l(
      [
        "- **灰度进展**",
        "  - 当前灰度 **5%**，崩溃率正常",
        "  - 下周扩大到 20%",
        "- **风险**",
        "  - 安卓低端机启动耗时偏高，列为**发布阻塞项**",
        "  - 回滚预案由 Bob 负责",
        "- **安排**",
        "  - 发布会彩排 5 月 15 日",
      ],
      [
        "- **Rollout**",
        "  - Beta at **5%**, crash rate normal",
        "  - Going to 20% next week",
        "- **Risks**",
        "  - Slow cold start on low-end Android is a **launch blocker**",
        "  - Rollback plan owned by Bob",
        "- **Next up**",
        "  - Launch rehearsal on May 15",
      ],
    ).join("\n"),
    todos: [
      { content: l("李雷：定位安卓低端机启动耗时问题", "Leo: find what slows cold start on low-end Android"), is_done: false, todo_id: "demo_todo_1" },
      { content: l("Bob：准备回滚预案", "Bob: prepare the rollback plan"), is_done: true, todo_id: "demo_todo_2" },
    ],
    chapters: [
      { start: 0, stop: 9000, title: l("灰度进展", "Rollout progress"), summary: l("Beta 灰度 5%，指标健康，下周扩大到 20%。", "The beta is at 5% with healthy metrics and goes to 20% next week.") },
      { start: 9000, stop: 18000, title: l("监控与设计", "Monitoring and design"), summary: l("告警阈值已调整，新手引导周三定稿，本地化完成。", "Alert thresholds are tuned, onboarding designs land Wednesday, localization is done.") },
      { start: 18000, stop: 25000, title: l("发布会安排", "Launch prep"), summary: l("彩排定在 5 月 15 日，Bob 准备回滚方案。", "Rehearsal is on May 15, and Bob is preparing the rollback plan.") },
    ],
    recording: l("Aurora 周会-20260420.wav", "Aurora weekly sync-20260420.wav"),
  },
  {
    token: DEMO.minutes.retro,
    title: l("发布复盘 Retro", "Launch retro"),
    day: "2026-05-19",
    time: "15:00:00",
    durationMs: 1_800_000,
    durationLabel: "30min 0s",
    keywords: l(["复盘", "发布", "Retro"], ["retro", "launch", "press release"]),
    turns: retroTurns(l),
    summary: l(
      [
        "- **结果**",
        "  - 首日全量发布，**零回滚**",
        "  - 海外下载量超出预期 20%",
        "- **改进**",
        "  - 发布清单提前一周冻结",
        "  - 新闻稿发布流程要有备份负责人",
      ],
      [
        "- **Results**",
        "  - Full rollout on day one, **zero rollbacks**",
        "  - International downloads beat forecast by 20%",
        "- **To improve**",
        "  - Freeze the launch checklist a week earlier",
        "  - Give the press release a backup owner",
      ],
    ).join("\n"),
    todos: [{ content: l("王小明：同步复盘行动项", "Daniel: share the retro action items"), is_done: false, todo_id: "demo_todo_3" }],
    chapters: [
      { start: 0, stop: 600_000, title: l("发布数据", "Launch numbers"), summary: l("全量发布顺利，崩溃率 0.15%。", "The full rollout went smoothly, with a 0.15% crash rate.") },
      { start: 600_000, stop: 1_800_000, title: l("改进项", "What to improve"), summary: l("清单冻结提前，新闻稿流程补位。", "Freeze the checklist earlier and name a backup owner for the press release.") },
    ],
    // With edge cases this one is the Minute whose recording the account may
    // not export (2091005); in the showroom it plays like every other.
    recording: edge ? undefined : l("发布复盘 Retro-20260519.wav", "Launch retro-20260519.wav"),
    // Half an hour of audio, at the smallest shape a browser still plays, one
    // stretch of speech per transcript line.
    recordingFormat: WAV_QUIET,
    recordingToneMs: 30_000,
  },
];

// ---------------------------------------------------------------------- docs

const LAUNCH_PLAN_MD = `# Aurora 发布计划

> 本文档是 Aurora 1.0 发布的唯一事实来源。*最后更新：2026-04-03*

<callout emoji="bulb">
发布日定为 **2026-05-18**，灰度从 4 月 22 日开始。
</callout>

## 目标

1. 5 月 18 日全量发布 Aurora 1.0
2. 崩溃率低于 **0.2%**
   1. iOS 与 Android 分别统计
   2. 灰度期间每日复盘
3. 首周新增用户 10 万

## 里程碑

| 日期 | 里程碑 | 负责人 |
| --- | --- | --- |
| 04-10 | 功能冻结 | 王小明 |
| 04-22 | 灰度 5% | 张伟 |
| 05-06 | 灰度 50% | Alice Chen |
| 05-18 | 全量发布 | 林晓 |

## 发布清单

- [x] 发布说明定稿
- [x] 应用商店截图
- [ ] 回滚预案演练
- [ ] 客服话术培训

## 灰度配置

\`\`\`js
export const rollout = {
  stages: [5, 20, 50, 100],
  pauseWhen: { crashRate: 0.002 },
};
\`\`\`

## 架构

![架构图](https://example.invalid/arch.png)

<grid>
<column width-ratio="50">

**客户端**

- iOS / Android
- 桌面端

</column>
<column width-ratio="50">

**服务端**

- 推荐服务
- _同步服务_

</column>
</grid>

更多细节见 [技术方案](https://example.com/aurora/tech-design)。
`;

const ONBOARDING_MD = `# 新人入门指南

欢迎加入 Aurora 团队！这份指南帮你在**第一周**上手。

## 第一天

1. 领取电脑和测试机
2. 加入以下群聊
   - Aurora 发布项目组
   - Design reviews
     - 每周四下午评审
3. 阅读 [发布计划](https://example.com/aurora/plan)

<callout emoji="bulb">
有问题随时问你的 *buddy*，不要一个人卡住。
</callout>

## 开发环境

\`\`\`bash
git clone https://example.com/aurora/app.git
cd app && npm install
npm run dev
\`\`\`

> Tip: staging builds are published every morning at 9:00.

## 常用链接

| 名称 | 链接 |
| --- | --- |
| 设计稿 | [Figma](https://example.com/aurora/figma) |
| 监控 | [Dashboard](https://example.com/aurora/dashboard) |

## 第一周清单

- [x] 完成账号开通
- [ ] 提交第一个 PR
- [ ] 参加一次灰度值班

<grid>
<column width-ratio="50">

**产品**：王小明

</column>
<column width-ratio="50">

**工程**：张伟

</column>
</grid>

![团队合影](https://example.invalid/team.png)
`;

const LAUNCH_PLAN_MD_EN = `# Aurora Launch Plan

> The single source of truth for the Aurora 1.0 launch. *Last updated: 2026-04-03*

<callout emoji="bulb">
Launch day is **2026-05-18**. The staged rollout starts on April 22.
</callout>

## Goals

1. Ship Aurora 1.0 to everyone on May 18
2. Keep the crash rate under **0.2%**
   1. Tracked separately for iOS and Android
   2. Reviewed every day during the rollout
3. 100,000 new users in the first week

## Milestones

| Date | Milestone | Owner |
| --- | --- | --- |
| 04-10 | Feature freeze | Daniel Wong |
| 04-22 | Rollout to 5% | Marcus Webb |
| 05-06 | Rollout to 50% | Alice Chen |
| 05-18 | Rollout to 100% | Jamie Lin |

## Launch checklist

- [x] Release notes signed off
- [x] App Store screenshots
- [ ] Rollback drill
- [ ] Support team briefing

## Rollout config

\`\`\`js
export const rollout = {
  stages: [5, 20, 50, 100],
  pauseWhen: { crashRate: 0.002 },
};
\`\`\`

## Architecture

![Architecture diagram](https://example.invalid/arch.png)

<grid>
<column width-ratio="50">

**Clients**

- iOS / Android
- Desktop

</column>
<column width-ratio="50">

**Services**

- Recommendations
- _Sync_

</column>
</grid>

The [technical design](https://example.com/aurora/tech-design) has the details.
`;

const ONBOARDING_MD_EN = `# New Hire Guide

Welcome to the Aurora team! This guide gets you up and running in your **first week**.

## Day one

1. Pick up your laptop and test devices
2. Join these chats
   - Aurora Launch
   - Design reviews
     - Reviews are Thursday afternoons
3. Read the [launch plan](https://example.com/aurora/plan)

<callout emoji="bulb">
Stuck on something? Ask your *buddy*. Nobody expects you to figure it out alone.
</callout>

## Dev setup

\`\`\`bash
git clone https://example.com/aurora/app.git
cd app && npm install
npm run dev
\`\`\`

> Tip: staging builds are published every morning at 9:00.

## Useful links

| What | Link |
| --- | --- |
| Designs | [Figma](https://example.com/aurora/figma) |
| Monitoring | [Dashboard](https://example.com/aurora/dashboard) |

## First-week checklist

- [x] Accounts set up
- [ ] Open your first PR
- [ ] Shadow a rollout on-call shift

<grid>
<column width-ratio="50">

**Product**: Daniel Wong

</column>
<column width-ratio="50">

**Engineering**: Marcus Webb

</column>
</grid>

![Team photo](https://example.invalid/team.png)
`;

interface DocEntry {
  readonly source: "drive" | "wiki";
  readonly type: string;
  readonly token: string;
  readonly title: string;
  readonly raw: Item;
  readonly dir: string;
  readonly base: string;
  readonly targets: readonly string[];
  readonly body?: string | Buffer;
  // A Base's one table, as `bitable` saves it: <base>.base/<table_id>.records.json.
  readonly table?: { readonly path: string; readonly data: Item } | undefined;
}

// The bug tracker Base: one table, four fields and the rows the team filed
// during the launch. The export and the saved records say the same thing.
function bugTable(l: L): { rows: string[][]; data: Item } {
  const table = { table_id: "tbl_demo_bugs", revision: 7, name: l("缺陷", "Bugs") };
  const fields: ReadonlyArray<readonly [string, string, number]> = [
    [l("标题", "Title"), "fld_demo_title", 1],
    [l("状态", "Status"), "fld_demo_status", 3],
    [l("负责人", "Owner"), "fld_demo_owner", 1],
    [l("优先级", "Priority"), "fld_demo_priority", 3],
  ];
  const records: ReadonlyArray<readonly [string, string, Who, string]> = [
    [l("安卓低端机冷启动超过 3 秒", "Cold start over 3s on low-end Android"), l("处理中", "In progress"), "lilei", "P0"],
    [l("夜间模式下搜索框对比度不足", "Search bar contrast fails in night mode"), l("待修复", "To do"), "han", "P1"],
    [l("iOS 17 分享面板偶现崩溃", "Share sheet crashes on iOS 17"), l("已修复", "Fixed"), "zhang", "P0"],
    [l("日语文案超出按钮宽度", "Japanese copy overflows the button"), l("已修复", "Fixed"), "priya", "P2"],
  ];
  const cells = records.map(([title, status, owner, priority]) => [title, status, nameOf(l, owner), priority]);
  return {
    rows: [fields.map(([name]) => name), ...cells],
    data: {
      table,
      fields: fields.map(([name, id, type]) => ({ field_id: id, field_name: name, type, is_primary: id === "fld_demo_title", property: null })),
      records: cells.map((row, i) => ({
        record_id: `rec_demo_${String(i + 1).padStart(3, "0")}`,
        fields: Object.fromEntries(fields.map(([name], column) => [name, row[column] ?? ""])),
      })),
    },
  };
}

// A docx export keeps an image as a link back into Feishu, which the workbench
// can only name, never show. The showroom's documents therefore carry none;
// with edge cases they do, to show how such a line reads.
const withoutRemoteImages = (markdown: string): string => markdown.replaceAll(/^!\[[^\]]*\]\(https?:[^)]*\)\n\n?/gmu, "");

function docEntries(l: L, edge: boolean): DocEntry[] {
  const seconds = (day: string, time: string): string => String(unixSeconds(at(day, time)));
  const drive = (token: string, name: string, type: string, owner: Who, created: string, modified: string): Item => ({
    name,
    token,
    type,
    created_time: created,
    modified_time: modified,
    owner_id: PEOPLE[owner].id,
    parent_token: "demo_folder_aurora",
    url: `https://example.invalid/${type}/${token}`,
  });
  const projectDir = l("drive/Aurora 项目", "drive/Aurora");
  const wikiDir = l("wiki/团队空间/入门", "wiki/Team space/Getting started");
  const plan = l("Aurora 发布计划", "Aurora Launch Plan");
  const designs = l("设计稿", "Designs");
  const bugs = l("Aurora 缺陷跟踪", "Aurora Bug Tracker");
  const guide = l("新人入门指南", "New Hire Guide");
  const table = bugTable(l);
  const markdown = (text: string): string => (edge ? text : withoutRemoteImages(text));
  return [
    {
      source: "drive",
      type: "docx",
      token: DEMO.docToken,
      title: plan,
      raw: drive(DEMO.docToken, plan, "docx", "wang", seconds("2026-04-01", "11:00:00"), seconds("2026-04-03", "16:30:00")),
      dir: projectDir,
      base: plan,
      targets: [`docs/${projectDir}/${plan}.docx`, `docs/${projectDir}/${plan}.md`],
      body: markdown(l(LAUNCH_PLAN_MD, LAUNCH_PLAN_MD_EN)),
    },
    {
      source: "drive",
      type: "file",
      token: "demo_file_launch_brief",
      title: "Aurora Launch Brief.pdf",
      raw: drive("demo_file_launch_brief", "Aurora Launch Brief.pdf", "file", "alice", seconds("2026-04-09", "15:00:00"), seconds("2026-04-09", "15:00:00")),
      dir: projectDir,
      base: "Aurora Launch Brief",
      targets: [`docs/${projectDir}/Aurora Launch Brief.pdf`],
      body: encodePdf(["Aurora Launch Brief", "Audience: press and partners.", "Launch date: 2026-05-18."]),
    },
    {
      source: "drive",
      type: "folder",
      token: "demo_folder_design",
      title: designs,
      raw: drive("demo_folder_design", designs, "folder", "han", seconds("2026-04-02", "10:00:00"), seconds("2026-04-27", "11:00:00")),
      dir: projectDir,
      base: designs,
      targets: [],
    },
    {
      source: "drive",
      type: "bitable",
      token: "demo_bitable_bugs",
      title: bugs,
      raw: drive("demo_bitable_bugs", bugs, "bitable", "zhang", seconds("2026-04-10", "09:00:00"), seconds("2026-05-19", "17:00:00")),
      dir: projectDir,
      base: bugs,
      targets: [`docs/${projectDir}/${bugs}.xlsx`],
      // With edge cases the account may not export this Base (91403), so
      // neither the sheet nor its records are on disk.
      ...(edge ? {} : { body: encodeXlsx(bugs, table.rows), table: { path: `docs/${projectDir}/${bugs}.base/tbl_demo_bugs.records.json`, data: table.data } }),
    },
    {
      source: "wiki",
      type: "docx",
      token: "demo_doc_onboarding",
      title: guide,
      raw: {
        title: guide,
        node_token: "demo_wiki_node_onboarding",
        obj_token: "demo_doc_onboarding",
        obj_type: "docx",
        space_id: "demo_space_team",
        obj_create_time: seconds("2026-04-02", "14:00:00"),
        obj_edit_time: seconds("2026-04-08", "10:30:00"),
        node_type: "origin",
        has_child: false,
        creator: PEOPLE.zhang.id,
        owner: PEOPLE.zhang.id,
        parent_node_token: "demo_wiki_node_start",
        url: "https://example.invalid/wiki/demo_wiki_node_onboarding",
      },
      dir: wikiDir,
      base: guide,
      targets: [`docs/${wikiDir}/${guide}.docx`, `docs/${wikiDir}/${guide}.md`],
      body: markdown(l(ONBOARDING_MD, ONBOARDING_MD_EN)),
    },
  ];
}

// -------------------------------------------------------------------- writer

async function assertFreshTarget(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (entries.length > 0) throw new DemoTargetError(`${dir} is not empty; larkive demo writes only into a new or empty directory`);
}

const json = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
const jsonl = (items: readonly unknown[]): string => items.map((item) => JSON.stringify(item) + "\n").join("");

export async function writeDemoArchive(dir: string, lang: Lang, options: DemoOptions = {}): Promise<void> {
  await assertFreshTarget(dir);
  const l = picker(lang);
  const edge = options.edgeCases === true;
  const put = async (path: string, data: string | Uint8Array): Promise<number> => {
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return typeof data === "string" ? Buffer.byteLength(data) : data.length;
  };

  await put(
    "larkive.json",
    json({ format: 1, account: { open_id: DEMO.ownerOpenId, union_id: "on_demo_me", tenant_key: TENANT }, created_at: iso(RUN_START), larkive_version: "0.1.0", lark_cli_version: "1.0.100" }),
  );

  const chats = [launchChat(l, edge), p2pChat(l), readingChat(l), engChat(l), quietChat(l)];
  await put("chats.json", json(chats.map((chat) => chat.raw)));

  const media = assets(l);
  const counts = { chats_total: chats.length, chats_done: chats.length, messages: 0, threads: 0, merged: 0, media: 0, media_bytes: 0, failures: 0, errors: 0 };
  for (const [i, chat] of chats.entries()) {
    const base = `chats/${chat.id}`;
    const cursor = Math.max(...chat.listing.map((item) => Number(item.create_time)));
    await put(`${base}/chat.json`, json({ chat: chat.raw, sync: { synced_at: iso(RUN_START + (i + 1) * 9_250), cursor_ms: cursor } }));
    const months = new Map<string, Item[]>();
    for (const item of chat.listing) {
      const month = monthOf(Number(item.create_time));
      months.set(month, [...(months.get(month) ?? []), item]);
    }
    for (const [month, items] of months) await put(`${base}/messages/${month}.jsonl`, jsonl(items));
    for (const [threadId, items] of chat.threads) await put(`${base}/threads/${threadId}.jsonl`, jsonl(items));
    for (const [messageId, data] of chat.merged) await put(`${base}/merged/${messageId}.json`, json(data));
    if (chat.cards.length > 0) await put(`${base}/cards.jsonl`, jsonl(chat.cards));
    if (chat.failures.length > 0) await put(`${base}/failures.jsonl`, jsonl(chat.failures));
    await put(`${base}/pins.json`, json([]));
    if (chat.raw.chat_mode !== "p2p") {
      await put(
        `${base}/announcement.json`,
        json({
          content: l(`欢迎加入${String(chat.raw.name ?? "")}。`, `Welcome to ${String(chat.raw.name ?? "")}!`),
          create_time: String(unixSeconds(RUN_START - 30 * DAY_MS)),
          update_time: String(unixSeconds(RUN_START - 30 * DAY_MS)),
          owner_id: DEMO.ownerOpenId,
          owner_id_type: "open_id",
          modifier_id: DEMO.ownerOpenId,
          modifier_id_type: "open_id",
          revision: "1",
        }),
      );
    }
    await put(
      `${base}/members.json`,
      json({
        fetched_at: RUN_START + (i + 1) * 9_000,
        member_total: chat.members.length,
        items: chat.members.map((who) => ({ member_id: PEOPLE[who].id, member_id_type: "open_id", name: nameOf(l, who), tenant_key: TENANT })),
      }),
    );

    // Write exactly what verify expects, through the same derivation.
    if (!isChatId(chat.id)) throw new Error(`demo chat id ${chat.id} is not a valid id`);
    const state = await readChatState(dir, chat.id);
    const keys = [...[...state.media.values()].filter((need) => need.state === "missing").map((need) => need.key), ...chat.extraMedia];
    for (const key of keys) {
      const asset = media[key];
      if (asset === undefined) throw new Error(`demo archive references ${key} but has no asset for it`);
      counts.media++;
      counts.media_bytes += await put(`${base}/media/${key}.${asset.ext}`, asset.bytes());
    }
    counts.messages += chat.listing.length;
    counts.threads += chat.threads.size;
    counts.merged += chat.merged.size;
    counts.failures += chat.failures.length;
  }

  const recordingAt = unixSeconds(RUN_START + 150_000);
  const recordings: Item[] = [];
  const meetings = minutes(l, edge);
  for (const minute of meetings) {
    const createTime = at(minute.day, minute.time);
    const base = `minutes/${minute.token}`;
    await put(
      `${base}/minute.json`,
      json({
        minute: {
          token: minute.token,
          title: minute.title,
          create_time: String(createTime),
          duration: String(minute.durationMs),
          owner_id: DEMO.ownerOpenId,
          url: `https://example.invalid/minutes/${minute.token}`,
          cover: "",
          status: 0,
        },
      }),
    );
    await put(
      `${base}/detail.json`,
      json({
        minutes: [
          {
            minute_token: minute.token,
            title: minute.title,
            note_id: "",
            artifacts: {
              summary: minute.summary,
              todos: minute.todos,
              chapters: minute.chapters.map((chapter) => ({ start_ms: String(chapter.start), stop_ms: String(chapter.stop), title: chapter.title, summary_content: chapter.summary })),
              keywords: minute.keywords,
              transcript_file: "transcript.txt",
            },
          },
        ],
      }),
    );
    await put(`${base}/transcript.txt`, renderTranscript(l, `${minute.day} ${minute.time}`, minute.durationLabel, minute.keywords, minute.turns));
    if (minute.recording !== undefined) {
      const size = await put(`${base}/${minute.recording}`, encodeWav(minute.durationMs, tonesOf(minute.turns, minute.durationMs, minute.recordingToneMs), minute.recordingFormat));
      recordings.push({ token: minute.token, file: minute.recording, size_bytes: size, at: recordingAt });
    }
  }
  await put(
    "minutes/index.json",
    json(
      meetings.map((minute) => ({
        token: minute.token,
        display_info: minute.title,
        meta_data: { app_link: `https://example.invalid/minutes/${minute.token}`, description: `${minute.day} ${minute.time.slice(0, 5)} · ${nameOf(l, "me")}` },
      })),
    ),
  );
  await put("minutes/recordings.jsonl", jsonl(recordings));
  if (edge) {
    await put(
      "minutes/recordings_failures.jsonl",
      jsonl([
        {
          token: DEMO.minutes.retro,
          error: {
            type: "authorization",
            subtype: "permission_denied",
            code: 2091005,
            message: "user lacks permission for the requested resource",
            hint: "check the resource owner has granted access to this user",
          },
          at: recordingAt + 4,
        },
      ]),
    );
  }

  const docs = docEntries(l, edge);
  const docFailures: Item[] = [];
  for (const doc of docs) {
    for (const target of doc.targets) {
      if (doc.body === undefined) continue;
      if (target.endsWith(".docx") && typeof doc.body === "string") await put(target, encodeDocx(doc.body));
      else if (!target.endsWith(".docx")) await put(target, doc.body);
    }
    if (doc.table !== undefined) await put(doc.table.path, json(doc.table.data));
    if (["docx", "doc", "sheet", "slides", "file"].includes(doc.type)) await put(`docs/${doc.dir}/${doc.base}.comments.json`, json([]));
    if (doc.type === "bitable" && edge) {
      // With edge cases the demo shows what a Base the account may not export looks like.
      const error = { exitCode: 1, type: "authorization", subtype: "permission_denied", code: 91403, message: "no permission to export this Base" };
      const at = iso(RUN_START + 170_000);
      docFailures.push({ token: doc.token, type: doc.type, format: "xlsx", path: doc.targets[0], error, at });
      docFailures.push({ token: doc.token, type: doc.type, format: "tables", path: `docs/${doc.dir}/${doc.base}.base`, error, at });
    }
  }
  await put("docs/index.jsonl", jsonl(docs.map(({ body: _body, table: _table, ...entry }) => entry)));
  if (docFailures.length > 0) await put("docs/failures.jsonl", jsonl(docFailures));

  // Extras: nothing pinned, flagged, scheduled or assigned, but backed up.
  await put("im/flags.json", json({ flag_items: [], delete_flag_items: [], messages: [], has_more: false, page_token: "" }));
  await put("calendar/calendars.json", json([]));
  await put("tasks/my_tasks.jsonl", "");
  await put("tasks/tasklists.jsonl", "");

  await put("people/names.json", json(Object.fromEntries(Object.values(PEOPLE).map((person) => [person.id, l(person.zh, person.en)]).sort(([a], [b]) => ((a ?? "") < (b ?? "") ? -1 : 1)))));
  await put("HOW_TO_OPEN.html", entryPageHtml(lang));

  const launch = chats[0];
  const findItem = (id: string): Item | undefined => launch?.listing.find((item) => item.message_id === id);
  const csvRow = (id: string, risk: string, kind: string, fileName: string, reason: string, key: string): string => {
    const item = findItem(id);
    const sender = item?.sender;
    const who = Object.values(PEOPLE).find((person) => typeof sender === "object" && sender !== null && "id" in sender && person.id === sender.id);
    return [cstMinute(Number(item?.create_time)), risk, String(launch?.raw.name), who === undefined ? "" : l(who.zh, who.en), kind, fileName, reason, key].join(",");
  };
  // What the account would lose if Feishu expired it: every permanent media
  // failure, plus the folders no API can download, which is why this list can
  // hold more rows than the chats section's table of recorded failures.
  await put(
    "reports/manual-save-list.csv",
    [
      "time (GMT+8),at risk after expiry,chat,sender,kind,file name,reason,key",
      ...(edge
        ? [
            csvRow(KICKOFF_ID, "yes", "video", l("Aurora 发布预告.mp4", "Aurora launch teaser.mp4"), "Downloaded file size exceeds limit.", VIDEO_KEY),
            csvRow(DELETED_IMAGE_ID, "no", "image", "", "resource deleted", DELETED_IMAGE_KEY),
          ]
        : []),
      csvRow(FOLDER_MESSAGE_ID, "yes", "folder", l("设计稿", "Designs"), "folders cannot be downloaded", "file_v3_demo_folder_design"),
    ].join("\n") + "\n",
  );

  await put(
    `runs/${iso(RUN_START).replaceAll(":", "-")}.json`,
    json({
      started_at: iso(RUN_START),
      finished_at: iso(RUN_END),
      duration_ms: RUN_END - RUN_START,
      status: "completed",
      versions: { larkive_version: "0.1.0", lark_cli_version: "1.0.100" },
      options: { modules: ["chats", "people", "minutes", "recordings", "docs", "extras"], chats: "all", concurrency: 4, media: true },
      counts: { chats: counts },
      skipped: [],
      permanent_failures: chats.flatMap((chat) => chat.failures.map((failure) => ({ ...failure, chat_id: chat.id }))),
      errors: [],
    }),
  );
}

