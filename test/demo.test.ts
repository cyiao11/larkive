import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { crc32, inflateSync } from "node:zlib";
import { DEMO, type DemoOptions, DemoTargetError, writeDemoArchive } from "../src/demo.ts";
import { type Lang, LANGS } from "../src/lang.ts";
import { verifyArchive } from "../src/verify.ts";
import { contents, larkive, snapshot, tempDir } from "./helpers.ts";

type Item = { readonly [key: string]: unknown };

const KNOWN_TYPES = [
  "text", "post", "image", "file", "audio", "media", "sticker", "folder", "merge_forward", "interactive", "system", "todo",
  "share_chat", "share_user", "video_chat", "location", "calendar", "share_calendar_event", "vote", "hongbao",
];
const MSG_TYPES = [...KNOWN_TYPES, "demo_future_type"];

const EDGE: DemoOptions = { edgeCases: true };

async function demoArchive(lang: Lang, options?: DemoOptions): Promise<string> {
  const dir = await tempDir("larkive-demo-");
  await writeDemoArchive(dir, lang, options);
  return dir;
}

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));
const readLines = async (path: string): Promise<Item[]> =>
  (await readFile(path, "utf8")).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Item);
const list = async (dir: string): Promise<string[]> => readdir(dir).catch(() => []);

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  }
  return out.sort();
}

// Every stored message item: chat listings, thread files and merged sub-items.
async function allMessages(root: string): Promise<Item[]> {
  const items: Item[] = [];
  for (const chat of await list(join(root, "chats"))) {
    const dir = join(root, "chats", chat);
    for (const name of await list(join(dir, "messages"))) items.push(...(await readLines(join(dir, "messages", name))));
    for (const name of await list(join(dir, "threads"))) items.push(...(await readLines(join(dir, "threads", name))));
    for (const name of await list(join(dir, "merged"))) items.push(...((await readJson(join(dir, "merged", name))) as { items: Item[] }).items);
  }
  return items;
}

const bodyOf = (item: Item): string => String((item.body as Item).content);
const containing = (messages: readonly Item[], needle: string): Set<string> =>
  new Set(messages.filter((item) => bodyOf(item).toLowerCase().includes(needle.toLowerCase())).map((item) => String(item.message_id)));
const textFiles = async (dir: string): Promise<string[]> => (await filesUnder(dir)).filter((path) => /\.(json|jsonl|txt|md|csv)$/.test(path));

function parsePng(bytes: Buffer): { width: number; height: number } {
  assert.deepEqual([...bytes.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const idat: Buffer[] = [];
  let width = 0;
  let height = 0;
  for (let offset = 8; offset < bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    assert.equal(bytes.readUInt32BE(offset + 8 + length), crc32(bytes.subarray(offset + 4, offset + 8 + length)), `${type} crc`);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      assert.deepEqual([...data.subarray(8)], [8, 2, 0, 0, 0]);
    }
    if (type === "IDAT") idat.push(data);
    offset += 12 + length;
  }
  assert.equal(inflateSync(Buffer.concat(idat)).length, height * (1 + width * 3));
  return { width, height };
}

function wavDurationMs(bytes: Buffer): number {
  assert.equal(bytes.toString("latin1", 0, 4), "RIFF");
  assert.equal(bytes.toString("latin1", 8, 16), "WAVEfmt ");
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt16LE(20), 1, "PCM");
  assert.equal(bytes.readUInt16LE(22), 1, "mono");
  const rate = bytes.readUInt32LE(24);
  const bits = bytes.readUInt16LE(34);
  // Browsers play no slower than 3 kHz, and a WAV holds 8- or 16-bit samples.
  assert.ok(rate >= 3000 && rate <= 48_000, `${rate} Hz`);
  assert.ok(bits === 8 || bits === 16, `${bits} bits`);
  assert.equal(bytes.readUInt16LE(32), bits / 8);
  assert.equal(bytes.readUInt32LE(28), rate * (bits / 8));
  assert.equal(bytes.toString("latin1", 36, 40), "data");
  const size = bytes.readUInt32LE(40);
  assert.equal(size, bytes.length - 44);
  return (size / (rate * (bits / 8))) * 1000;
}

function assertValidPdf(bytes: Buffer): void {
  const text = bytes.toString("latin1");
  assert.ok(text.startsWith("%PDF-1."));
  assert.ok(text.endsWith("%%EOF\n"));
  const xref = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
  assert.ok(text.startsWith("xref\n", xref), "startxref points at the xref table");
  const entries = text.slice(xref).split("\n").slice(2).filter((line) => /^\d{10} \d{5} [fn] $/.test(line));
  assert.ok(entries.length > 1);
  entries.forEach((entry, objectNumber) => {
    if (entry.endsWith("n ")) assert.ok(text.startsWith(`${objectNumber} 0 obj`, Number(entry.slice(0, 10))), `xref entry ${objectNumber}`);
  });
}

for (const lang of LANGS) {
  test(`${lang}: the edge-case archive verifies complete in every module, with its recorded permanent failures`, async () => {
    const dir = await demoArchive(lang, EDGE);
    const result = await verifyArchive(dir);
    assert.deepEqual(result.modules.filter((module) => !module.complete).map((module) => module.id), []);
    assert.equal(result.complete, true);
    const units = (id: string, label: string) => result.modules.find((module) => module.id === id)?.units.find(([name]) => name === label)?.[1];
    assert.deepEqual(units("chats", "chats"), { expected: 5, present: 5, failed: 0, missing: 0 });
    assert.equal(units("chats", "media")?.failed, 2);
    assert.equal(units("recordings", "recordings")?.failed, 1);
    assert.equal(units("docs", "bases")?.failed, 1);
  });

  test(`${lang}: the edge-case archive contains every message type`, async () => {
    const types = new Set((await allMessages(await demoArchive(lang, EDGE))).map((item) => item.msg_type));
    assert.deepEqual(MSG_TYPES.filter((type) => !types.has(type)), []);
  });

  // The showroom is what `larkive demo`, the README screenshots and the online
  // demo show: the product working, with nothing to explain away.
  test(`${lang}: the showroom archive has no failure of any kind and no unknown message type`, async () => {
    const dir = await demoArchive(lang);
    const failureFiles = (await filesUnder(dir)).filter((path) => /failures\.jsonl$/.test(path)).map((path) => relative(dir, path));
    assert.deepEqual(failureFiles, [], "no failure file is written");

    const result = await verifyArchive(dir);
    assert.equal(result.complete, true);
    const failed = result.modules.flatMap((module) => module.units.filter(([, counts]) => counts.failed > 0).map(([name]) => `${module.id}/${name}`));
    assert.deepEqual(failed, [], "nothing is recorded as permanently failed");
    const missing = result.modules.flatMap((module) => module.units.filter(([, counts]) => counts.missing > 0).map(([name]) => `${module.id}/${name}`));
    assert.deepEqual(missing, [], "nothing is missing either");

    const types = new Set((await allMessages(dir)).map((item) => String(item.msg_type)));
    assert.deepEqual([...types].filter((type) => !KNOWN_TYPES.includes(type)).sort(), []);

    // Every Minute plays, and every document the index lists is on disk.
    const recorded = new Set((await readLines(join(dir, "minutes", "recordings.jsonl"))).map((line) => String(line.token)));
    assert.deepEqual([...Object.values(DEMO.minutes)].filter((token) => !recorded.has(token)), []);
    for (const entry of await readLines(join(dir, "docs", "index.jsonl"))) {
      for (const target of entry.targets as string[]) assert.ok(((await readFile(join(dir, target))).length ?? 0) > 0, target);
    }
    // The one row left in the manual-save list is the folder no API can download.
    const csv = (await readFile(join(dir, "reports", "manual-save-list.csv"), "utf8")).split("\n").filter(Boolean);
    assert.equal(csv.length, 2, csv.join(" | "));
    assert.match(csv[1] ?? "", /,folder,/);
  });

  test(`${lang}: demo images are valid, distinct PNGs and audio durations match what messages and Minutes declare`, async () => {
    const dir = await demoArchive(lang);
    const media = (await filesUnder(join(dir, "chats"))).filter((path) => path.includes(`${sep}media${sep}`));
    const pngs = media.filter((path) => path.endsWith(".png"));
    assert.ok(pngs.length >= 10);
    const seen = new Set<string>();
    for (const path of pngs) {
      const bytes = await readFile(path);
      const { width, height } = parsePng(bytes);
      assert.ok(width >= 64 && width <= 320 && height >= 48 && height <= 200, `${path} is ${width}x${height}`);
      seen.add(bytes.toString("base64"));
    }
    assert.equal(seen.size, pngs.length, "every image differs");

    // A voice message and the launch video play for exactly as long as they say.
    const audio = (await allMessages(dir)).filter((item) => item.msg_type === "audio" || item.msg_type === "media");
    assert.ok(audio.length >= 2);
    for (const item of audio) {
      const content = JSON.parse(bodyOf(item)) as { file_key: string; duration: number };
      const file = join(dir, "chats", String(item.chat_id), "media", `${content.file_key}.wav`);
      assert.equal(wavDurationMs(await readFile(file)), content.duration);
    }

    const recordings = await readLines(join(dir, "minutes", "recordings.jsonl"));
    assert.ok(recordings.length > 0);
    for (const recording of recordings) {
      const minute = (await readJson(join(dir, "minutes", String(recording.token), "minute.json"))) as { minute: { duration: string } };
      const bytes = await readFile(join(dir, "minutes", String(recording.token), String(recording.file)));
      assert.equal(bytes.length, recording.size_bytes);
      assert.equal(wavDurationMs(bytes), Number(minute.minute.duration));
    }
  });

  test(`${lang}: every transcript timestamp falls inside its recording`, async () => {
    const dir = await demoArchive(lang);
    for (const token of Object.values(DEMO.minutes)) {
      const transcript = await readFile(join(dir, "minutes", token, "transcript.txt"), "utf8");
      const minute = (await readJson(join(dir, "minutes", token, "minute.json"))) as { minute: { duration: string } };
      const durationMs = Number(minute.minute.duration);
      assert.match(transcript, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d CST\|[^\n]+\n\nKeywords:\n.+\n\n/);
      const stamps = [...transcript.matchAll(/^.+ (\d\d):(\d\d):(\d\d)\.(\d{3}) $/gm)].map(
        ([, h, m, s, ms]) => Number(h) * 3_600_000 + Number(m) * 60_000 + Number(s) * 1000 + Number(ms),
      );
      assert.ok(stamps.length >= 8, `${token} has ${stamps.length} lines`);
      for (const stamp of stamps) assert.ok(stamp >= 0 && stamp < durationMs, `${token}: ${stamp} outside ${durationMs}`);
    }
    const weekly = await readFile(join(dir, "minutes", DEMO.minutes.weekly, "transcript.txt"), "utf8");
    assert.ok(weekly.split("\n").filter((line) => / \d\d:\d\d:\d\d\.\d{3} $/.test(line)).length >= 15);
  });

  test(`${lang}: every docs index target exists or is a recorded failure, and PDFs have correct xref offsets`, async () => {
    const dir = await demoArchive(lang, EDGE);
    const entries = await readLines(join(dir, "docs", "index.jsonl"));
    assert.deepEqual([...new Set(entries.map((entry) => entry.type))].sort(), ["bitable", "docx", "file", "folder"]);
    assert.deepEqual([...new Set(entries.map((entry) => entry.source))].sort(), ["drive", "wiki"]);
    const failed = new Set((await readLines(join(dir, "docs", "failures.jsonl"))).map((line) => line.path));
    for (const entry of entries) {
      for (const target of entry.targets as string[]) {
        if (failed.has(target)) continue;
        const bytes = await readFile(join(dir, target));
        assert.ok(bytes.length > 0, target);
        if (target.endsWith(".pdf")) assertValidPdf(bytes);
      }
    }
    const mediaPdfs = (await filesUnder(join(dir, "chats"))).filter((path) => path.endsWith(".pdf"));
    assert.ok(mediaPdfs.length > 0);
    for (const path of mediaPdfs) assertValidPdf(await readFile(path));
  });

  test(`${lang}: DEMO ids and search phrases resolve in the archive`, async () => {
    const dir = await demoArchive(lang);
    const manifest = (await readJson(join(dir, "larkive.json"))) as { account: { open_id: string } };
    assert.equal(manifest.account.open_id, DEMO.ownerOpenId);
    const chats = (await readJson(join(dir, "chats.json"))) as Item[];
    assert.deepEqual(chats.map((chat) => chat.chat_id).sort(), Object.values(DEMO.chats).sort());

    const messages = await allMessages(dir);
    const byId = new Map(messages.map((item) => [String(item.message_id), item]));
    assert.ok((await readLines(join(dir, "chats", DEMO.chats.launch, "threads", `${DEMO.threadId}.jsonl`))).length > 2);
    assert.equal(byId.get(DEMO.mergeForwardId)?.msg_type, "merge_forward");
    const quote = byId.get(DEMO.quoteReplyId);
    assert.ok(quote !== undefined && typeof quote.parent_id === "string" && byId.has(quote.parent_id) && quote.thread_id === undefined);
    for (const token of Object.values(DEMO.minutes)) await readFile(join(dir, "minutes", token, "minute.json"));
    assert.ok((await readLines(join(dir, "docs", "index.jsonl"))).some((entry) => entry.token === DEMO.docToken));

    const { uniquePhrase, commonWord } = DEMO[lang];
    assert.equal(containing(messages, uniquePhrase).size, 1);
    assert.ok(uniquePhrase.length >= 4);
    let occurrences = 0;
    for (const path of await textFiles(dir)) occurrences += (await readFile(path, "utf8")).split(uniquePhrase).length - 1;
    assert.equal(occurrences, 1, "the unique phrase appears nowhere but its one message");
    assert.ok(containing(messages, commonWord).size >= 3);
    for (const part of ["minutes", "docs"]) {
      const texts = await Promise.all((await textFiles(join(dir, part))).map((path) => readFile(path, "utf8")));
      assert.ok(texts.some((text) => text.toLowerCase().includes(commonWord.toLowerCase())), `${commonWord} in ${part}`);
    }
  });

  test(`${lang}: two writes produce byte-identical trees`, async () => {
    const base = await tempDir("larkive-demo-twice-");
    await writeDemoArchive(join(base, "a"), lang);
    await writeDemoArchive(join(base, "b"), lang);
    const a = contents(await snapshot(join(base, "a")));
    assert.ok(a.size > 50);
    assert.deepEqual(contents(await snapshot(join(base, "b"))), a);
  });
}

test("zh: the common word is shorter than a trigram, and English words are searchable too", async () => {
  const messages = await allMessages(await demoArchive("zh"));
  assert.equal(DEMO.zh.commonWord.length, 2);
  assert.ok(containing(messages, DEMO.zh.englishWord).size >= 1);
});

// Everything but the human text: which messages exist where, their types,
// times, threads, quotes and forwards, the files under chats/, and what verify
// counts.
async function structureOf(dir: string) {
  const skeleton = (await allMessages(dir)).map((item) =>
    ["chat_id", "message_id", "msg_type", "create_time", "update_time", "deleted", "updated", "message_position", "thread_id", "thread_message_position", "root_id", "parent_id", "upper_message_id"].map((key) => item[key]),
  );
  const chatFiles = (await filesUnder(join(dir, "chats"))).map((path) => relative(dir, path));
  const units = (await verifyArchive(dir)).modules.map((module) => [module.id, module.units, module.complete]);
  return { skeleton, chatFiles, units };
}

test("the zh and en archives share one structure", async () => {
  assert.deepEqual(await structureOf(await demoArchive("en")), await structureOf(await demoArchive("zh")));
});

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

test("en: no Chinese, Japanese or Korean characters in any path or text", async () => {
  const dir = await demoArchive("en");
  const found: string[] = [];
  for (const path of await filesUnder(dir)) {
    const rel = relative(dir, path);
    if (CJK.test(rel)) found.push(rel);
    const bytes = await readFile(path);
    // A .docx here is a stored zip: its paragraphs are plain text between w:t tags.
    const texts = /\.(json|jsonl|txt|md|csv)$/.test(path)
      ? bytes.toString("utf8").split("\n")
      : path.endsWith(".docx")
        ? [...bytes.toString("utf8").matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((match) => match[1] ?? "")
        : [];
    for (const line of texts) if (CJK.test(line)) found.push(`${rel}: ${line}`);
  }
  assert.deepEqual(found, []);
});

test("larkive demo --lang picks the language, and without it the system locale does", async () => {
  const dir = await tempDir("larkive-demo-cli-");
  const quiet = { ...process.env, LC_ALL: "", LC_MESSAGES: "" };
  for (const lang of LANGS) await writeDemoArchive(join(dir, `api-${lang}`), lang);
  const runs: ReadonlyArray<readonly [name: string, args: readonly string[], env: NodeJS.ProcessEnv, lang: Lang]> = [
    ["flag-en", ["--lang", "en"], { ...quiet, LANG: "zh_CN.UTF-8" }, "en"],
    ["locale-zh", [], { ...quiet, LANG: "zh_TW.UTF-8" }, "zh"],
    ["locale-en", [], { ...quiet, LANG: "en_GB.UTF-8" }, "en"],
    ["locale-c", [], { ...quiet, LC_ALL: "C" }, "en"],
  ];
  for (const [name, args, env, lang] of runs) {
    const run = await larkive(["demo", join(dir, name), ...args], env);
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(contents(await snapshot(join(dir, name))), contents(await snapshot(join(dir, `api-${lang}`))), name);
  }
  const bad = await larkive(["demo", join(dir, "bad"), "--lang", "fr"], quiet);
  assert.equal(bad.code, 2);
  assert.deepEqual(await list(join(dir, "bad")), []);
});

test("refuses a directory that is not empty and leaves it untouched", async () => {
  const dir = await tempDir("larkive-demo-busy-");
  await mkdir(join(dir, "chats"));
  await writeFile(join(dir, "larkive.json"), "real archive\n");
  await assert.rejects(writeDemoArchive(dir, "en"), DemoTargetError);
  assert.equal(await readFile(join(dir, "larkive.json"), "utf8"), "real archive\n");
  assert.deepEqual((await readdir(dir)).sort(), ["chats", "larkive.json"]);
  assert.deepEqual(await readdir(join(dir, "chats")), []);
});
