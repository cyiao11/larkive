import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { lockPath } from "../src/archive/layout.ts";
import { ArchiveLocationError } from "../src/archive/root.ts";
import { MODULE_IDS } from "../src/backup/module.ts";
import { runBackup, type BackupOptions } from "../src/backup/run.ts";
import { MODULES } from "../src/modules/index.ts";
import type { Clock } from "../src/types.ts";
import { verifyArchive } from "../src/verify.ts";
import { demoAccount, EMPTY, EXPECTED_MEDIA, GONE_KEY, GROUP, P2P } from "./demoAccount.ts";
import { FakeFeishu, type FakeCall } from "./fakeFeishu.ts";
import { contents, snapshot, tempDir } from "./helpers.ts";

function fixedClock(iso: string, sleeps: number[] = []): Clock {
  return { now: () => new Date(iso), sleep: async (ms) => void sleeps.push(ms), random: () => 0.5 };
}

const CLOCK = fixedClock("2026-11-22T12:00:00.000Z");

const backup = (root: string, fake: FakeFeishu, extra: Partial<BackupOptions> = {}) =>
  runBackup({ root, transport: fake, clock: CLOCK, concurrency: 1, modules: ["chats"], ...extra });

const verifyChats = async (root: string) => {
  const result = await verifyArchive(root, ["chats"]);
  const chats = result.modules[0];
  return { complete: result.complete, units: new Map(chats?.units ?? []) };
};

const lines = async (file: string): Promise<unknown[]> =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const isMessagesCall = (chatId: string) => (call: FakeCall) =>
  call.path === "/open-apis/im/v1/messages" && call.params.container_id === chatId;
const isDownload = (key: string) => (call: FakeCall) => call.kind === "download" && call.path.endsWith(`/${key}`);

test("backup fetches messages, threads, merged forwards and media end to end", async () => {
  const root = join(await tempDir(), "archive");
  const { report } = await backup(root, new FakeFeishu(demoAccount()));
  assert.equal(report.status, "completed");

  const group = join(root, "chats", GROUP);
  assert.deepEqual(await readdir(join(group, "messages")), ["2024-01.jsonl", "2024-02.jsonl"]);
  const january = await lines(join(group, "messages", "2024-01.jsonl"));
  const february = await lines(join(group, "messages", "2024-02.jsonl"));
  assert.equal(january.length + february.length, 128);
  assert.deepEqual(await readdir(join(group, "threads")), ["omt_demo_t1.jsonl"]);
  assert.equal((await lines(join(group, "threads", "omt_demo_t1.jsonl"))).length, 4);
  assert.deepEqual(await readdir(join(group, "merged")), ["om_demo_mf1.json", "om_demo_mf2.json"]);
  assert.deepEqual(await readdir(join(group, "media")), EXPECTED_MEDIA);

  const failures = await lines(join(group, "failures.jsonl"));
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0], {
    unit: "media",
    id: GONE_KEY,
    owner_message_ids: ["om_demo_post"],
    error: { exitCode: 1, type: "api", subtype: "unknown", code: 234003, message: "File not in msg" },
    at: "2026-11-22T12:00:00.000Z",
  });

  // A resource whose first owner was recalled is fetched through the second.
  assert.deepEqual(await readdir(join(root, "chats", P2P, "media")), ["img_v3_demo_shared.png"]);

  const chatJson = JSON.parse(await readFile(join(group, "chat.json"), "utf8"));
  assert.equal(chatJson.chat.name, "Demo group");
  assert.deepEqual(chatJson.sync, { synced_at: "2026-11-22T12:00:00.000Z", cursor_ms: Date.parse("2024-02-01T02:27:00.000Z") });
  assert.equal(JSON.parse(await readFile(join(root, "chats", EMPTY, "chat.json"), "utf8")).sync.cursor_ms, 0);
  assert.equal(JSON.parse(await readFile(join(root, "larkive.json"), "utf8")).account.open_id, "ou_demo_me");

  const verdict = await verifyChats(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.get("media"), { expected: 11, present: 10, failed: 1, missing: 0 });
  assert.deepEqual(verdict.units.get("chats"), { expected: 3, present: 3, failed: 0, missing: 0 });
  await assert.rejects(readFile(lockPath(root)), { code: "ENOENT" });
});

test("a second run only refreshes cursors and changes no file", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const before = await snapshot(root, ["runs"]);

  const fake = new FakeFeishu(demoAccount());
  const { report } = await backup(root, fake, { clock: fixedClock("2026-11-23T08:00:00.000Z"), concurrency: 3 });
  assert.equal(report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);

  const shape = fake.calls.map((call) => `${call.kind} ${call.path} ${call.params.container_id ?? ""} ${call.params.start_time ?? "-"}`);
  const groupStart = String(Math.floor(Date.parse("2024-02-01T02:27:00.000Z") / 1000) - 1);
  assert.deepEqual(shape.sort(), [
    "get /open-apis/authen/v1/user_info  -",
    "get /open-apis/im/v1/chats  -",
    `get /open-apis/im/v1/messages ${EMPTY} -`,
    `get /open-apis/im/v1/messages ${GROUP} ${groupStart}`,
    `get /open-apis/im/v1/messages ${P2P} ${String(Math.floor(Date.parse("2024-02-01T04:02:00.000Z") / 1000) - 1)}`,
  ]);
});

test("a run that crashes after any number of calls, then a rerun, ends byte-identical", async () => {
  const baselineRoot = join(await tempDir(), "archive");
  const baselineFake = new FakeFeishu(demoAccount());
  await backup(baselineRoot, baselineFake);
  const baseline = contents(await snapshot(baselineRoot, ["runs"]));
  const totalCalls = baselineFake.calls.length;
  assert.ok(totalCalls > 20);

  const scenarios = [
    ...Array.from({ length: totalCalls - 1 }, (_, i) => ({ crashAfter: i + 1, concurrency: 1 })),
    ...[3, 9, 17, totalCalls - 2].map((crashAfter) => ({ crashAfter, concurrency: 3 })),
  ];
  for (const { crashAfter, concurrency } of scenarios) {
    const root = join(await tempDir(), "archive");
    const crashing = new FakeFeishu(demoAccount());
    crashing.crashAfter = crashAfter;
    const crashed = await backup(root, crashing, { concurrency });
    assert.equal(crashed.report.status, "failed", `crash after ${crashAfter}`);
    assert.match(crashed.report.fatal ?? "", /simulated crash/);

    const rerun = await backup(root, new FakeFeishu(demoAccount()), { concurrency });
    assert.equal(rerun.report.status, "completed", `rerun after crash at ${crashAfter}`);
    assert.deepEqual(contents(await snapshot(root, ["runs"])), baseline, `crash after ${crashAfter} calls, concurrency ${concurrency}`);
  }
});

test("an archive with JSONL but no manifest or chat.json is taken over as-is", async () => {
  const root = join(await tempDir(), "archive");
  const group = join(root, "chats", GROUP);
  await mkdir(join(group, "messages"), { recursive: true });
  // What a rescue script left: lark-cli ndjson lines (HTML-escaped) for the
  // first 60 messages, plus its own bookkeeping file.
  const account = demoAccount();
  const rescued = (account.messages.get(GROUP) ?? []).slice(0, 60);
  const rescuedText = rescued.map((item) => JSON.stringify(item).replaceAll("demo text", "demo\\u0020text") + "\n").join("");
  await writeFile(join(group, "messages", "2024-01.jsonl"), rescuedText);
  await writeFile(join(group, "rescue.json"), '{"done":false}\n');

  const fake = new FakeFeishu(account);
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");

  const after = await readFile(join(group, "messages", "2024-01.jsonl"), "utf8");
  assert.ok(after.startsWith(rescuedText), "existing lines are kept byte for byte");
  assert.equal(await readFile(join(group, "rescue.json"), "utf8"), '{"done":false}\n');
  const ids = [...(await lines(join(group, "messages", "2024-01.jsonl"))), ...(await lines(join(group, "messages", "2024-02.jsonl")))].map(
    (item) => (item as { message_id: string }).message_id,
  );
  assert.deepEqual(ids, (account.messages.get(GROUP) ?? []).map((item) => item.message_id));

  const firstGroupCall = fake.calls.find(isMessagesCall(GROUP));
  const cursor = Number(rescued.at(-1)?.create_time);
  assert.equal(firstGroupCall?.params.start_time, String(Math.floor(cursor / 1000) - 1));
  assert.equal((await verifyChats(root)).complete, true);
});

test("rate limits back off and retry; the run still completes", async () => {
  const root = join(await tempDir(), "archive");
  const sleeps: number[] = [];
  const fake = new FakeFeishu(demoAccount());
  const limited = { exit: 1, error: { type: "api", subtype: "rate_limit", code: 99991400, message: "too many requests", retryable: true } };
  fake.script(isMessagesCall(GROUP), limited, limited);
  const { report } = await backup(root, fake, { clock: fixedClock("2026-11-22T12:00:00.000Z", sleeps) });
  assert.equal(report.status, "completed");
  assert.equal(fake.calls.filter(isMessagesCall(GROUP)).length, 3 + 2);
  assert.ok(sleeps.length >= 2 && sleeps.every((ms) => ms >= 500 && ms <= 60_000), `sleeps ${sleeps.join(",")}`);
  assert.equal((await verifyChats(root)).complete, true);
});

test("transient failures retry three times, then wait for the next run unrecorded", async () => {
  const root = join(await tempDir(), "archive");
  const network = { exit: 4, error: { type: "network", subtype: "timeout", message: "dial timeout", retryable: true } };

  const flaky = new FakeFeishu(demoAccount());
  flaky.script(isDownload("img_v3_demo_inline"), network, network);
  flaky.script(isDownload("img_v3_demo_cat"), network, network, network);
  const first = await backup(root, flaky);
  assert.equal(flaky.calls.filter(isDownload("img_v3_demo_inline")).length, 3);
  assert.equal(first.report.status, "completed_with_errors");
  assert.deepEqual(
    first.report.errors.map((error) => [error.unit, error.id, error.kind]),
    [["media", "img_v3_demo_cat", "transient"]],
  );
  const failures = await lines(join(root, "chats", GROUP, "failures.jsonl"));
  assert.deepEqual(failures.map((failure) => (failure as { id: string }).id), [GONE_KEY]);
  assert.equal((await verifyChats(root)).complete, false);

  const second = await backup(root, new FakeFeishu(demoAccount()));
  assert.equal(second.report.status, "completed");
  assert.equal((await verifyChats(root)).complete, true);
});

test("an auth error stops the whole run with lark-cli's hint", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(demoAccount());
  const hint = "run `lark-cli auth login` to re-authorize";
  fake.script(isDownload("img_v3_demo_cat"), { exit: 3, error: { type: "authentication", subtype: "token_expired", code: 99991677, message: "token expired", hint } });
  const { report, reportPath } = await backup(root, fake, { itemConcurrency: 1 });
  assert.equal(report.status, "aborted");
  assert.equal(report.abort?.hint, hint);
  const authCall = fake.calls.findIndex(isDownload("img_v3_demo_cat"));
  assert.equal(fake.calls.length, authCall + 1, "no call starts after the auth error");
  assert.equal(JSON.parse(await readFile(reportPath, "utf8")).status, "aborted");
  await assert.rejects(readFile(lockPath(root)), { code: "ENOENT" });
});

test("--chat limits the run to those chats and rejects unknown ids", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(demoAccount());
  const { report } = await backup(root, fake, { chatIds: [P2P] });
  assert.equal(report.status, "completed");
  assert.deepEqual(await readdir(join(root, "chats")), [P2P]);

  const unknown = await backup(root, new FakeFeishu(demoAccount()), { chatIds: ["oc_demo_nope"] });
  assert.equal(unknown.report.status, "failed");
  assert.match(unknown.report.fatal ?? "", /oc_demo_nope/);
});

test("backup refuses an archive inside a git work tree", async () => {
  const repo = await tempDir();
  await mkdir(join(repo, ".git"));
  await assert.rejects(backup(join(repo, "archive"), new FakeFeishu(demoAccount())), ArchiveLocationError);
  await assert.rejects(readdir(join(repo, "archive")), { code: "ENOENT" });
});

test("modules run in the order of the module table", () => {
  assert.deepEqual(MODULES.map((module) => module.id), [...MODULE_IDS]);
});

test("a step whose scopes were not granted is skipped and reported, not attempted", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu({ ...demoAccount(), scopes: ["im:message:readonly"] });
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed_with_errors");
  assert.deepEqual(report.skipped, [
    {
      module: "chats",
      step: "chats",
      missing_scopes: ["im:chat:read", "im:message.group_msg:get_as_user", "im:message.p2p_msg:get_as_user"],
      required: true,
    },
  ]);
  assert.deepEqual(fake.calls.map((call) => call.path), ["/open-apis/authen/v1/user_info"]);
});
