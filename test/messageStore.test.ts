import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { monthOf, openMessageStore, readStoredMessages } from "../src/archive/messageStore.ts";
import { parseMessage } from "../src/feishu/parse.ts";
import { parseJson } from "../src/json.ts";
import { demoMessage, tempDir } from "./helpers.ts";

const at = (iso: string): number => Date.parse(iso);
const msg = (id: string, iso: string) => parseMessage(demoMessage({ id, createTime: at(iso) }));
const lines = async (file: string): Promise<string[]> => (await readFile(file, "utf8")).split("\n").filter(Boolean);

test("months are bucketed by UTC create_time, whatever the local zone", () => {
  // 23:30 UTC on Jan 31 is already February in UTC+8; 00:30 UTC on Feb 1 is still January west of UTC.
  assert.equal(monthOf(at("2024-01-31T23:30:00.000Z")), "2024-01");
  assert.equal(monthOf(at("2024-02-01T00:30:00.000Z")), "2024-02");
  assert.equal(monthOf(at("2023-12-31T23:59:59.999Z")), "2023-12");
});

test("store dedupes by message_id within a batch and across appends", async () => {
  const chat = await tempDir();
  const store = await openMessageStore(chat);
  const a = msg("om_demo_a", "2024-01-05T00:00:00Z");
  const b = msg("om_demo_b", "2024-02-05T00:00:00Z");
  assert.equal(await store.append([a, a, b]), 2);
  assert.equal(await store.append([a, b]), 0);
  const reopened = await openMessageStore(chat);
  assert.equal(await reopened.append([b]), 0);
  assert.deepEqual(await readdir(join(chat, "messages")), ["2024-01.jsonl", "2024-02.jsonl"]);
  assert.deepEqual((await readStoredMessages(chat)).map((m) => m.id), ["om_demo_a", "om_demo_b"]);
});

test("cursor is the largest create_time on disk across month files", async () => {
  const chat = await tempDir();
  assert.equal((await openMessageStore(chat)).cursorMs, 0);
  const store = await openMessageStore(chat);
  await store.append([msg("om_demo_1", "2024-01-05T00:00:00Z"), msg("om_demo_2", "2024-03-07T08:00:00Z")]);
  assert.equal(store.cursorMs, at("2024-03-07T08:00:00Z"));
  assert.equal((await openMessageStore(chat)).cursorMs, at("2024-03-07T08:00:00Z"));
});

test("a torn last line is cut off on open and never read", async () => {
  const chat = await tempDir();
  const store = await openMessageStore(chat);
  await store.append([msg("om_demo_1", "2024-01-05T00:00:00Z"), msg("om_demo_2", "2024-01-06T00:00:00Z")]);
  const file = join(chat, "messages", "2024-01.jsonl");
  const complete = await readFile(file, "utf8");
  await appendFile(file, '{"message_id":"om_demo_3","create_ti');

  assert.deepEqual((await readStoredMessages(chat)).map((m) => m.id), ["om_demo_1", "om_demo_2"]);
  const reopened = await openMessageStore(chat);
  assert.equal(await readFile(file, "utf8"), complete);
  assert.equal(await reopened.append([msg("om_demo_3", "2024-01-07T00:00:00Z")]), 1);
  assert.deepEqual(
    (await lines(file)).map((line) => JSON.parse(line).message_id),
    ["om_demo_1", "om_demo_2", "om_demo_3"],
  );
});

test("store opens JSONL written by another tool and only appends after its bytes", async () => {
  const chat = await tempDir();
  await mkdir(join(chat, "messages"), { recursive: true });
  // lark-cli ndjson style: compact, HTML-escaped, keys in Go map order.
  const foreign =
    JSON.stringify(demoMessage({ id: "om_demo_old", createTime: at("2024-05-01T00:00:00Z"), content: { text: "a<b" } })).replace(
      "<",
      "\\u003c",
    ) + "\n";
  await writeFile(join(chat, "messages", "2024-05.jsonl"), foreign);
  await writeFile(join(chat, "rescue.json"), "{}\n");

  const store = await openMessageStore(chat);
  assert.equal(store.cursorMs, at("2024-05-01T00:00:00Z"));
  await store.append([msg("om_demo_old", "2024-05-01T00:00:00Z"), msg("om_demo_new", "2024-05-02T00:00:00Z")]);
  const after = await readFile(join(chat, "messages", "2024-05.jsonl"), "utf8");
  assert.ok(after.startsWith(foreign));
  assert.equal((await lines(join(chat, "messages", "2024-05.jsonl"))).length, 2);
});

test("integers beyond 2^53 survive the store byte for byte", async () => {
  const chat = await tempDir();
  await mkdir(join(chat, "messages"), { recursive: true });
  const line = `{"create_time":"1704067200000","message_id":"om_demo_big","msg_type":"text","big":12345678901234567890}`;
  const store = await openMessageStore(chat);
  await store.append([parseMessage(parseJson(line))]);
  assert.equal((await lines(join(chat, "messages", "2024-01.jsonl")))[0], line);
});
