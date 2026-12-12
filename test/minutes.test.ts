import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { runBackup, type BackupOptions } from "../src/backup/run.ts";
import { minutesModule } from "../src/modules/minutes.ts";
import { recordingsModule } from "../src/modules/recordings.ts";
import type { Clock } from "../src/types.ts";
import { verifyArchive } from "../src/verify.ts";
import { demoAccount } from "./demoAccount.ts";
import { FakeFeishu, type FakeAccount, type FakeCall } from "./fakeFeishu.ts";
import {
  busyMinutes,
  demoMinutes,
  demoMinutesExports,
  MINUTE_DENIED,
  MINUTE_NOT_READY,
  MINUTE_ON_BOUNDARY,
  MINUTE_WITH_NOTE,
  NOTE_ID,
  VERBATIM_DOC,
  type FakeMinute,
} from "./fake/minutes.ts";
import { contents, snapshot, tempDir } from "./helpers.ts";

function fixedClock(iso: string): Clock {
  return { now: () => new Date(iso), sleep: async () => {}, random: () => 0.5 };
}

// Search covers every UTC month from 2018-01 through now. A clock in March
// 2018 keeps that to three windows, so the crash test stays fast.
const CLOCK = fixedClock("2018-03-20T12:00:00.000Z");
const AT = "2018-03-20T12:00:00.000Z";

const backup = (root: string, fake: FakeFeishu, extra: Partial<BackupOptions> = {}) =>
  runBackup({ root, transport: fake, clock: CLOCK, modules: ["minutes", "recordings"], ...extra });

const withMinutes = (minutes: readonly FakeMinute[], extra: Partial<FakeAccount> = {}): FakeAccount => ({
  ...demoAccount(),
  minutes: { ...demoMinutes(), minutes },
  ...extra,
});

const lines = async (file: string): Promise<unknown[]> =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

const json = async (file: string): Promise<any> => JSON.parse(await readFile(file, "utf8"));

const units = async (root: string) => {
  const result = await verifyArchive(root, ["minutes", "recordings"]);
  return { complete: result.complete, units: new Map(result.modules.flatMap((module) => module.units)) };
};

const isShortcut = (command: string, token?: string) => (call: FakeCall) =>
  call.kind === "shortcut" && call.path === command && (token === undefined || Object.values(call.params).includes(token));
const isMinuteGet = (token: string) => (call: FakeCall) => call.kind === "get" && call.path === `/open-apis/minutes/v1/minutes/${token}`;

const NOT_READY_ERROR = { exitCode: 1, type: "api", subtype: "unknown", code: 2091003, message: "minute is not ready" };
const DENIED_ERROR = { exitCode: 3, type: "authorization", subtype: "permission_denied", code: 2091005, message: "no permission to export this minute's media" };
const NETWORK = { exit: 4, error: { type: "network", subtype: "timeout", message: "dial timeout", retryable: true } };

test("minutes and recordings back up end to end", async () => {
  const root = join(await tempDir(), "archive");
  const { report } = await backup(root, new FakeFeishu(demoAccount()));
  assert.equal(report.status, "completed");
  assert.deepEqual(report.errors, []);

  // Newest window first, API order within it; the boundary Minute two windows found appears once.
  const index = await json(join(root, "minutes", "index.json"));
  assert.deepEqual(
    index.map((item: { token?: string; minute_token?: string }) => item.token ?? item.minute_token),
    [MINUTE_WITH_NOTE, MINUTE_ON_BOUNDARY, MINUTE_NOT_READY, MINUTE_DENIED],
  );

  const minutes = join(root, "minutes");
  assert.deepEqual(await readdir(minutes), [
    MINUTE_WITH_NOTE,
    MINUTE_ON_BOUNDARY,
    MINUTE_DENIED,
    "failures.jsonl",
    "index.json",
    "recordings.jsonl",
    "recordings_failures.jsonl",
  ].sort());
  const noted = join(minutes, MINUTE_WITH_NOTE);
  assert.deepEqual(await readdir(noted), ["Demo weekly sync-20180305.m4a", "detail.json", "minute.json", "note", "transcript.txt"]);
  assert.deepEqual(await readdir(join(noted, "note")), [
    "Demo weekly sync notes.docx",
    "Demo weekly sync notes.md",
    "Demo weekly sync transcript.docx",
    "Demo weekly sync transcript.md",
    "detail.json",
  ]);
  assert.equal(await readFile(join(noted, "note", "Demo weekly sync notes.md"), "utf8"), "# Demo weekly sync notes\n");
  assert.equal((await json(join(noted, "note", "detail.json"))).note_id, NOTE_ID);
  assert.equal((await json(join(noted, "detail.json"))).minutes[0].note_id, NOTE_ID);
  assert.equal((await json(join(noted, "minute.json"))).minute.token, MINUTE_WITH_NOTE);
  const transcript = demoMinutes().minutes.find((minute) => minute.token === MINUTE_WITH_NOTE)?.transcript;
  assert.equal(await readFile(join(noted, "transcript.txt"), "utf8"), transcript);
  // No transcript_file means no transcript; a denied recording leaves only metadata.
  assert.deepEqual(await readdir(join(minutes, MINUTE_DENIED)), ["detail.json", "minute.json"]);

  assert.deepEqual(await lines(join(minutes, "failures.jsonl")), [{ token: MINUTE_NOT_READY, stage: "minute", error: NOT_READY_ERROR, at: AT }]);
  assert.deepEqual(await lines(join(minutes, "recordings_failures.jsonl")), [
    { token: MINUTE_NOT_READY, error: NOT_READY_ERROR, at: AT },
    { token: MINUTE_DENIED, error: DENIED_ERROR, at: AT },
  ]);
  const sizeOf = async (token: string, file: string) => (await stat(join(minutes, token, file))).size;
  assert.deepEqual(await lines(join(minutes, "recordings.jsonl")), [
    { token: MINUTE_WITH_NOTE, file: "Demo weekly sync-20180305.m4a", size_bytes: await sizeOf(MINUTE_WITH_NOTE, "Demo weekly sync-20180305.m4a"), at: AT },
    { token: MINUTE_ON_BOUNDARY, file: "Demo boundary call-20180201.m4a", size_bytes: await sizeOf(MINUTE_ON_BOUNDARY, "Demo boundary call-20180201.m4a"), at: AT },
  ]);
  assert.deepEqual(
    report.permanent_failures.map((failure) => [failure.module, failure.unit, failure.id]),
    [
      ["minutes", "minute", MINUTE_NOT_READY],
      ["recordings", "recording", MINUTE_NOT_READY],
      ["recordings", "recording", MINUTE_DENIED],
    ],
  );

  const verdict = await units(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.get("minutes"), { expected: 4, present: 3, failed: 1, missing: 0 });
  assert.deepEqual(verdict.units.get("notes"), { expected: 1, present: 1, failed: 0, missing: 0 });
  assert.deepEqual(verdict.units.get("recordings"), { expected: 4, present: 2, failed: 2, missing: 0 });
});

test("a second run changes no file and only searches", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const before = await snapshot(root, ["runs"]);

  const fake = new FakeFeishu(demoAccount());
  const { report } = await backup(root, fake, { clock: fixedClock("2018-03-21T08:00:00.000Z") });
  assert.equal(report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);
  assert.deepEqual(
    fake.calls.map((call) => `${call.kind} ${call.path} ${call.params.start ?? ""}`).sort(),
    [
      "get /open-apis/authen/v1/user_info ",
      "shortcut minutes +search 2018-01-01T00:00:00Z",
      "shortcut minutes +search 2018-02-01T00:00:00Z",
      "shortcut minutes +search 2018-03-01T00:00:00Z",
    ],
  );
});

// recordings.jsonl logs each download as it finishes, so with several running
// at once its lines come in finishing order. Every other file must match byte for byte.
const RECORDINGS_LOG = join("minutes", "recordings.jsonl");
const settled = (files: Map<string, string>): Map<string, string> =>
  new Map([...files].map(([path, text]) => [path, path === RECORDINGS_LOG ? Buffer.from(text, "base64").toString("utf8").split("\n").sort().join("\n") : text]));

test("a run that crashes after any number of calls, then a rerun, ends byte-identical", async () => {
  const baselineRoot = join(await tempDir(), "archive");
  const baselineFake = new FakeFeishu(demoAccount());
  await backup(baselineRoot, baselineFake);
  const baseline = settled(contents(await snapshot(baselineRoot, ["runs"])));
  const totalCalls = baselineFake.calls.length;
  assert.ok(totalCalls > 15);

  const scenarios = [
    ...Array.from({ length: totalCalls - 1 }, (_, i) => ({ crashAfter: i + 1, itemConcurrency: 8 })),
    ...[4, 9, totalCalls - 3].map((crashAfter) => ({ crashAfter, itemConcurrency: 1 })),
  ];
  for (const { crashAfter, itemConcurrency } of scenarios) {
    const root = join(await tempDir(), "archive");
    const crashing = new FakeFeishu(demoAccount());
    crashing.crashAfter = crashAfter;
    const crashed = await backup(root, crashing, { itemConcurrency });
    assert.equal(crashed.report.status, "failed", `crash after ${crashAfter}`);
    assert.match(crashed.report.fatal ?? "", /simulated crash/);

    const rerun = await backup(root, new FakeFeishu(demoAccount()), { itemConcurrency });
    assert.equal(rerun.report.status, "completed", `rerun after crash at ${crashAfter}`);
    assert.deepEqual(settled(contents(await snapshot(root, ["runs"]))), baseline, `crash after ${crashAfter} calls, item concurrency ${itemConcurrency}`);
  }
});

test("a month at the search cap is split until every window is under it", async () => {
  const root = join(await tempDir(), "archive");
  const all = [...demoMinutes().minutes, ...busyMinutes(60, "2018-02-10T00:00:00.000Z")];
  const fake = new FakeFeishu(withMinutes(all, { scopes: ["minutes:minutes.search:read"] }));
  const { report } = await backup(root, fake, { modules: ["minutes"] });
  assert.deepEqual(report.errors, []);

  const newestFirst = [...all].sort((a, b) => b.createTimeMs - a.createTimeMs).map((minute) => minute.token);
  const index = await json(join(root, "minutes", "index.json"));
  assert.deepEqual(index.map((item: { token?: string; minute_token?: string }) => item.token ?? item.minute_token), newestFirst);

  for (const call of fake.calls.filter(isShortcut("minutes +search"))) {
    const span = Date.parse(String(call.params.end)) - Date.parse(String(call.params.start));
    assert.ok(span > 0 && span <= 31 * 86_400_000, `${call.params.start} .. ${call.params.end}`);
  }
});

test("a window under two seconds that still hits the cap keeps what it got and reports it", async () => {
  const root = join(await tempDir(), "archive");
  const sameInstant = busyMinutes(51, "2018-02-10T00:00:00.000Z", 0);
  const fake = new FakeFeishu(withMinutes([...demoMinutes().minutes, ...sameInstant], { scopes: ["minutes:minutes.search:read"] }));
  const { report } = await backup(root, fake, { modules: ["minutes"] });
  assert.equal(report.status, "completed_with_errors");
  assert.ok(report.errors.length > 0);
  assert.ok(report.errors.every((error) => error.unit === "search" && error.kind === "capped"), JSON.stringify(report.errors));

  const tokens: string[] = (await json(join(root, "minutes", "index.json"))).map((item: { token?: string; minute_token?: string }) => item.token ?? item.minute_token);
  assert.equal(tokens.filter((token) => token.startsWith("obcn_demo_busy_")).length, 50);
  assert.equal(new Set(tokens).size, tokens.length);
});

test("a failed search keeps the previous index and is not recorded", async () => {
  const root = join(await tempDir(), "archive");
  const denied = { exit: 1, error: { type: "api", subtype: "unknown", code: 2091005, message: "search denied" } };

  // First run: one window fails, so no index is written and nothing else runs.
  const first = new FakeFeishu(demoAccount());
  first.script((call) => isShortcut("minutes +search")(call) && call.params.start === "2018-02-01T00:00:00Z", denied);
  const failed = await backup(root, first);
  assert.equal(failed.report.status, "completed_with_errors");
  assert.deepEqual(failed.report.errors.map((error) => [error.unit, error.id]), [["search", "2018-02-01T00:00:00Z/2018-03-01T00:00:00Z"]]);
  assert.deepEqual(failed.report.permanent_failures, []);
  await assert.rejects(readdir(join(root, "minutes")), { code: "ENOENT" });
  assert.equal((await minutesModule.verify(root)).notBackedUp, true);
  assert.equal((await recordingsModule.verify(root)).notBackedUp, true);

  await backup(root, new FakeFeishu(demoAccount()));
  const index = join(root, "minutes", "index.json");
  const before = { text: await readFile(index, "utf8"), mtimeMs: (await stat(index)).mtimeMs };

  // A new Minute appears, but a window fails: the old index stays as it was.
  const newer: FakeMinute = { token: "obcn_demo_m05", title: "Demo newer", createTimeMs: Date.parse("2018-03-15T09:00:00.000Z"), recording: new Uint8Array([1]) };
  const later = new FakeFeishu(withMinutes([...demoMinutes().minutes, newer]));
  later.script((call) => isShortcut("minutes +search")(call) && call.params.start === "2018-01-01T00:00:00Z", NETWORK, NETWORK, NETWORK);
  const kept = await backup(root, later);
  assert.equal(kept.report.status, "completed_with_errors");
  assert.equal(await readFile(index, "utf8"), before.text);
  assert.equal((await stat(index)).mtimeMs, before.mtimeMs);
  assert.equal(later.calls.some((call) => Object.values(call.params).includes("obcn_demo_m05")), false);
});

test("note exports that share a name keep both, the later one suffixed with its doc token", async () => {
  const root = join(await tempDir(), "archive");
  const sameName = demoMinutesExports().map(([token, entry]): [string, typeof entry] => [token, { ...entry, name: "Demo weekly sync" }]);
  const fake = new FakeFeishu({ ...demoAccount(), exports: new Map(sameName) });
  const { report } = await backup(root, fake, { modules: ["minutes"] });
  assert.equal(report.status, "completed");
  const suffix = ` [${VERBATIM_DOC.slice(-6)}]`;
  assert.deepEqual(await readdir(join(root, "minutes", MINUTE_WITH_NOTE, "note")), [
    "Demo weekly sync.docx",
    "Demo weekly sync.md",
    `Demo weekly sync${suffix}.docx`,
    `Demo weekly sync${suffix}.md`,
    "detail.json",
  ].sort());
  assert.equal(await readFile(join(root, "minutes", MINUTE_WITH_NOTE, "note", `Demo weekly sync${suffix}.md`), "utf8"), "# Demo transcript\n");
});

test("transient failures are retried next run; permanent ones are recorded once and never retried", async () => {
  const root = join(await tempDir(), "archive");
  const timedOut = demoMinutesExports().map(([token, entry]): [string, typeof entry] => [token, token === VERBATIM_DOC ? { ...entry, timedOut: true } : entry]);
  const flaky = new FakeFeishu({ ...demoAccount(), exports: new Map(timedOut) });
  flaky.script(isShortcut("minutes +detail", MINUTE_ON_BOUNDARY), NETWORK, NETWORK, NETWORK);
  flaky.script(isShortcut("minutes +download", MINUTE_WITH_NOTE), NETWORK, NETWORK, NETWORK);
  const first = await backup(root, flaky);
  assert.equal(first.report.status, "completed_with_errors");
  assert.deepEqual(
    first.report.errors.map((error) => [error.module, error.unit, error.id, error.kind]),
    [
      ["minutes", "detail", MINUTE_ON_BOUNDARY, "transient"],
      ["minutes", "note", MINUTE_WITH_NOTE, "transient"],
      ["recordings", "recording", MINUTE_WITH_NOTE, "transient"],
    ],
  );
  const noteDir = join(root, "minutes", MINUTE_WITH_NOTE, "note");
  await assert.rejects(readdir(noteDir), { code: "ENOENT" });
  assert.deepEqual((await lines(join(root, "minutes", "failures.jsonl"))).map((line) => (line as { token: string }).token), [MINUTE_NOT_READY]);
  const before = await units(root);
  assert.equal(before.complete, false);
  assert.deepEqual(before.units.get("minutes"), { expected: 4, present: 2, failed: 1, missing: 1 });
  assert.deepEqual(before.units.get("notes"), { expected: 1, present: 0, failed: 0, missing: 1 });
  // Recordings do not wait for details: the boundary Minute's still downloads.
  assert.deepEqual(before.units.get("recordings"), { expected: 4, present: 1, failed: 2, missing: 1 });

  const second = new FakeFeishu(demoAccount());
  const { report } = await backup(root, second);
  assert.equal(report.status, "completed");
  assert.equal((await units(root)).complete, true);
  assert.equal(second.calls.some(isMinuteGet(MINUTE_NOT_READY)), false);
  assert.equal(second.calls.some(isShortcut("minutes +download", MINUTE_DENIED)), false);
  assert.ok(second.calls.some(isShortcut("minutes +detail", MINUTE_ON_BOUNDARY)));
  assert.equal(second.calls.some(isMinuteGet(MINUTE_ON_BOUNDARY)), false, "minute.json from the first run is kept");
  assert.equal((await lines(join(root, "minutes", "failures.jsonl"))).length, 1);

  // Deleting a failure line retries that unit.
  await writeFile(join(root, "minutes", "failures.jsonl"), "");
  const third = new FakeFeishu(demoAccount());
  await backup(root, third);
  assert.ok(third.calls.some(isMinuteGet(MINUTE_NOT_READY)));
  assert.equal((await lines(join(root, "minutes", "failures.jsonl"))).length, 1);
});

test("a note that fails permanently is recorded once and not retried", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(demoAccount());
  fake.script(isShortcut("note +detail"), { exit: 3, error: { type: "authorization", subtype: "permission_denied", code: 2091005, message: "no permission to read this note" } });
  const { report } = await backup(root, fake, { modules: ["minutes"] });
  assert.equal(report.status, "completed");
  assert.deepEqual(
    (await lines(join(root, "minutes", "failures.jsonl"))).map((line) => [(line as { token: string }).token, (line as { stage: string }).stage]),
    [
      [MINUTE_NOT_READY, "minute"],
      [MINUTE_WITH_NOTE, "note"],
    ],
  );
  assert.deepEqual((await units(root)).units.get("notes"), { expected: 1, present: 0, failed: 1, missing: 0 });

  const again = new FakeFeishu(demoAccount());
  await backup(root, again, { modules: ["minutes"] });
  assert.equal(again.calls.some(isShortcut("note +detail")), false);
});

test("an archive an older tool started is taken over: its files and failure lines are honoured", async () => {
  const root = join(await tempDir(), "archive");
  const minutes = join(root, "minutes");
  const noted = join(minutes, MINUTE_WITH_NOTE);
  await mkdir(join(noted, "note"), { recursive: true });
  // What the old scripts left: indent=1 JSON, a recording, an unknown file in note/,
  // and failure lines with { type, message } errors and Unix-second timestamps.
  const oldDetail = JSON.stringify({ minutes: [{ minute_token: MINUTE_WITH_NOTE, title: "Demo weekly sync", note_id: NOTE_ID, artifacts: {} }] }, null, 1);
  await writeFile(join(noted, "detail.json"), oldDetail);
  await writeFile(join(noted, "minute.json"), JSON.stringify({ minute: { token: MINUTE_WITH_NOTE } }, null, 1));
  await writeFile(join(noted, "Demo weekly sync.m4a"), "demo old recording");
  await writeFile(join(noted, "note", "failure.json"), '{"demo": true}\n');
  const legacy = (token: string, stage?: string) =>
    JSON.stringify({ token, ...(stage === undefined ? {} : { stage }), error: { type: "api", message: "demo old failure" }, at: 1700000000 }) + "\n";
  await writeFile(join(minutes, "failures.jsonl"), legacy(MINUTE_ON_BOUNDARY, "detail") + legacy(MINUTE_DENIED, "minute"));
  await writeFile(join(minutes, "recordings_failures.jsonl"), legacy(MINUTE_ON_BOUNDARY));

  const fake = new FakeFeishu(demoAccount());
  const { report } = await backup(root, fake);
  assert.equal(report.status, "completed");
  assert.equal(await readFile(join(noted, "detail.json"), "utf8"), oldDetail);
  assert.equal(await readFile(join(noted, "note", "failure.json"), "utf8"), '{"demo": true}\n');
  assert.ok((await readdir(join(noted, "note"))).includes("detail.json"));

  const touched = (token: string) => fake.calls.filter((call) => Object.values(call.params).includes(token) || isMinuteGet(token)(call));
  assert.deepEqual(touched(MINUTE_WITH_NOTE), [], "detail.json and the recording are already there");
  assert.deepEqual(touched(MINUTE_ON_BOUNDARY), [], "legacy detail and recording failures");
  assert.deepEqual(touched(MINUTE_DENIED).map((call) => call.path), ["minutes +download"], "legacy minute failure");

  const verdict = await units(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.get("minutes"), { expected: 4, present: 1, failed: 3, missing: 0 });
  assert.deepEqual(verdict.units.get("recordings"), { expected: 4, present: 1, failed: 3, missing: 0 });
});

test("--no-media skips recordings until a run with media", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu(demoAccount());
  await backup(root, fake, { media: false });
  assert.equal(fake.calls.some(isShortcut("minutes +download")), false);
  assert.deepEqual((await units(root)).units.get("recordings"), { expected: 4, present: 0, failed: 0, missing: 4 });

  await backup(root, new FakeFeishu(demoAccount()));
  assert.deepEqual((await units(root)).units.get("recordings"), { expected: 4, present: 2, failed: 2, missing: 0 });
});

test("a file lark-cli reports saving outside its output dir is not moved into the archive", async () => {
  const root = join(await tempDir(), "archive");
  const escaping = demoMinutes().minutes.map((minute) => (minute.token === MINUTE_WITH_NOTE ? { ...minute, recordingOutsideOutputDir: true } : minute));
  const { report } = await backup(root, new FakeFeishu(withMinutes(escaping)));
  assert.deepEqual(report.errors.map((error) => [error.unit, error.id, error.kind]), [["recording", MINUTE_WITH_NOTE, "shape"]]);
  assert.deepEqual(await readdir(join(root, "minutes", MINUTE_WITH_NOTE)), ["detail.json", "minute.json", "note", "transcript.txt"]);
});

test("the recordings log lists Minutes in index order whatever order their downloads finish in", async () => {
  const root = join(await tempDir(), "archive");
  const slowFirst = demoMinutes().minutes.map((minute) => (minute.token === MINUTE_WITH_NOTE ? { ...minute, downloadDelayMs: 100 } : minute));
  await backup(root, new FakeFeishu(withMinutes(slowFirst)));
  const logged = (await lines(join(root, "minutes", "recordings.jsonl"))).map((line) => (line as { token: string }).token);
  assert.deepEqual(logged, [MINUTE_WITH_NOTE, MINUTE_ON_BOUNDARY]);
});

test("deleted Minutes with a folder on disk stay in the index; index-only ones are dropped", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const beforeFolder = await snapshot(join(root, "minutes", MINUTE_WITH_NOTE));
  assert.equal((await readdir(join(root, "minutes"))).includes(MINUTE_NOT_READY), false);

  const gone = new Set([MINUTE_WITH_NOTE, MINUTE_NOT_READY]);
  const remaining = demoMinutes().minutes.filter((minute) => !gone.has(minute.token));
  const afterDelete = withMinutes(remaining);

  const secondFake = new FakeFeishu(afterDelete);
  const second = await backup(root, secondFake, { clock: fixedClock("2018-03-21T08:00:00.000Z") });
  assert.equal(second.report.status, "completed");

  const indexTokens = (await json(join(root, "minutes", "index.json"))).map((item: { token?: string; minute_token?: string }) => item.token ?? item.minute_token);
  assert.ok(indexTokens.includes(MINUTE_WITH_NOTE));
  assert.equal(indexTokens.includes(MINUTE_NOT_READY), false);
  assert.deepEqual(await snapshot(join(root, "minutes", MINUTE_WITH_NOTE)), beforeFolder);
  assert.deepEqual(
    secondFake.calls.filter((call) => Object.values(call.params).includes(MINUTE_WITH_NOTE) || isMinuteGet(MINUTE_WITH_NOTE)(call)),
    [],
  );

  const verdict = await units(root);
  assert.equal(verdict.complete, true);

  const beforeThird = await snapshot(root, ["runs"]);
  const third = await backup(root, new FakeFeishu(afterDelete), { clock: fixedClock("2018-03-22T08:00:00.000Z") });
  assert.equal(third.report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), beforeThird);
});
