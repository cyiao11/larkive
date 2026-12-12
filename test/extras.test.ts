import assert from "node:assert/strict";
import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runBackup, type BackupOptions } from "../src/backup/run.ts";
import { LOGIN_SCOPES } from "../src/scopes.ts";
import type { Clock } from "../src/types.ts";
import { verifyArchive } from "../src/verify.ts";
import { EMPTY, GROUP, P2P } from "./demoAccount.ts";
import { CARD_IDS, CARDS_CHAT, demoExtras, extrasAccount, PRIMARY, SHARED, TASKLIST } from "./fake/extras.ts";
import { FakeFeishu, type FakeAccount, type FakeCall } from "./fakeFeishu.ts";
import { contents, snapshot, tempDir } from "./helpers.ts";

const NOW = "2026-11-22T12:00:00.000Z";
const CLOCK: Clock = { now: () => new Date(NOW), sleep: async () => {}, random: () => 0.5 };

const backup = (root: string, fake: FakeFeishu, extra: Partial<BackupOptions> = {}) =>
  runBackup({ root, transport: fake, clock: CLOCK, concurrency: 1, modules: ["chats", "extras"], ...extra });

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
const lines = async (file: string): Promise<Array<Record<string, unknown>>> =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const verifyExtras = async (root: string) => {
  const verdict = (await verifyArchive(root, ["extras"])).modules[0];
  return { complete: verdict?.complete, notBackedUp: verdict?.notBackedUp, units: Object.fromEntries(verdict?.units ?? []) };
};

const counts = (expected: number, present: number, failed = 0) => ({ expected, present, failed, missing: expected - present - failed });

const isFlags = (call: FakeCall): boolean => call.kind === "shortcut" && call.path === "im +flag-list";
const isCalendar = (call: FakeCall): boolean => call.path.startsWith("/open-apis/calendar/");
const isTasklists = (call: FakeCall): boolean => call.path === "/open-apis/task/v2/tasklists";

const primaryDir = "demo_primary_at_group.calendar.feishu.cn";

test("extras saves pins, announcements, cards, bookmarks, calendars and tasks", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(extrasAccount());
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");
  const demo = demoExtras();

  assert.deepEqual(await readJson(join(root, "chats", GROUP, "pins.json")), demo.pins?.get(GROUP));
  assert.equal(fake.calls.filter((call) => call.path === "/open-apis/im/v1/pins" && call.params.chat_id === GROUP).length, 2);
  assert.deepEqual(await readJson(join(root, "chats", P2P, "pins.json")), []);

  assert.deepEqual(await readJson(join(root, "chats", GROUP, "announcement.json")), demo.announcements?.get(GROUP));
  const emptyFailures = await lines(join(root, "chats", EMPTY, "failures.jsonl"));
  assert.deepEqual(emptyFailures, [
    {
      unit: "announcement",
      id: EMPTY,
      error: { exitCode: 1, type: "api", subtype: "unknown", code: 232097, message: "demo: this group uses a docx announcement" },
      at: NOW,
    },
  ]);
  const announced = fake.calls.filter((call) => call.path.endsWith("/announcement")).map((call) => call.path);
  assert.deepEqual(announced.sort(), [`/open-apis/im/v1/chats/${EMPTY}/announcement`, `/open-apis/im/v1/chats/${GROUP}/announcement`]);

  const cardCalls = fake.calls.filter((call) => call.path === "/open-apis/im/v1/messages/mget");
  assert.deepEqual(
    cardCalls.map((call) => call.params.message_ids),
    [CARD_IDS.slice(0, 50), CARD_IDS.slice(50)],
  );
  for (const call of cardCalls) {
    assert.deepEqual([call.params.card_msg_content_type, call.params.with_sender_name, call.params.user_id_type], ["raw_card_content", "true", "open_id"]);
  }
  assert.deepEqual((await lines(join(root, "chats", CARDS_CHAT, "cards.jsonl"))).map((item) => item.message_id), CARD_IDS);
  assert.ok(!(await readdir(join(root, "chats", GROUP))).includes("cards.jsonl"), "a chat without cards gets no cards.jsonl");

  assert.deepEqual(await readJson(join(root, "im", "flags.json")), demo.flags);
  assert.deepEqual(fake.calls.filter(isFlags).map((call) => call.params), [{ "page-all": "true", "page-limit": "1000" }]);

  assert.deepEqual(await readJson(join(root, "calendar", "calendars.json")), demo.calendars);
  assert.deepEqual(await readdir(join(root, "calendar")), [
    "calendars.json",
    "demo_holidays_at_group.calendar.feishu.cn",
    primaryDir,
    "demo_shared_at_group.calendar.feishu.cn",
    "failures.jsonl",
  ]);
  const eventCalls = fake.calls.filter((call) => call.path === `/open-apis/calendar/v4/calendars/${PRIMARY}/events`);
  const endTime = String(Date.parse(NOW) / 1000 + 3 * 365 * 86_400);
  assert.deepEqual(
    eventCalls.map((call) => [call.params.page_size, call.params.start_time, call.params.end_time, call.params.page_token]),
    [
      ["500", "1420070400", endTime, undefined],
      ["500", "1420070400", endTime, "2"],
    ],
  );
  assert.deepEqual(await lines(join(root, "calendar", primaryDir, "events.jsonl")), demo.events?.get(PRIMARY));
  assert.equal(await readFile(join(root, "calendar", "demo_holidays_at_group.calendar.feishu.cn", "events.jsonl"), "utf8"), "");
  assert.deepEqual(await readdir(join(root, "calendar", primaryDir, "attendees")), ["demo_event_1_0.json", "demo_event_2_0.json"]);
  assert.deepEqual(await readJson(join(root, "calendar", primaryDir, "attendees", "demo_event_1_0.json")), demo.attendees?.get(`${PRIMARY}/demo_event_1_0`));
  assert.deepEqual(await lines(join(root, "calendar", "failures.jsonl")), [
    {
      unit: "attendees",
      id: `${PRIMARY}/demo_event_3_0`,
      error: { exitCode: 1, type: "api", subtype: "unknown", code: 193003, message: "demo: no permission to read this event's attendees" },
      at: NOW,
    },
  ]);

  assert.deepEqual(await lines(join(root, "tasks", "my_tasks.jsonl")), demo.myTasks);
  assert.deepEqual(await lines(join(root, "tasks", "tasklists.jsonl")), demo.tasklists);
  assert.deepEqual(await lines(join(root, "tasks", "tasklists", `${TASKLIST}.jsonl`)), demo.tasklistTasks?.get(TASKLIST));

  const verdict = await verifyExtras(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units, {
    pins: counts(4, 4),
    announcements: counts(2, 1, 1),
    cards: counts(1, 1),
    flags: counts(1, 1),
    calendars: counts(1, 1),
    events: counts(3, 3),
    attendees: counts(4, 3, 1),
    tasks: counts(3, 3),
  });
});

test("a second extras run refreshes listings only and changes no file", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(extrasAccount()));
  const before = await snapshot(root, ["runs"]);

  const fake = new FakeFeishu(extrasAccount());
  const { report } = await backup(root, fake, { modules: ["extras"] });
  assert.equal(report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);
  const called = new Set(fake.calls.map((call) => call.path.replace(/calendars\/[^/]+/, "calendars/<id>").replace(/tasklists\/[^/]+/, "tasklists/<guid>")));
  assert.deepEqual([...called].sort(), [
    "/open-apis/authen/v1/user_info",
    "/open-apis/calendar/v4/calendars",
    "/open-apis/calendar/v4/calendars/<id>/events",
    "/open-apis/im/v1/chats",
    "/open-apis/task/v2/tasklists",
    "/open-apis/task/v2/tasklists/<guid>/tasks",
    "/open-apis/task/v2/tasks",
    "im +flag-list",
  ]);
});

test("an extras run that crashes after any number of calls, then a rerun, ends byte-identical", async () => {
  const seed = join(await tempDir(), "archive");
  await backup(seed, new FakeFeishu(extrasAccount()), { modules: ["chats"] });

  const baselineRoot = join(await tempDir(), "archive");
  await cp(seed, baselineRoot, { recursive: true });
  const baselineFake = new FakeFeishu(extrasAccount());
  await backup(baselineRoot, baselineFake, { modules: ["extras"] });
  const baseline = contents(await snapshot(baselineRoot, ["runs"]));
  const totalCalls = baselineFake.calls.length;
  assert.ok(totalCalls >= 20, `only ${totalCalls} calls`);

  const scenarios = [
    ...Array.from({ length: totalCalls - 1 }, (_, i) => ({ crashAfter: i + 1, itemConcurrency: 1 })),
    ...[4, 11, totalCalls - 2].map((crashAfter) => ({ crashAfter, itemConcurrency: 8 })),
  ];
  for (const { crashAfter, itemConcurrency } of scenarios) {
    const root = join(await tempDir(), "archive");
    await cp(seed, root, { recursive: true });
    const crashing = new FakeFeishu(extrasAccount());
    crashing.crashAfter = crashAfter;
    const crashed = await backup(root, crashing, { modules: ["extras"], itemConcurrency });
    assert.equal(crashed.report.status, "failed", `crash after ${crashAfter}`);

    const rerun = await backup(root, new FakeFeishu(extrasAccount()), { modules: ["extras"], itemConcurrency });
    assert.equal(rerun.report.status, "completed", `rerun after crash at ${crashAfter}`);
    assert.deepEqual(contents(await snapshot(root, ["runs"])), baseline, `crash after ${crashAfter} calls, item concurrency ${itemConcurrency}`);
  }
});

test("a flag list that still has more pages is an error and writes nothing", async () => {
  const root = join(await tempDir(), "archive");
  const base = extrasAccount();
  const truncated: FakeAccount = { ...base, extras: { ...demoExtras(), flags: { ...demoExtras().flags, has_more: true, page_token: "demo_next" } } };
  const first = await backup(root, new FakeFeishu(truncated));
  assert.equal(first.report.status, "completed_with_errors");
  assert.deepEqual(first.report.errors.map((error) => [error.module, error.unit, error.id, error.kind]), [["extras", "flags", "flags", "transient"]]);
  await assert.rejects(readFile(join(root, "im", "flags.json")), { code: "ENOENT" });
  assert.equal((await verifyExtras(root)).units.flags?.missing, 1);

  const second = await backup(root, new FakeFeishu(extrasAccount()), { modules: ["extras"] });
  assert.equal(second.report.status, "completed");
  assert.deepEqual(await readJson(join(root, "im", "flags.json")), demoExtras().flags);
});

test("a refreshed listing that fails permanently is recorded once and skipped afterwards", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(extrasAccount());
  const gone = { exit: 1, error: { type: "api", subtype: "unknown", code: 99992402, message: "demo: feature not enabled" } };
  fake.script(isFlags, gone);
  fake.script(isTasklists, gone);
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");
  assert.deepEqual(
    (await lines(join(root, "im", "failures.jsonl"))).map((line) => [line.unit, line.id]),
    [["flags", "flags"]],
  );
  assert.deepEqual(
    (await lines(join(root, "tasks", "failures.jsonl"))).map((line) => [line.unit, line.id]),
    [["tasklists", "tasklists"]],
  );

  const again = new FakeFeishu(extrasAccount());
  await backup(root, again, { modules: ["extras"] });
  assert.deepEqual(again.calls.filter((call) => isFlags(call) || isTasklists(call)), []);
  const verdict = await verifyExtras(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.flags, counts(1, 0, 1));
  assert.deepEqual(verdict.units.tasks, counts(2, 1, 1));
});

test("a step whose optional scopes were not granted is skipped and the run still completes", async () => {
  const root = join(await tempDir(), "archive");
  const calendarScopes = ["calendar:calendar:readonly", "calendar:calendar.event:read"];
  const fake = new FakeFeishu({ ...extrasAccount(), scopes: LOGIN_SCOPES.filter((scope) => !calendarScopes.includes(scope)) });
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");
  assert.deepEqual(report.skipped, [{ module: "extras", step: "calendar", missing_scopes: calendarScopes, required: false }]);
  assert.deepEqual(fake.calls.filter(isCalendar), []);
  await assert.rejects(readdir(join(root, "calendar")), { code: "ENOENT" });
  assert.equal((await verifyExtras(root)).units.calendars?.missing, 1);
});

test("a calendar id that cannot be a file name fails only its own unit", async () => {
  const root = join(await tempDir(), "archive");
  const base = extrasAccount();
  const demo = demoExtras();
  const account: FakeAccount = { ...base, extras: { ...demo, calendars: [...(demo.calendars ?? []), { calendar_id: "..", summary: "Demo odd" }] } };
  const { report } = await backup(root, new FakeFeishu(account));
  assert.equal(report.status, "completed_with_errors");
  assert.deepEqual(report.errors.map((error) => [error.unit, error.id, error.kind]), [["events", "..", "shape"]]);
  assert.deepEqual(await readdir(join(root, "calendar")), [
    "calendars.json",
    "demo_holidays_at_group.calendar.feishu.cn",
    primaryDir,
    "demo_shared_at_group.calendar.feishu.cn",
    "failures.jsonl",
  ]);
  assert.deepEqual((await verifyExtras(root)).units.events, counts(4, 3));
});

test("verify reports extras as not backed up until the module writes something", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(extrasAccount()), { modules: ["chats"] });
  const verdict = await verifyExtras(root);
  assert.equal(verdict.notBackedUp, true);
  assert.equal(verdict.complete, false);
  assert.deepEqual(verdict.units.cards, counts(1, 0));
});

test("verify does not expect per-chat extras for a chat the account has left", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(extrasAccount()), { modules: ["chats"] });
  const account = extrasAccount();
  const fake = new FakeFeishu({ ...account, chats: account.chats.filter((chat) => chat.chat_id !== CARDS_CHAT) });
  const { report } = await backup(root, fake, { modules: ["extras"] });
  assert.equal(report.status, "completed");
  assert.ok(!fake.calls.some((call) => call.params.chat_id === CARDS_CHAT || call.path === "/open-apis/im/v1/messages/mget"));

  const verdict = await verifyExtras(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual([verdict.units.pins, verdict.units.cards], [counts(3, 3), counts(0, 0)]);
});

test("deleted calendars, events, tasks, tasklists and bookmarks stay in the archive while live updates apply", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(extrasAccount()));
  const sharedEventsBefore = await readFile(join(root, "calendar", "demo_shared_at_group.calendar.feishu.cn", "events.jsonl"), "utf8");
  const tasklistBefore = await readFile(join(root, "tasks", "tasklists", `${TASKLIST}.jsonl`), "utf8");

  const base = extrasAccount();
  const demo = demoExtras();
  const afterDelete: FakeAccount = {
    ...base,
    extras: {
      ...demo,
      calendars: (demo.calendars ?? []).filter((cal) => cal.calendar_id !== SHARED),
      events: new Map([
        [
          PRIMARY,
          (demo.events?.get(PRIMARY) ?? [])
            .filter((ev) => ev.event_id !== "demo_event_2_0")
            .map((ev) => (ev.event_id === "demo_event_1_0" ? { ...ev, summary: "Demo standup (updated)" } : ev)),
        ],
        ...[...(demo.events ?? [])].filter(([id]) => id !== PRIMARY && id !== SHARED),
      ]),
      myTasks: (demo.myTasks ?? []).filter((task) => task.guid !== "demo-task-0001"),
      tasklists: (demo.tasklists ?? []).filter((list) => list.guid !== TASKLIST),
      tasklistTasks: new Map([...(demo.tasklistTasks ?? [])].filter(([guid]) => guid !== TASKLIST)),
      flags: { ...demo.flags, flag_items: [], messages: [] },
    },
  };

  const secondClock: Clock = { now: () => new Date("2026-11-23T12:00:00.000Z"), sleep: async () => {}, random: () => 0.5 };
  const secondFake = new FakeFeishu(afterDelete);
  const second = await backup(root, secondFake, { clock: secondClock });
  assert.equal(second.report.status, "completed");

  const primaryEvents = await lines(join(root, "calendar", primaryDir, "events.jsonl"));
  assert.equal(primaryEvents.find((ev) => ev.event_id === "demo_event_1_0")?.summary, "Demo standup (updated)");
  assert.ok(primaryEvents.some((ev) => ev.event_id === "demo_event_2_0"));

  const calendars = (await readJson(join(root, "calendar", "calendars.json"))) as Array<{ calendar_id: string }>;
  assert.ok(calendars.some((cal) => cal.calendar_id === SHARED));
  assert.equal(await readFile(join(root, "calendar", "demo_shared_at_group.calendar.feishu.cn", "events.jsonl"), "utf8"), sharedEventsBefore);
  assert.equal(secondFake.calls.some((call) => call.path === `/open-apis/calendar/v4/calendars/${SHARED}/events`), false);

  const myTasks = await lines(join(root, "tasks", "my_tasks.jsonl"));
  assert.ok(myTasks.some((task) => task.guid === "demo-task-0001"));

  const tasklists = await lines(join(root, "tasks", "tasklists.jsonl"));
  assert.ok(tasklists.some((list) => list.guid === TASKLIST));
  assert.equal(await readFile(join(root, "tasks", "tasklists", `${TASKLIST}.jsonl`), "utf8"), tasklistBefore);
  assert.equal(secondFake.calls.some((call) => call.path === `/open-apis/task/v2/tasklists/${TASKLIST}/tasks`), false);

  const flags = (await readJson(join(root, "im", "flags.json"))) as {
    flag_items: Array<{ item_id: string }>;
    messages: Array<{ message_id: string }>;
  };
  assert.ok(flags.flag_items.some((item) => item.item_id === "om_demo_text_000"));
  assert.ok(flags.messages.some((msg) => msg.message_id === "om_demo_text_000"));

  assert.equal((await verifyExtras(root)).complete, true);

  const beforeThird = await snapshot(root, ["runs"]);
  const thirdClock: Clock = { now: () => new Date("2026-11-24T12:00:00.000Z"), sleep: async () => {}, random: () => 0.5 };
  const third = await backup(root, new FakeFeishu(afterDelete), { clock: thirdClock });
  assert.equal(third.report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), beforeThird);
});
