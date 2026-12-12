import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runBackup, type BackupOptions } from "../src/backup/run.ts";
import type { Clock } from "../src/types.ts";
import { verifyArchive } from "../src/verify.ts";
import { EMPTY, GROUP } from "./demoAccount.ts";
import { CROWD, peopleAccount, TEAM, teamMessages } from "./fake/people.ts";
import { FakeFeishu, type FakeCall } from "./fakeFeishu.ts";
import { contents, snapshot, tempDir } from "./helpers.ts";

const NOW = "2026-11-22T12:00:00.000Z";
const CLOCK: Clock = { now: () => new Date(NOW), sleep: async () => {}, random: () => 0.5 };

const backup = (root: string, fake: FakeFeishu, extra: Partial<BackupOptions> = {}) =>
  runBackup({ root, transport: fake, clock: CLOCK, concurrency: 1, modules: ["chats", "people"], ...extra });

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
const lines = async (file: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const verifyPeople = async (root: string) => {
  const verdict = (await verifyArchive(root, ["people"])).modules[0];
  return { complete: verdict?.complete, notBackedUp: verdict?.notBackedUp, units: new Map(verdict?.units ?? []) };
};

const isMget = (call: FakeCall): boolean => call.path === "/open-apis/im/v1/messages/mget";
const isMembers = (call: FakeCall): boolean => /^\/open-apis\/im\/v1\/chats\/[^/]+\/members$/.test(call.path);
const mgetBatches = (fake: FakeFeishu): unknown[] => fake.calls.filter(isMget).map((call) => call.params.message_ids);

const crowdMessage = (i: number): string => `om_demo_team_crowd_${String(i).padStart(2, "0")}`;
// Unnamed senders sorted by open_id (carol, crowd_00..50, dave, frank), each
// sampled from its newest message, 50 per mget call.
const SAMPLED = ["om_demo_team_carol2", ...CROWD.map((_, i) => crowdMessage(i)), "om_demo_team_dave", "om_demo_team_frank"];

const EXPECTED_NAMES: Record<string, string> = {
  ou_demo_alice: "Demo Alice",
  ou_demo_bob: "Demo Bob",
  ou_demo_carol: "Demo Carol",
  ...Object.fromEntries(CROWD.map((openId, i) => [openId, `Demo Crowd ${i}`])),
  ou_demo_frank: "Demo Frank",
  ou_demo_me: "Demo User",
  ou_demo_sender: "Demo Sender",
};

test("people saves member lists once and names senders from disk, then from mget samples", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(peopleAccount());
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");

  const groupMembers = await readJson(join(root, "chats", GROUP, "members.json"));
  assert.deepEqual(groupMembers, {
    fetched_at: Date.parse(NOW) / 1000,
    member_total: 3,
    items: [
      { member_id: "ou_demo_sender", member_id_type: "open_id", name: "Demo Sender", tenant_key: "demo_tenant" },
      { member_id: "ou_demo_alice", member_id_type: "open_id", name: "Demo Alice", tenant_key: "demo_tenant" },
      { member_id: "ou_demo_me", member_id_type: "open_id", name: "Demo User", tenant_key: "demo_tenant" },
    ],
  });
  const groupCalls = fake.calls.filter((call) => call.path === `/open-apis/im/v1/chats/${GROUP}/members`);
  assert.deepEqual(
    groupCalls.map((call) => [call.params.member_id_type, call.params.page_size, call.params.page_token]),
    [
      ["open_id", "100", undefined],
      ["open_id", "100", "2"],
    ],
  );
  const emptyFailures = await lines(join(root, "chats", EMPTY, "failures.jsonl"));
  assert.deepEqual(emptyFailures, [
    {
      unit: "members",
      id: EMPTY,
      error: { exitCode: 1, type: "api", subtype: "unknown", code: 232011, message: "demo: members of this chat are not visible" },
      at: NOW,
    },
  ]);
  assert.deepEqual(
    report.permanent_failures.filter((failure) => failure.module === "people").map((failure) => [failure.unit, failure.id, failure.chat_id]),
    [["members", EMPTY, EMPTY]],
  );

  assert.deepEqual(mgetBatches(fake), [SAMPLED.slice(0, 50), SAMPLED.slice(50)]);
  for (const call of fake.calls.filter(isMget)) {
    assert.equal(call.params.with_sender_name, "true");
    assert.equal(call.params.user_id_type, "open_id");
  }
  const samples = await lines(join(root, "people", "sender_samples.jsonl"));
  assert.deepEqual(samples.map((item) => item.message_id), SAMPLED);

  const names = (await readJson(join(root, "people", "names.json"))) as Record<string, string>;
  assert.deepEqual(names, EXPECTED_NAMES);
  assert.deepEqual(Object.keys(names), Object.keys(names).sort());
  await assert.rejects(readFile(join(root, "people", "failures.jsonl")), { code: "ENOENT" });

  const verdict = await verifyPeople(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.get("members"), { expected: 4, present: 3, failed: 1, missing: 0 });
  // dave was sampled but mget gave no name.
  assert.deepEqual(verdict.units.get("senders"), { expected: 57, present: 56, failed: 1, missing: 0 });
});

test("a second people run calls nothing new and changes no file", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(peopleAccount()));
  const before = await snapshot(root, ["runs"]);

  const fake = new FakeFeishu(peopleAccount());
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);
  assert.deepEqual(fake.calls.filter((call) => isMembers(call) || isMget(call)), []);
});

test("a people run that crashes after any number of calls, then a rerun, ends byte-identical", async () => {
  const seed = join(await tempDir(), "archive");
  await backup(seed, new FakeFeishu(peopleAccount()), { modules: ["chats"] });

  const baselineRoot = join(await tempDir(), "archive");
  await cp(seed, baselineRoot, { recursive: true });
  const baselineFake = new FakeFeishu(peopleAccount());
  await backup(baselineRoot, baselineFake, { modules: ["people"] });
  const baseline = contents(await snapshot(baselineRoot, ["runs"]));
  const totalCalls = baselineFake.calls.length;
  assert.ok(totalCalls >= 9, `only ${totalCalls} calls`);

  const scenarios = [
    ...Array.from({ length: totalCalls - 1 }, (_, i) => ({ crashAfter: i + 1, itemConcurrency: 1 })),
    ...[3, 5, totalCalls - 2].map((crashAfter) => ({ crashAfter, itemConcurrency: 8 })),
  ];
  for (const { crashAfter, itemConcurrency } of scenarios) {
    const root = join(await tempDir(), "archive");
    await cp(seed, root, { recursive: true });
    const crashing = new FakeFeishu(peopleAccount());
    crashing.crashAfter = crashAfter;
    const crashed = await backup(root, crashing, { modules: ["people"], itemConcurrency });
    assert.equal(crashed.report.status, "failed", `crash after ${crashAfter}`);

    const rerun = await backup(root, new FakeFeishu(peopleAccount()), { modules: ["people"], itemConcurrency });
    assert.equal(rerun.report.status, "completed", `rerun after crash at ${crashAfter}`);
    assert.deepEqual(contents(await snapshot(root, ["runs"])), baseline, `crash after ${crashAfter} calls, item concurrency ${itemConcurrency}`);
  }
});

test("names come from members, then contacts, then mentions, then samples; named senders are not sampled", async () => {
  const root = join(await tempDir(), "archive");
  await mkdir(join(root, "people"), { recursive: true });
  const user = (openId: string, name: string) => JSON.stringify({ open_id: openId, name }) + "\n";
  await writeFile(
    join(root, "people", "users.jsonl"),
    user("ou_demo_bob", "Demo Bob (contacts)") + user("ou_demo_alice", "Demo Alice (contacts)") + user("ou_demo_carol", "Demo Carol (contacts)"),
  );
  // A sample an earlier run took names bob too, but samples come last.
  const oldSample = { message_id: "om_demo_old", sender: { id: "ou_demo_bob", id_type: "open_id", sender_name: "Demo Bob (sampled)" } };
  await writeFile(join(root, "people", "sender_samples.jsonl"), JSON.stringify(oldSample) + "\n");

  const fake = new FakeFeishu(peopleAccount());
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");

  const names = (await readJson(join(root, "people", "names.json"))) as Record<string, string>;
  assert.equal(names.ou_demo_alice, "Demo Alice", "members beat contacts and mentions");
  assert.equal(names.ou_demo_sender, "Demo Sender", "the first chat in id order wins");
  assert.equal(names.ou_demo_bob, "Demo Bob (contacts)", "contacts beat mentions and samples");
  assert.equal(names.ou_demo_carol, "Demo Carol (contacts)", "contacts beat mget");
  assert.ok(!mgetBatches(fake).flat().includes("om_demo_team_carol2"), "a sender contacts name is not sampled");
  assert.deepEqual(mgetBatches(fake).flat(), SAMPLED.slice(1));
  const samples = await lines(join(root, "people", "sender_samples.jsonl"));
  assert.deepEqual(samples[0], oldSample, "existing sample lines are kept");
});

test("a sender mget cannot sample is recorded and not retried; transient batch errors retry next run", async () => {
  // mget does not return carol's newest message (recalled since the chats run).
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(peopleAccount()), { modules: ["chats"] });
  const recalled = peopleAccount();
  const withoutCarol = teamMessages.filter((item) => item.message_id !== "om_demo_team_carol2");
  const first = await backup(root, new FakeFeishu({ ...recalled, messages: new Map([...recalled.messages, [TEAM, withoutCarol]]) }), { modules: ["people"] });
  assert.equal(first.report.status, "completed");
  assert.deepEqual(await lines(join(root, "people", "failures.jsonl")), [
    {
      unit: "sender",
      id: "ou_demo_carol",
      message_id: "om_demo_team_carol2",
      error: { exitCode: null, type: "larkive", message: "mget did not return this sender's sampled message" },
      at: NOW,
    },
  ]);
  const again = new FakeFeishu(peopleAccount());
  await backup(root, again, { modules: ["people"] });
  assert.deepEqual(again.calls.filter(isMget), []);
  assert.equal(((await readJson(join(root, "people", "names.json"))) as Record<string, string>).ou_demo_carol, undefined);
  assert.deepEqual((await verifyPeople(root)).units.get("senders"), { expected: 57, present: 55, failed: 2, missing: 0 });

  // A batch that fails permanently records every sender in it.
  const deniedRoot = join(await tempDir(), "archive");
  const denied = new FakeFeishu(peopleAccount());
  denied.script(isMget, { exit: 1, error: { type: "api", subtype: "unknown", code: 230110, message: "demo: messages not visible" } });
  await backup(deniedRoot, denied);
  const failures = await lines(join(deniedRoot, "people", "failures.jsonl"));
  assert.deepEqual(failures.map((line) => line.message_id), SAMPLED.slice(0, 50));
  assert.ok(failures.every((line) => (line.error as { code: number }).code === 230110));
  assert.deepEqual((await lines(join(deniedRoot, "people", "sender_samples.jsonl"))).map((item) => item.message_id), SAMPLED.slice(50));

  // A batch that keeps failing transiently is reported, not recorded, and retried.
  const flakyRoot = join(await tempDir(), "archive");
  const flaky = new FakeFeishu(peopleAccount());
  const network = { exit: 4, error: { type: "network", subtype: "timeout", message: "dial timeout", retryable: true } };
  flaky.script(isMget, network, network, network);
  const flakyRun = await backup(flakyRoot, flaky);
  assert.equal(flakyRun.report.status, "completed_with_errors");
  assert.deepEqual(flakyRun.report.errors.map((error) => [error.module, error.unit, error.id, error.kind]), [["people", "sender", "ou_demo_carol", "transient"]]);
  await assert.rejects(readFile(join(flakyRoot, "people", "failures.jsonl")), { code: "ENOENT" });
  assert.equal((await verifyPeople(flakyRoot)).complete, false);
  const retry = new FakeFeishu(peopleAccount());
  assert.equal((await backup(flakyRoot, retry)).report.status, "completed");
  assert.deepEqual(mgetBatches(retry), [SAMPLED.slice(0, 50)]);
  assert.deepEqual(await readJson(join(flakyRoot, "people", "names.json")), EXPECTED_NAMES);
});

test("verify reports people as not backed up until the module writes something", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(peopleAccount()), { modules: ["chats"] });
  const verdict = await verifyPeople(root);
  assert.equal(verdict.notBackedUp, true);
  assert.equal(verdict.complete, false);
  // Mentions in the chat messages already name alice and bob.
  assert.deepEqual(verdict.units.get("senders"), { expected: 57, present: 2, failed: 0, missing: 55 });
});

test("verify does not expect a member list for a chat the account has left", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(peopleAccount()), { modules: ["chats"] });
  const account = peopleAccount();
  const fake = new FakeFeishu({ ...account, chats: account.chats.filter((chat) => chat.chat_id !== TEAM) });
  const { report } = await backup(root, fake, { modules: ["people"] });
  assert.equal(report.status, "completed");
  assert.ok(!fake.calls.some((call) => call.path === `/open-apis/im/v1/chats/${TEAM}/members`));

  const verdict = await verifyPeople(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.get("members"), { expected: 3, present: 2, failed: 1, missing: 0 });
  // The left chat's messages stay on disk, so its senders are still named.
  assert.equal(((await readJson(join(root, "people", "names.json"))) as Record<string, string>).ou_demo_carol, "Demo Carol");
});
