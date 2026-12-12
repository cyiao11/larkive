// The workbench over the demo archive: index build and refresh, search,
// rendering of every msg_type, the token guard and the plugin registry.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { appendFile, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runBackup } from "../src/backup/run.ts";
import { DEMO, type DemoOptions, writeDemoArchive } from "../src/demo.ts";
import type { Lang } from "../src/lang.ts";
import type { Clock } from "../src/types.ts";
import { html } from "../src/workbench/html.ts";
import { buildIndex } from "../src/workbench/indexer.ts";
import { loadPeople } from "../src/workbench/people.ts";
import type { Plugin } from "../src/workbench/plugin.ts";
import { PLUGINS } from "../src/workbench/registry.ts";
import { search } from "../src/workbench/search.ts";
import { createWorkbenchServer } from "../src/workbench/server.ts";
import { openIndex } from "../src/workbench/store.ts";
import { T } from "../src/workbench/text.ts";
import { demoAccount } from "./demoAccount.ts";
import { type FakeDocs } from "./fake/docs.ts";
import { FakeFeishu } from "./fakeFeishu.ts";
import { demoMessage, tempDir } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

interface Fixture {
  readonly root: string;
  readonly cache: string;
}

// One demo archive per test, written fresh: some tests change it. Tests that
// show how failures and unknown types read ask for the edge-case archive.
async function fixture(demo: DemoOptions = {}): Promise<Fixture> {
  const dir = await tempDir();
  const root = join(dir, "archive");
  await writeDemoArchive(root, "zh", demo);
  return { root, cache: join(dir, "cache") };
}

async function indexed(t: import("node:test").TestContext, plugins: readonly Plugin[] = PLUGINS, demo: DemoOptions = {}) {
  const { root, cache } = await fixture(demo);
  const db = openIndex(join(cache, "index.sqlite"), plugins);
  t.after(() => db.close());
  const stats = await buildIndex(db, root, plugins);
  return { root, db, stats };
}

async function serve(t: import("node:test").TestContext, plugins: readonly Plugin[] = PLUGINS, demo: DemoOptions = {}) {
  const { root, db } = await indexed(t, plugins, demo);
  const token = "demo-token-0123456789";
  const server = createWorkbenchServer({ root, db, people: await loadPeople(root), plugins, token });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { redirect: "manual", ...init, headers: { cookie: `larkive=${token}`, ...(init.headers ?? {}) } });
  const page = async (path: string): Promise<string> => {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    return response.text();
  };
  return { root, db, base, token, get, page };
}

// Every message item in the demo archive, with its chat.
async function demoItems(root: string): Promise<Array<{ chat: string; item: Record<string, unknown> }>> {
  const out: Array<{ chat: string; item: Record<string, unknown> }> = [];
  for (const chat of await readdir(join(root, "chats"))) {
    for (const month of await readdir(join(root, "chats", chat, "messages"))) {
      for (const line of (await readFile(join(root, "chats", chat, "messages", month), "utf8")).split("\n")) {
        if (line !== "") out.push({ chat, item: JSON.parse(line) as Record<string, unknown> });
      }
    }
  }
  return out;
}

// The markup of one top-level message: from its element to the next sibling message.
function messageHtml(page: string, id: string): string {
  const at = page.indexOf(`id="m-${id}"`);
  assert.ok(at >= 0, `message ${id} is on the page`);
  const start = page.lastIndexOf("<div", at);
  const rest = page.slice(start + 1);
  const next = rest.search(/<div class="(msg|sys|day)[ "]/);
  return next < 0 ? rest : rest.slice(0, next);
}

test("index: first build reads everything, a rebuild reads nothing, an append reads one file", async (t) => {
  const { root, db, stats } = await indexed(t);
  assert.ok(stats.replaced > 20);
  const once = (text: string) => search(db, { text, limit: 50 });
  assert.equal(once(DEMO.zh.uniquePhrase).length, 1);

  const again = await buildIndex(db, root, PLUGINS);
  assert.equal(again.replaced, 0);
  assert.equal(again.removed, 0);

  // A backup appends to the latest month file.
  const months = (await readdir(join(root, "chats", DEMO.chats.launch, "messages"))).sort();
  const latest = join(root, "chats", DEMO.chats.launch, "messages", months.at(-1) ?? "");
  const message = demoMessage({ chatId: DEMO.chats.launch, id: "om_demo_appended", createTime: Date.parse("2026-05-20T12:00:00Z"), content: { text: "新增的消息：星环计划" } });
  await appendFile(latest, JSON.stringify(message) + "\n");
  const refresh = await buildIndex(db, root, PLUGINS);
  assert.equal(refresh.replaced, 1);
  assert.deepEqual(once("星环计划").map((row) => row.ref), ["om_demo_appended"]);
  assert.equal(once(DEMO.zh.uniquePhrase).length, 1, "rows of the re-read file are not duplicated");

  // A file that disappears takes its rows with it.
  const doc = (await readFile(join(root, "docs", "index.jsonl"), "utf8")).split("\n").map((line) => (line === "" ? {} : JSON.parse(line)));
  const entry = doc.find((e) => ((e.targets ?? []) as string[]).some((target) => target.endsWith(".md")));
  const md = ((entry?.targets ?? []) as string[]).find((target) => target.endsWith(".md")) ?? "";
  const mdText = await readFile(join(root, md), "utf8");
  const word = [...mdText.matchAll(/[\p{Script=Han}]{4,}/gu)][0]?.[0] ?? "";
  const inDoc = () => search(db, { text: word, plugin: "docs", limit: 50 }).some((row) => row.ref === entry?.token);
  assert.ok(inDoc());
  await rm(join(root, md));
  const removal = await buildIndex(db, root, PLUGINS);
  assert.equal(removal.removed, 1);
  assert.ok(!inDoc());
});

test("index: a file that cannot be read is retried on the next run", async (t) => {
  const { root, cache } = await fixture();
  const threads = join(root, "chats", DEMO.chats.launch, "threads");
  const file = join(threads, "omt_demo_unreadable.jsonl");
  const reply = demoMessage({ chatId: DEMO.chats.launch, id: "om_demo_unreadable", createTime: Date.parse("2026-05-01T08:00:00Z"), threadId: "omt_demo_unreadable", content: { text: "只在这个话题里的星图计划" } });
  // A directory in the file's place cannot be read as a file, on any platform.
  await mkdir(file);
  const { atime, mtime } = await stat(threads);
  const db = openIndex(join(cache, "index.sqlite"), PLUGINS);
  t.after(() => db.close());
  const warnings: string[] = [];
  await buildIndex(db, root, PLUGINS, { progress: () => {}, warn: (message) => warnings.push(message) });
  assert.ok(warnings.some((message) => message.includes("omt_demo_unreadable")), "the unreadable file is reported");
  assert.deepEqual(search(db, { text: "星图计划", limit: 5 }), []);
  // Readable again; its directory's mtime has not changed.
  await rm(file, { recursive: true });
  await writeFile(file, JSON.stringify({ ...reply, root_id: "om_demo_launch_0001", thread_message_position: "1" }) + "\n");
  await utimes(threads, atime, mtime);
  await buildIndex(db, root, PLUGINS);
  assert.deepEqual(search(db, { text: "星图计划", limit: 5 }).map((row) => row.ref), ["om_demo_unreadable"]);
});

test("index: FTS rows inserted in small chunks during the build give the same results", async (t) => {
  const { root, cache } = await fixture();
  const whole = openIndex(join(cache, "whole.sqlite"), PLUGINS);
  const chunked = openIndex(join(cache, "chunked.sqlite"), PLUGINS);
  t.after(() => {
    whole.close();
    chunked.close();
  });
  await buildIndex(whole, root, PLUGINS);
  await buildIndex(chunked, root, PLUGINS, undefined, { ftsChunk: 7 });
  // What each query finds, not the hit ids: hits with the same timestamp (a
  // card's listing text and its card text) take ids in the order their files
  // finish reading, which differs from build to build.
  const found = (db: typeof whole, text: string): string[] => search(db, { text, limit: 500 }).map((row) => `${row.plugin} ${row.ref} ${row.text}`).sort();
  for (const text of [DEMO.zh.uniquePhrase, DEMO.zh.commonWord, DEMO.zh.englishWord, "Aurora", "发布会"]) {
    assert.deepEqual(found(chunked, text), found(whole, text), text);
  }
  // Rows flushed mid-run are removed with their file like any other.
  const months = (await readdir(join(root, "chats", DEMO.chats.launch, "messages"))).sort();
  await rm(join(root, "chats", DEMO.chats.launch, "messages", months.at(-1) ?? ""));
  await buildIndex(whole, root, PLUGINS);
  await buildIndex(chunked, root, PLUGINS, undefined, { ftsChunk: 7 });
  assert.deepEqual(found(chunked, DEMO.zh.commonWord), found(whole, DEMO.zh.commonWord));
});

test("search: Chinese substrings through the trigram index, short queries through LIKE, newest first", async (t) => {
  const { db } = await indexed(t);
  // A three-character substring from the middle of a word.
  assert.equal(search(db, { text: DEMO.zh.uniquePhrase.slice(1, 4), limit: 50 }).length, 1);
  // Two characters: below the trigram length.
  const common = search(db, { text: DEMO.zh.commonWord, limit: 200 });
  assert.ok(common.length > 5);
  assert.ok(common.every((row) => row.text.includes(DEMO.zh.commonWord)));
  assert.deepEqual(common.map((row) => row.id), [...common.map((row) => row.id)].sort((a, b) => b - a));
  // Several plugins answer one query.
  assert.ok(new Set(common.map((row) => row.plugin)).size >= 2);
  // One character, a mixed query, case-insensitive English, paging.
  assert.ok(search(db, { text: DEMO.zh.commonWord.slice(0, 1), limit: 5 }).length === 5);
  assert.ok(search(db, { text: `${DEMO.zh.commonWord} ${DEMO.zh.uniquePhrase}`, limit: 50 }).length <= 1);
  assert.ok(search(db, { text: DEMO.zh.englishWord.toUpperCase(), limit: 50 }).length > 0);
  const [first] = search(db, { text: DEMO.zh.commonWord, limit: 1 });
  const page2 = search(db, { text: DEMO.zh.commonWord, limit: 5, before: first?.id });
  assert.ok(page2.every((row) => row.id < (first?.id ?? 0)));
  assert.deepEqual(search(db, { text: "   ", limit: 5 }), []);
  assert.deepEqual(search(db, { text: '"%_\\', limit: 5 }), []);
});

test("search results link to the hit in context", async (t) => {
  const { page } = await serve(t);
  const results = await page(`/search/results?q=${encodeURIComponent(DEMO.zh.uniquePhrase)}`);
  assert.match(results, /<mark>离线缓存方案<\/mark>/);
  const href = /class="hit" href="([^"]+)"/.exec(results)?.[1] ?? "";
  assert.match(href, /^\/chats\/oc_demo_launch\?m=om_demo_/);
  const id = new URL(href, "http://x").searchParams.get("m") ?? "";
  const chat = await page(href.replaceAll("&amp;", "&"));
  assert.match(chat, new RegExp(`data-anchor="${id}"`));
  assert.ok(messageHtml(chat, id).includes(DEMO.zh.uniquePhrase));

  // With no plugin chosen, each plugin answers in its own section, messages first.
  const all = await page(`/search/results?q=${encodeURIComponent(DEMO.zh.commonWord)}`);
  const kinds = [...all.matchAll(/class="group-head"><b>([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(kinds, [T.chats, T.minutes, T.docs]);
  assert.match(all, /class="more" href="\/search\?q=[^"]+&amp;plugin=chats" data-plugin="chats"/);

  const minutes = await page(`/search/results?q=${encodeURIComponent(DEMO.zh.commonWord)}&plugin=minutes`);
  assert.match(minutes, /href="\/minutes\/obcn_demo_weekly(\?t=\d+)?"/);
  assert.doesNotMatch(minutes, /href="\/chats\//);
});

test("search within a chat finds that chat's messages, thread replies and forwards, and nothing else", async (t) => {
  const { root, db, page } = await serve(t);
  const launch = join(root, "chats", DEMO.chats.launch);
  // Every message id the chat's files hold: its months and its threads.
  const ids = new Set<string>();
  const replies = new Set<string>();
  for (const dir of ["messages", "threads"]) {
    for (const name of await readdir(join(launch, dir))) {
      for (const line of (await readFile(join(launch, dir, name), "utf8")).split("\n").filter(Boolean)) {
        const item = JSON.parse(line) as { message_id: unknown; root_id?: unknown };
        ids.add(String(item.message_id));
        if (dir === "threads" && item.root_id !== undefined) replies.add(String(item.message_id));
      }
    }
  }
  const inLaunch = (ref: string) => ids.has(ref.split("/")[0] ?? "");
  const within = `chats/${DEMO.chats.launch}/`;
  // A short term (LIKE), a long one (FTS) that a forward carries in from another chat, a thread reply's words.
  for (const text of [DEMO.zh.commonWord, "Night Mode", "监控大盘"]) {
    const everywhere = search(db, { text, plugin: "chats", limit: 500 });
    const scoped = search(db, { text, plugin: "chats", within, limit: 500 });
    assert.ok(scoped.length > 0, text);
    assert.deepEqual(scoped, everywhere.filter((row) => inLaunch(row.ref)), text);
  }
  assert.ok(search(db, { text: DEMO.zh.commonWord, plugin: "chats", limit: 500 }).some((row) => !inLaunch(row.ref)), "the short term is also in another chat");
  assert.ok(search(db, { text: "Night Mode", plugin: "chats", within, limit: 50 }).some((row) => row.ref.startsWith(`${DEMO.mergeForwardId}/`)), "a merged-forward item");
  assert.ok(search(db, { text: "监控大盘", plugin: "chats", within, limit: 50 }).some((row) => replies.has(row.ref)), "a thread reply");

  // The palette's request, and the no-JS page, keep to the chat too.
  const results = await page(`/search/results?q=${encodeURIComponent("Night Mode")}&plugin=chats&within=${encodeURIComponent(within)}`);
  const hrefs = [...results.matchAll(/class="hit" href="([^"]+)"/g)].map((m) => m[1] ?? "");
  assert.ok(hrefs.length > 0 && hrefs.every((href) => href.startsWith(`/chats/${DEMO.chats.launch}?`)));
  const noScript = await page(`/search?q=${encodeURIComponent("Night Mode")}&plugin=chats&within=${encodeURIComponent(within)}`);
  assert.match(noScript, new RegExp(`<input type="hidden" name="within" value="${within}">`));
  assert.deepEqual([...noScript.matchAll(/class="hit" href="([^"]+)"/g)].map((m) => m[1]), hrefs);
  // The chat's header offers it.
  assert.match(await page(`/chats/${DEMO.chats.launch}`), new RegExp(`data-search-within="${within}" data-search-plugin="chats"`));
});

test("every msg_type in the archive renders, and unknown types degrade to a label", async (t) => {
  const { root, page } = await serve(t, PLUGINS, { edgeCases: true });
  const items = await demoItems(root);
  const byType = new Map<string, { chat: string; item: Record<string, unknown> }>();
  for (const entry of items) if (entry.item.deleted !== true && !byType.has(String(entry.item.msg_type))) byType.set(String(entry.item.msg_type), entry);
  const expect: Record<string, RegExp> = {
    text: /class="bubble t-text"><div class="text">/,
    post: /class="post"/,
    image: /<img src="\/chats\/[^"]+\/media\/img_v3_demo_/,
    file: /class="file" href="\/chats\/[^"]+\/media\/file_v3_demo_[^"]+" download=/,
    folder: new RegExp(T.folderNotDownloadable),
    audio: /<audio controls preload="none" src="\/chats\//,
    media: /<img src="\/chats\/[^"]+\/media\/img_v3_demo_cover|<video /,
    sticker: new RegExp(T.sticker.replace(/[[\]]/g, "\\$&")),
    merge_forward: /<details class="merged">/,
    interactive: /class="card-head">Aurora/,
    system: /class="sys"/,
    todo: new RegExp(T.todo),
    share_chat: /href="\/chats\/oc_demo_/,
    share_user: new RegExp(T.sharedUser),
    video_chat: new RegExp(T.videoChat),
    calendar: new RegExp(T.calendar),
    share_calendar_event: new RegExp(T.calendar),
    location: new RegExp(T.location),
    vote: /<li>/,
    hongbao: new RegExp(T.hongbao.replace(/[[\]]/g, "\\$&")),
    demo_future_type: new RegExp(T.placeholder("demo_future_type").replace(/[[\]]/g, "\\$&")),
  };
  for (const [type, pattern] of Object.entries(expect)) {
    const entry = byType.get(type);
    assert.ok(entry !== undefined, `the demo has a ${type} message`);
    const id = String(entry.item.message_id);
    const body = await page(`/chats/${entry.chat}?m=${id}`);
    assert.match(messageHtml(body, id), pattern, type);
  }
  assert.deepEqual([...byType.keys()].filter((type) => expect[type] === undefined), [], "every type present has an expectation");

  // A recalled message, a quote reply, the merged forward's sub-items, a media failure.
  const recalled = items.find((entry) => entry.item.deleted === true);
  assert.ok(recalled);
  const recalledId = String(recalled.item.message_id);
  assert.match(messageHtml(await page(`/chats/${recalled.chat}?m=${recalledId}`), recalledId), new RegExp(T.recalled));
  assert.match(messageHtml(await page(`/chats/${DEMO.chats.launch}?m=${DEMO.quoteReplyId}`), DEMO.quoteReplyId), /class="quote" href="\?m=om_demo_/);
  const merged = messageHtml(await page(`/chats/${DEMO.chats.launch}?m=${DEMO.mergeForwardId}`), DEMO.mergeForwardId);
  assert.match(merged, /<details class="merged">[\s\S]*<details class="merged">/, "nested merged forward");
  // The response carries the forward itself as well as its sub-items. A nested
  // forward opens on its own two messages; it must not adopt that root and
  // nest for ever, which ended in "not backed up" at the depth guard.
  assert.equal((merged.match(/class="merged-item"/g) ?? []).length, 6, "four sub-items, two of them inside the nested forward");
  assert.match(merged, /id="m-om_demo_merge_nested"[\s\S]*id="m-om_demo_merge_nested_1"[\s\S]*id="m-om_demo_merge_nested_2"/);
  assert.equal((merged.match(/id="m-om_demo_launch_merge"/g) ?? []).length, 1, "the forward is not its own descendant");
  assert.doesNotMatch(merged, new RegExp(T.notBackedUp(T.mergedForward)));
  for (const line of (await readFile(join(root, "chats", DEMO.chats.launch, "failures.jsonl"), "utf8")).split("\n").filter(Boolean)) {
    const failure = JSON.parse(line) as { id: string; owner_message_ids: string[]; error: { code: number } };
    const owner = failure.owner_message_ids[0] ?? "";
    const shown = messageHtml(await page(`/chats/${DEMO.chats.launch}?m=${owner}`), owner);
    assert.match(shown, new RegExp(`class="missing"[^>]*>[^<]*<small>[^<]*${failure.error.code}`), failure.id);
  }
});

test("threads: a thread opens in the side panel from its link or from a reply", async (t) => {
  const { root, page } = await serve(t);
  const replies = (await readFile(join(root, "chats", DEMO.chats.launch, "threads", `${DEMO.threadId}.jsonl`), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((item) => item.root_id !== undefined);
  assert.ok(replies.length >= 2);
  const fragment = await page(`/chats/${DEMO.chats.launch}/threads/${DEMO.threadId}`);
  for (const reply of replies) assert.ok(fragment.includes(`id="m-${String(reply.message_id)}"`));

  // A reply link opens the chat at the thread's root, with the thread in the side panel.
  const last = String(replies.at(-1)?.message_id);
  const rootId = String(replies[0]?.root_id);
  const opened = await page(`/chats/${DEMO.chats.launch}?m=${last}`);
  assert.match(opened, new RegExp(`data-anchor="${last}" data-center="${rootId}"`));
  const panel = /<aside class="thread-panel"[^>]*>([\s\S]*?)<\/aside>/.exec(opened)?.[1] ?? "";
  assert.match(panel, new RegExp(`<div class="msg[^"]* anchor" id="m-${last}"`));
  assert.match(panel, new RegExp(T.replies(replies.length)));
  assert.match(messageHtml(opened, rootId), new RegExp(`class="thread-link" href="/chats/${DEMO.chats.launch}\\?m=${rootId}&amp;thread=${DEMO.threadId}"[^>]* aria-expanded="true"`));

  // Opened at the root alone, the panel stays closed until a thread link opens it.
  const plain = await page(`/chats/${DEMO.chats.launch}?m=${rootId}`);
  assert.match(plain, /<aside class="thread-panel" aria-label="[^"]+" hidden><\/aside>/);
  assert.match(messageHtml(plain, rootId), /class="thread-link"[^>]* aria-expanded="false"/);
  const linked = await page(`/chats/${DEMO.chats.launch}?m=${rootId}&thread=${DEMO.threadId}`);
  assert.equal(/<aside class="thread-panel"[^>]*>([\s\S]*?)<\/aside>/.exec(linked)?.[1], fragment);
});

test("timeline windows walk the whole chat in both directions without gaps or repeats", async (t) => {
  const { root, page } = await serve(t);
  const all = (await demoItems(root))
    .filter((entry) => entry.chat === DEMO.chats.launch && (entry.item.thread_id === undefined || entry.item.root_id === undefined))
    .map((entry) => entry.item)
    .sort((a, b) => Number(a.create_time) - Number(b.create_time) || String(a.message_id).localeCompare(String(b.message_id)));
  const ids = (body: string) => [...body.matchAll(/<div class="(?:msg[^"]*|sys)" id="m-([\w-]+)"/g)].map((m) => m[1]);
  const attr = (body: string, name: string) => new RegExp(`data-${name}="([^"]*)"`).exec(body)?.[1] ?? "";

  let body = await page(`/chats/${DEMO.chats.launch}`);
  const seen = ids(body);
  let cursor = attr(body, "before");
  while (!/data-older-done="1"/.test(body)) {
    body = await page(`/chats/${DEMO.chats.launch}/window?before=${encodeURIComponent(cursor)}`);
    seen.unshift(...ids(body));
    cursor = attr(body, "before");
  }
  assert.deepEqual(seen, all.map((item) => String(item.message_id)));

  // Forward from the first message.
  const first = String(all[0]?.message_id);
  body = await page(`/chats/${DEMO.chats.launch}?m=${first}`);
  const forward = ids(body);
  cursor = [...body.matchAll(/data-after="([^"]*)"/g)].at(-1)?.[1] ?? "";
  while (!/data-newer-done="1"/.test(body)) {
    body = await page(`/chats/${DEMO.chats.launch}/window?after=${encodeURIComponent(cursor)}`);
    forward.push(...ids(body));
    cursor = attr(body, "after");
  }
  assert.deepEqual(forward, seen);
});

test("day separators count every timeline message of their day", async (t) => {
  const { page } = await serve(t);
  const chat = `/chats/${DEMO.chats.launch}`;
  const attr = (body: string, name: string) => new RegExp(`data-${name}="([^"]*)"`).exec(body)?.[1] ?? "";
  let body = await page(chat);
  const pages = [body];
  while (!/data-older-done="1"/.test(body)) {
    body = await page(`${chat}/window?before=${encodeURIComponent(attr(body, "before"))}`);
    pages.unshift(body);
  }
  // Each separator with the messages under it, across the whole chat.
  const days: Array<{ label: string; shown: number; ids: string[] }> = [];
  for (const m of pages.join("").matchAll(/<div class="day"><b>([^<]+)<\/b><span>([\d,]+) 条<\/span><\/div>|<div class="(?:msg[^"]*|sys)" id="m-([\w-]+)"/g)) {
    if (m[1] !== undefined) days.push({ label: m[1], shown: Number(m[2]?.replaceAll(",", "")), ids: [] });
    else days.at(-1)?.ids.push(m[3] ?? "");
  }
  assert.ok(days.length >= 5);
  assert.equal(new Set(days.map((day) => day.label)).size, days.length, "one separator per day");
  for (const day of days) assert.equal(day.shown, day.ids.length, day.label);

  // Opened in the middle of a day, the separator still counts the whole day.
  const busiest = days.reduce((a, b) => (b.ids.length > a.ids.length ? b : a));
  const middle = busiest.ids[Math.floor(busiest.ids.length / 2)] ?? "";
  const opened = await page(`${chat}?m=${middle}`);
  assert.match(opened, new RegExp(`<div class="day"><b>${busiest.label}</b><span>${busiest.shown} 条</span></div>`));
});

test("jump to a date opens the chat at that day's first message", async (t) => {
  const { root, page } = await serve(t);
  const timeline = (await demoItems(root))
    .filter((entry) => entry.chat === DEMO.chats.launch && entry.item.root_id === undefined)
    .map((entry) => entry.item)
    .sort((a, b) => Number(a.create_time) - Number(b.create_time) || String(a.message_id).localeCompare(String(b.message_id)));
  const midnight = new Date(2026, 3, 10).getTime();
  const first = timeline.find((item) => Number(item.create_time) >= midnight);
  assert.ok(first !== undefined && Number(first.create_time) < midnight + 86_400_000, "the demo chat has messages on 2026-04-10");
  const opened = await page(`/chats/${DEMO.chats.launch}?d=2026-04-10`);
  assert.match(opened, new RegExp(`data-day="${String(first.message_id)}"`));
  assert.match(opened, new RegExp(`<div class="day"><b>[^<]*4月10日[^<]*</b>[\\s\\S]*id="m-${String(first.message_id)}"`));
  assert.doesNotMatch(opened, /data-anchor=/, "a date is not a message to flash");

  // Before the first message: the first one. After the last, or no date: the latest.
  assert.match(await page(`/chats/${DEMO.chats.launch}?d=2001-01-01`), new RegExp(`data-day="${String(timeline[0]?.message_id)}"`));
  for (const d of ["2099-01-01", "not-a-date"]) {
    const latest = await page(`/chats/${DEMO.chats.launch}?d=${d}`);
    assert.doesNotMatch(latest, /data-day=/, d);
    assert.match(latest, /data-newer-done="1"/, d);
  }
  // The picker offers the chat's own span of days.
  assert.match(opened, /<input type="date" name="d" required min="2026-0\d-\d\d" max="2026-0\d-\d\d"/);
});

test("minutes, docs and coverage pages show what the archive holds", async (t) => {
  const { get, page } = await serve(t, PLUGINS, { edgeCases: true });
  const minute = await page(`/minutes/${DEMO.minutes.weekly}`);
  assert.match(minute, /<audio controls preload="metadata" src="\/minutes\/obcn_demo_weekly\/recording">/);
  assert.ok((minute.match(/class="line[^"]*" data-start="\d+"/g) ?? []).length >= 10);
  assert.match(minute, new RegExp(T.aiSummary));
  const range = await get(`/minutes/${DEMO.minutes.weekly}/recording`, { headers: { range: "bytes=0-99" } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 100);
  assert.match(await page(`/minutes/${DEMO.minutes.retro}`), /2091005/);

  const doc = await page(`/docs/${DEMO.docToken}`);
  assert.match(doc, /<article class="doc-body md">/);
  assert.match(doc, /<table/);
  assert.doesNotMatch(doc, /<img src="https?:/, "remote images are never loaded");
  const docs = await page("/docs");
  const pdf = /href="\/docs\/([\w-]+)"[^>]*>(?:<svg[^>]*>.*?<\/svg>)?<span class="item-title">[^<]*\.pdf/.exec(docs)?.[1];
  assert.ok(pdf !== undefined, "the demo lists a PDF");
  assert.match(await page(`/docs/${pdf}`), /<iframe class="doc-frame"/);

  const coverage = await page("/coverage");
  for (const reason of ["234002", "234037", "2091005", "91403"]) assert.ok(coverage.includes(reason), reason);
  // An export the index lists but backup could not fetch is shown as such, with the reason.
  assert.match(await page("/docs/demo_bitable_bugs"), new RegExp(`${T.notExportedFormat("XLSX")}<small>[^<]*91403`));
  assert.match(coverage, /manual-save-list\.csv/);
  // The chats table counts the failures backup recorded (two kinds here); the
  // manual-save report also lists the folder no API can download, so it holds
  // one row more. They answer different questions, and each says which.
  const table = coverage.slice(coverage.indexOf(T.chatFailures));
  assert.equal((table.slice(0, table.indexOf("</table>")).match(/<tr>/g) ?? []).length, 3, "a head row and two kinds of failure");
  assert.match(coverage, new RegExp(`manual-save-list\\.csv</b><span>${T.rows(3)}`));
});

// What the showroom (the default archive) puts in front of a first visitor.
test("the showroom pages show no failure: the video plays, every Minute has a recording, the Base is exported", async (t) => {
  const { page } = await serve(t);
  const launch = await page(`/chats/${DEMO.chats.launch}?m=om_demo_launch_video`);
  assert.match(messageHtml(launch, "om_demo_launch_video"), /<video controls preload="none" src="\/chats\/[^"]+\/media\/file_v3_demo_launch_video"[^>]*poster="/);
  assert.doesNotMatch(launch, new RegExp(T.notBackedUp(T.video)));
  assert.doesNotMatch(launch, new RegExp(T.notBackedUp(T.image)));

  const retro = await page(`/minutes/${DEMO.minutes.retro}`);
  assert.match(retro, /<audio controls preload="metadata" src="\/minutes\/obcn_demo_retro\/recording">/);
  assert.doesNotMatch(retro, /2091005|没有访问权限/);

  const base = await page("/docs/demo_bitable_bugs");
  assert.match(base, new RegExp(T.openOriginal("XLSX")));
  assert.doesNotMatch(base, new RegExp(T.notExportedFormat("XLSX")));

  const coverage = await page("/coverage");
  assert.match(coverage, new RegExp(T.noChatFailures));
  for (const code of ["234002", "234037", "2091005", "91403"]) assert.ok(!coverage.includes(code), code);
  // The one row left in the report is the folder, which no API can download.
  assert.match(coverage, /manual-save-list\.csv<\/b><span>[^<]*1/);
});

test("the Chinese workbench says Feishu's English system templates in Chinese, however Feishu worded them", async (t) => {
  const { root, db, page } = await serve(t);
  const cases: ReadonlyArray<readonly [template: string, shown: string]> = [
    ["{to_chatters} joined the group via an invitation card shared by {from_user}. New members can see all chat history.", "韩梅梅 通过 王小明 分享的群名片加入群聊。新成员可查看全部聊天记录。"],
    ["{to_chatters} joined group from invitation by {from_user}. New members can see all chat history", "韩梅梅 通过 王小明 的邀请加入群聊。新成员可查看全部聊天记录。"],
    ["{to_chatters} joined the group via the QR Code shared by {from_user}. New members can view all chat history.", "韩梅梅 通过 王小明 分享的二维码加入群聊。新成员可查看全部聊天记录。"],
    ["{from_user} invited {to_chatters} to this chat. New members can see all chat history", "王小明 邀请 韩梅梅 加入了群聊。新成员可查看全部聊天记录。"],
    ["{from_user} started the group chat.", "王小明 创建了群聊。"],
    ["{from_user} updated group photo.", "王小明 修改了群头像。"],
    ['{from_user} modified group name "{old_group_name}" to "{group_name}".', "王小明 将群名称从「Aurora」改为「Aurora 1.0」。"],
    ["{GroupOwner} has added {NewGroupAdministrators} as group administrator(s).", "王小明 将 韩梅梅 设为群管理员。"],
    ["{GroupOwner} removed {RemovedGroupAdministrators} from group administrators.", "王小明 取消了 韩梅梅 的群管理员身份。"],
    ["{name} clipped a topic to top", "王小明 置顶了一个话题。"],
    ["{name} clipped content to the top", "王小明 置顶了一条内容。"],
    ["{name} unclipped content from the top.", "王小明 取消了置顶的内容。"],
    // A template the table does not know stays exactly as Feishu sent it.
    ["{name} changed settings to: Only group owner and admin can pin.", "王小明 changed settings to: Only group owner and admin can pin."],
  ];
  const months = (await readdir(join(root, "chats", DEMO.chats.launch, "messages"))).sort();
  const latest = join(root, "chats", DEMO.chats.launch, "messages", months.at(-1) ?? "");
  const ids = cases.map((_, i) => `om_demo_system_${i}`);
  await appendFile(
    latest,
    cases
      .map(([template], i) =>
        JSON.stringify(
          demoMessage({
            chatId: DEMO.chats.launch,
            id: ids[i] ?? "",
            createTime: Date.parse("2026-05-20T12:00:00Z") + i * 1000,
            msgType: "system",
            content: {
              template,
              from_user: ["王小明"],
              to_chatters: ["韩梅梅"],
              GroupOwner: ["王小明"],
              NewGroupAdministrators: ["韩梅梅"],
              RemovedGroupAdministrators: ["韩梅梅"],
              old_group_name: "Aurora",
              group_name: "Aurora 1.0",
              name: "王小明",
            },
          }),
        ),
      )
      .join("\n") + "\n",
  );
  await buildIndex(db, root, PLUGINS);
  const body = await page(`/chats/${DEMO.chats.launch}`);
  for (const [i, [template, shown]] of cases.entries()) {
    assert.match(messageHtml(body, ids[i] ?? ""), new RegExp(shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), template);
  }
  // The demo's own system messages, as the API sends them, read in Chinese too.
  assert.match(body, /创建了群聊|邀请 .* 加入了群聊/);
});

// A <details> is open when it and every folder above it carries `open`.
function visibleDocs(markup: string): string[] {
  const open: boolean[] = [];
  const found: string[] = [];
  for (const [, details, closing, doc] of markup.matchAll(/<details class="folder"( open)?>|(<\/details>)|<a class="doc-item[^"]*" href="\/docs\/([^"]+)"/g)) {
    if (closing !== undefined) open.pop();
    else if (doc !== undefined) {
      if (open.every(Boolean)) found.push(doc);
    } else open.push(details !== undefined);
  }
  return found;
}

test("the docs tree opens down to the first document of each space, and the search page says what to do", async (t) => {
  const { db, page } = await serve(t);
  const docs = await page("/docs");
  const tokens = db.prepare("SELECT token FROM docs WHERE type != 'folder'").all().map((row) => String(row.token));
  assert.ok(tokens.length >= 4);
  // Every doc of the demo sits in an open folder: "4 篇" and four of them in view.
  assert.deepEqual(visibleDocs(docs).sort(), tokens.sort());
  // Folders stay folders: the tree is not expanded wholesale.
  assert.match(docs, /<details class="folder"><summary>|<details class="folder" open>/);

  const empty = await page("/search");
  assert.match(empty, new RegExp(T.searchStart));
  assert.match(empty, new RegExp(`<title>${T.searchTitle("")} · ${T.appName}</title>`), "no colon without a query");
  const searched = await page(`/search?q=${encodeURIComponent(DEMO.zh.commonWord)}`);
  assert.match(searched, new RegExp(`<title>${T.searchTitle(DEMO.zh.commonWord)} · ${T.appName}</title>`));
  // With a query the hint gives way to the results (it lives on in the palette).
  assert.doesNotMatch(searched, new RegExp(`<div class="search-results"><p class="empty">${T.searchStart}`));
  assert.match(searched, /<div class="search-results"><section class="hit-group">/);

  // A reaction in rich text is labelled, not printed as its key.
  const kickoff = messageHtml(await page(`/chats/${DEMO.chats.launch}?m=om_demo_launch_kickoff`), "om_demo_launch_kickoff");
  assert.match(kickoff, new RegExp(T.emoji("THUMBSUP").replace(/[[\]]/g, "\\$&")));
  assert.doesNotMatch(kickoff, /THUMBSUP/);
});

test("token guard: no cookie, a wrong token or a foreign Host header is refused", async (t) => {
  const { base, token, get } = await serve(t);
  assert.equal((await fetch(`${base}/chats`)).status, 403);
  assert.equal((await fetch(`${base}/static/app.js`)).status, 403);
  assert.equal((await fetch(`${base}/chats`, { headers: { cookie: "larkive=wrong" } })).status, 403);
  assert.equal((await fetch(`${base}/auth?t=wrong`, { redirect: "manual" })).status, 403);

  const auth = await fetch(`${base}/auth?t=${token}&next=/minutes`, { redirect: "manual" });
  assert.equal(auth.status, 302);
  assert.equal(auth.headers.get("location"), "/minutes");
  const cookie = auth.headers.get("set-cookie") ?? "";
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal((await fetch(`${base}/auth?t=${token}&next=//evil.example`, { redirect: "manual" })).headers.get("location"), "/");
  assert.equal((await get("/chats")).status, 200);
  // fetch() cannot set Host; DNS rebinding arrives with a foreign one.
  const foreign = await new Promise<number>((resolve) =>
    request(`${base}/chats`, { headers: { host: "evil.example", cookie: `larkive=${token}` } }, (res) => resolve(res.statusCode ?? 0)).end(),
  );
  assert.equal(foreign, 403);
  assert.equal((await get("/chats/oc_demo_launch/media/..%2F..%2Flarkive.json")).status, 404);
  const csp = (await get("/chats")).headers.get("content-security-policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /https?:\/\//);
});

test("plugin registry: ids are unique, every nav entry has a page, and a new plugin needs no core edits", async (t) => {
  assert.equal(new Set(PLUGINS.map((p) => p.id)).size, PLUGINS.length);
  assert.deepEqual(PLUGINS.map((p) => p.id), ["chats", "minutes", "docs", "coverage"]);

  const notes: Plugin = {
    id: "notes",
    title: "笔记",
    nav: html`<svg></svg>`,
    schema: "CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, file_id INTEGER NOT NULL);",
    tables: ["notes"],
    async index(ctx) {
      if (!ctx.changed("larkive.json", "1")) return;
      ctx.replace("larkive.json", "1", (fileId) => {
        ctx.db.prepare("INSERT INTO notes(id, file_id) VALUES ('demo_note', ?)").run(fileId);
        ctx.addHit(fileId, "demo_note", Date.parse("2026-05-01T00:00:00Z"), "插件笔记里的独特内容");
      });
    },
    hit: (row) => ({ href: `/notes/${row.ref}`, title: "笔记", meta: "", timeMs: 0 }),
    routes: [{ path: "/notes/:id", handle: (_ctx, params) => ({ kind: "page", title: "笔记", nav: "notes", body: html`<p>${params.id ?? ""}</p>` }) }],
  };
  const { page } = await serve(t, [...PLUGINS, notes]);
  for (const plugin of [...PLUGINS, notes]) {
    const nav = await page(plugin.id === "notes" ? "/notes/demo_note" : `/${plugin.id}`);
    assert.match(nav, new RegExp(`class="rail-item active" href="/${plugin.id}"`));
  }
  assert.match(await page(`/search/results?q=${encodeURIComponent("独特内容")}`), /href="\/notes\/demo_note"/);
});

test("the language link switches this browser to English and back, on the same page, and works without JavaScript", async (t) => {
  const { base, get, page, token } = await serve(t);
  const path = `/chats/${DEMO.chats.launch}?m=${DEMO.quoteReplyId}`;
  const linkIn = (html: string, lang: string, title: string, name: string): string => {
    const found = new RegExp(`<a class="lang-toggle" href="([^"]+)" lang="${lang}" hreflang="${lang}" title="${title}">${name}</a>`).exec(html);
    assert.ok(found?.[1] !== undefined, `a link to ${name}`);
    return found[1].replaceAll("&amp;", "&");
  };
  const follow = async (href: string) => {
    const response = await get(href);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), path, "back to the same page");
    return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  };
  const withLang = (lang: string) => ({ headers: { cookie: `larkive=${token}; ${lang}` } });

  const zh = await page(path);
  assert.match(zh, /<html lang="zh-CN">/);
  const toEnglish = await follow(linkIn(zh, "en", "Switch to English", "English"));
  assert.equal(toEnglish, "larkive-lang=en");
  const en = await (await get(path, withLang(toEnglish))).text();
  assert.match(en, /<html lang="en">/);
  assert.match(en, /<span>Jump to date<\/span>/);
  assert.match(en, /<time[^>]*>\d{1,2}:\d{2} (AM|PM)<\/time>/);
  const toChinese = await follow(linkIn(en, "zh-CN", "切换到中文", "中文"));
  assert.equal(toChinese, "larkive-lang=zh");
  assert.match(await (await get(path, withLang(toChinese))).text(), /<html lang="zh-CN">.*<span>跳到日期<\/span>/s);

  // Each request keeps its own browser's language while others render at the same time.
  const langs = ["en", "zh", "en", "zh", "en", "zh"];
  const pages = await Promise.all(langs.map(async (lang) => (await get("/coverage", withLang(`larkive-lang=${lang}`))).text()));
  assert.deepEqual(pages.map((html) => /<html lang="([^"]+)">/.exec(html)?.[1]), langs.map((lang) => (lang === "zh" ? "zh-CN" : "en")));
  assert.match(await (await get("/chats", { headers: { cookie: "larkive-lang=en" } })).text(), /<h1>Open the workbench again<\/h1>/, "the expired-link page too");

  // Only to a language larkive has, and only back to this server.
  const unknown = await get("/lang?to=fr&next=/chats");
  assert.deepEqual([unknown.status, unknown.headers.get("location"), unknown.headers.get("set-cookie")], [302, "/chats", null]);
  for (const next of ["//example.com/x", "/\\example.com", "https://example.com"]) {
    assert.equal((await get(`/lang?to=en&next=${encodeURIComponent(next)}`)).headers.get("location"), "/", next);
  }
  assert.equal((await fetch(`${base}/lang?to=en&next=/chats`, { redirect: "manual" })).status, 403, "the token guards it");
});

// Runs `larkive open` on a fresh demo archive in demo's language and fetches pages with its cookie.
async function launch(t: import("node:test").TestContext, demo: Lang, args: readonly string[], locale: NodeJS.ProcessEnv = {}) {
  const dir = await tempDir();
  const archive = join(dir, "demo");
  await writeDemoArchive(archive, demo);
  const env = { ...process.env, LARKIVE_CACHE: join(dir, "cache"), TZ: "Asia/Shanghai", LC_ALL: "", LC_MESSAGES: "", LANG: "", ...locale };
  const child = spawn(process.execPath, [CLI, "open", "--archive", archive, "--port", "0", "--no-open", ...args], { env, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => child.kill("SIGINT"));
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const found = /workbench: (http:\/\/127\.0\.0\.1:\d+\/auth\?t=[\w-]+)/.exec(output);
      if (found?.[1] !== undefined) resolve(found[1]);
    });
    child.on("exit", () => reject(new Error(output)));
  });
  const auth = await fetch(url, { redirect: "manual" });
  const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const fetchPage = (path: string, withCookie = true) => fetch(new URL(path, url), { headers: withCookie ? { cookie, accept: "text/html" } : { accept: "text/html" } });
  const page = async (path: string): Promise<string> => {
    const response = await fetchPage(path);
    assert.equal(response.status, 200, path);
    return response.text();
  };
  return { fetchPage, page };
}

const WEEKDAY = "(Sun|Mon|Tue|Wed|Thu|Fri|Sat)";
const MONTH = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";

test("larkive open --lang en: English labels, English dates and times, and no Chinese on any page of the English demo", async (t) => {
  const { fetchPage, page } = await launch(t, "en", ["--lang", "en"]);
  const chat = await page(`/chats/${DEMO.chats.launch}`);
  assert.match(chat, /<html lang="en">/);
  assert.match(chat, /<span>Jump to date<\/span>/);
  assert.match(chat, /<span>Group chat<\/span><span>\d+ messages<\/span>/);
  assert.match(chat, new RegExp(`<div class="day"><b>${WEEKDAY}, ${MONTH} \\d{1,2}(, \\d{4})?</b><span>\\d+ messages?</span>`));
  assert.match(chat, /<time[^>]*>\d{1,2}:\d{2} (AM|PM)<\/time>/);
  assert.match(chat, /Last backup: /);

  const minute = await page(`/minutes/${DEMO.minutes.weekly}`);
  assert.match(minute, new RegExp(`<span>${WEEKDAY}, ${MONTH} \\d{1,2}, \\d{4}, \\d{1,2}:\\d{2} (AM|PM)</span>`));
  assert.match(minute, /<h3>AI summary<span>Auto-generated<\/span><\/h3>/);
  assert.match(minute, /<span>\d+ speakers<\/span>/);

  const coverage = await page("/coverage");
  assert.match(coverage, /<h1>Backup status<\/h1>/);
  assert.match(coverage, /<span>Took \d+ (sec|min|hr)/);

  const missing = await fetchPage("/chats/oc_demo_missing/nothing");
  assert.equal(missing.status, 404);
  const notFound = await missing.text();
  assert.match(notFound, /<p>Page not found<\/p>/);
  const forbidden = await fetchPage("/chats", false);
  assert.equal(forbidden.status, 403);
  const expired = await forbidden.text();
  assert.match(expired, /<html lang="en">.*<h1>Open the workbench again<\/h1>/s);

  // The English demo has no Chinese, so any Chinese on a page, other than the link to the Chinese UI, is the UI's.
  const paths = [
    "/chats",
    `/chats/${DEMO.chats.eng}`,
    `/chats/${DEMO.chats.p2p}`,
    `/chats/${DEMO.chats.launch}?m=${DEMO.mergeForwardId}`,
    `/chats/${DEMO.chats.launch}/threads/${DEMO.threadId}`,
    "/minutes",
    `/minutes/${DEMO.minutes.retro}`,
    "/docs",
    `/docs/${DEMO.docToken}`,
    "/docs/demo_bitable_bugs",
    `/search?q=${DEMO.en.commonWord}`,
    `/search/results?q=${DEMO.en.commonWord}&plugin=chats`,
  ];
  const pages = [chat, minute, coverage, notFound, expired, ...(await Promise.all(paths.map(page)))];
  for (const [i, html] of pages.entries()) {
    assert.doesNotMatch(html.replace(/<a class="lang-toggle"[^>]*>中文<\/a>/, ""), /\p{Script=Han}/u, ["chat", "minute", "coverage", "404", "403", ...paths][i]);
  }
});

test("larkive open --lang zh: the Chinese workbench as before", async (t) => {
  const { page } = await launch(t, "zh", ["--lang", "zh"]);
  const chat = await page(`/chats/${DEMO.chats.launch}`);
  assert.match(chat, /<html lang="zh-CN">/);
  assert.match(chat, /<span>跳到日期<\/span>/);
  assert.match(chat, /<span>群聊<\/span><span>\d+ 条消息<\/span>/);
  assert.match(chat, /<div class="day"><b>(\d{4}年)?\d{1,2}月\d{1,2}日 周[日一二三四五六]<\/b><span>\d+ 条<\/span>/);
  assert.match(chat, /<time[^>]*>\d{2}:\d{2}<\/time>/);
  assert.match(chat, /最近备份 /);
  const minute = await page(`/minutes/${DEMO.minutes.weekly}`);
  assert.match(minute, /<span>\d{4}年\d{1,2}月\d{1,2}日 周[日一二三四五六] \d{2}:\d{2}<\/span>/);
  assert.match(await page("/coverage"), /<span>用时 \d+(秒|分|小时)/);
});

test("larkive open without --lang follows the system locale, and refuses a language it lacks", async (t) => {
  assert.match(await (await launch(t, "zh", [], { LANG: "zh_CN.UTF-8" })).page("/chats"), /<html lang="zh-CN">/);
  assert.match(await (await launch(t, "zh", [], { LANG: "zh_CN.UTF-8", LC_ALL: "en_US.UTF-8" })).page("/chats"), /<html lang="en">/);
  const refused = await new Promise<{ code: number; stderr: string }>((resolve) =>
    execFile(process.execPath, [CLI, "open", "--lang", "fr"], (error, _stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stderr })),
  );
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /--lang takes zh or en; got fr/);
});

test("larkive open serves the demo and larkive demo refuses a non-empty directory", async (t) => {
  const dir = await tempDir();
  const archive = join(dir, "demo");
  const env = { ...process.env, LARKIVE_CACHE: join(dir, "cache") };
  const run = (args: string[]) =>
    new Promise<{ code: number; stderr: string }>((resolve) =>
      execFile(process.execPath, [CLI, ...args], { env }, (error, _stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), stderr })),
    );
  assert.equal((await run(["demo", archive])).code, 0);
  assert.equal((await run(["demo", archive])).code, 2);

  const child = spawn(process.execPath, [CLI, "open", "--archive", archive, "--port", "0", "--no-open"], { env, stdio: ["ignore", "ignore", "pipe"] });
  t.after(() => child.kill("SIGINT"));
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const found = /workbench: (http:\/\/127\.0\.0\.1:\d+\/auth\?t=[\w-]+)/.exec(output);
      if (found?.[1] !== undefined) resolve(found[1]);
    });
    child.on("exit", () => reject(new Error(output)));
  });
  const auth = await fetch(url, { redirect: "manual" });
  const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const home = await fetch(new URL("/chats", url), { headers: { cookie } });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /Aurora/);
});

test("workbench /docs and search still find and render a backed-up docx after upstream deletion", async (t) => {
  const dir = await tempDir();
  const root = join(dir, "archive");
  const cache = join(dir, "cache");
  const clock: Clock = { now: () => new Date("2026-11-22T12:00:00.000Z"), sleep: async () => {}, random: () => 0.5 };
  const initial = demoAccount();
  const exports = new Map(initial.exports);
  exports.set("doxcndemoplanaa", { type: "docx", name: "Demo plan", files: { docx: "demo docx doxcndemoplanaa", markdown: "# Demo plan\n\n星海离线归档方案\n" } });
  await runBackup({ root, transport: new FakeFeishu({ ...initial, exports }), clock, modules: ["docs"] });

  const docs = initial.docs as FakeDocs;
  const afterDelete = {
    ...initial,
    exports: new Map([...exports].filter(([token]) => token !== "doxcndemoplanaa")),
    docs: {
      ...docs,
      folders: new Map([...docs.folders, ["fldcndemoroot", (docs.folders.get("fldcndemoroot") ?? []).filter((item) => item.token !== "doxcndemoplanaa")]]),
      comments: new Map([...docs.comments].filter(([token]) => token !== "doxcndemoplanaa")),
    },
  };
  await runBackup({ root, transport: new FakeFeishu(afterDelete), clock, modules: ["docs"] });

  const db = openIndex(join(cache, "index.sqlite"), PLUGINS);
  t.after(() => db.close());
  await buildIndex(db, root, PLUGINS);
  const token = "demo-token-0123456789";
  const server = createWorkbenchServer({ root, db, people: await loadPeople(root), plugins: PLUGINS, token });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = async (path: string): Promise<string> => {
    const response = await fetch(base + path, { headers: { cookie: `larkive=${token}` } });
    assert.equal(response.status, 200, path);
    return response.text();
  };

  assert.match(await page("/docs"), /href="\/docs\/doxcndemoplanaa"[^>]*>[\s\S]*?<span class="item-title">Demo plan<\/span>/);
  assert.match(await page(`/search/results?q=${encodeURIComponent("星海离线归档方案")}&plugin=docs`), /href="\/docs\/doxcndemoplanaa"/);
  const rendered = await page("/docs/doxcndemoplanaa");
  assert.match(rendered, /<article class="doc-body md">/);
  assert.match(rendered, /星海离线归档方案/);
});
