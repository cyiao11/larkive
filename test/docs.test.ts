import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { runBackup, type BackupOptions } from "../src/backup/run.ts";
import { placeChildren, safeName } from "../src/modules/docs/naming.ts";
import type { Clock, RawItem } from "../src/types.ts";
import { verifyArchive } from "../src/verify.ts";
import { demoAccount } from "./demoAccount.ts";
import { DEMO_SPACE, type FakeDocs } from "./fake/docs.ts";
import { FakeFeishu, type FakeAccount, type FakeCall, type FakeExport } from "./fakeFeishu.ts";
import { contents, snapshot, tempDir } from "./helpers.ts";

const fixedClock = (iso: string): Clock => ({ now: () => new Date(iso), sleep: async () => {}, random: () => 0.5 });
const CLOCK = fixedClock("2026-11-22T12:00:00.000Z");

const backup = (root: string, fake: FakeFeishu, extra: Partial<BackupOptions> = {}) =>
  runBackup({ root, transport: fake, clock: CLOCK, modules: ["docs"], ...extra });

const verifyDocs = async (root: string) => {
  const docs = (await verifyArchive(root, ["docs"])).modules[0];
  assert.ok(docs !== undefined);
  return { ...docs, units: Object.fromEntries(docs.units) };
};

async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(current, entry.name));
      // Archive-relative, with / as in index.jsonl, on every platform.
      else found.push(relative(dir, join(current, entry.name)).split(sep).join("/"));
    }
  };
  await walk(dir);
  return found.sort();
}

const jsonLines = async (file: string): Promise<RawItem[]> =>
  (await readFile(file, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawItem);

const text = (root: string, path: string): Promise<string> => readFile(join(root, path), "utf8");

// The demo account with its docs and exports changed.
function withDocs(change: (docs: FakeDocs, exports: Map<string, FakeExport>) => FakeDocs): FakeAccount {
  const account = demoAccount();
  const exports = new Map(account.exports);
  const docs = change(account.docs as FakeDocs, exports);
  return { ...account, docs, exports };
}

const rootItem = (token: string, type: string, name: string): RawItem => ({ token, name, type, parent_token: "fldcndemoroot" });
const withRootItems = (docs: FakeDocs, change: (items: readonly RawItem[]) => readonly RawItem[]): FakeDocs => ({
  ...docs,
  folders: new Map([...docs.folders, ["fldcndemoroot", change(docs.folders.get("fldcndemoroot") ?? [])]]),
});
const docxExport = (token: string): FakeExport => ({ type: "docx", name: "Demo plan", files: { docx: `demo docx ${token}`, markdown: `# demo markdown ${token}\n` } });

// Every file the demo account leaves under docs/, as the scripts' naming rule gives it.
const DEMO_FILES = [
  "drive/Demo base.base/attachments/boxcndemoatt1-demo pic.png",
  "drive/Demo base.base/attachments/boxcndemoatt2-demo_scan_.pdf",
  "drive/Demo base.base/tbldemo1.records.json",
  "drive/Demo base.xlsx",
  "drive/Demo folder/Demo nested/Demo deep sheet.comments.json",
  "drive/Demo folder/Demo nested/Demo deep sheet.xlsx",
  "drive/Demo mind.mindnote.json",
  "drive/Demo plan [planbb].comments.json",
  "drive/Demo plan [planbb].docx",
  "drive/Demo plan [planbb].md",
  "drive/Demo plan.comments.json",
  "drive/Demo plan.docx",
  "drive/Demo plan.md",
  "drive/Demo sheet.comments.json",
  "drive/Demo sheet.xlsx",
  "drive/Demo slides.comments.json",
  "drive/Demo 周报.docx",
  "drive/demo a_b.comments.json",
  "drive/demo a_b.xlsx",
  "drive/demo report.PDF",
  "drive/demo report.PDF.comments.json",
  "drive/demo 周报 [eekly1].comments.json",
  "drive/demo 周报 [eekly1].docx",
  "drive/demo 周报 [eekly1].md",
  "drive/untitled [blank1].mindnote.json",
  "drive/untitled.comments.json",
  "drive/untitled.docx",
  "drive/untitled.md",
  "failures.jsonl",
  "index.jsonl",
  "wiki/Demo library/Demo private.comments.json",
  "wiki/Demo library/Demo private.docx",
  "wiki/Demo library/Demo private.md",
  "wiki/Demo space [edemo2]/Demo other mind.mindnote.json",
  "wiki/Demo space/Demo wiki home.comments.json",
  "wiki/Demo space/Demo wiki home.docx",
  "wiki/Demo space/Demo wiki home.md",
  "wiki/Demo space/Demo wiki home/Demo wiki sheet.comments.json",
  "wiki/Demo space/Demo wiki home/Demo wiki sheet.xlsx",
];

test("safeName follows Python's string rules", () => {
  const ch = (code: number) => String.fromCodePoint(code);
  assert.equal(safeName(`${ch(0x3000)}demo${ch(0x3000)}`), "demo");
  assert.equal(safeName(`${ch(0x85)}demo${ch(0x85)}`), "demo");
  assert.equal(safeName(`${ch(0xfeff)}demo${ch(0xfeff)}`), `${ch(0xfeff)}demo${ch(0xfeff)}`);
  assert.equal(safeName("\tdemo\t"), "_demo_");
  assert.equal(safeName("demo . . "), "demo");
  assert.equal(safeName("..."), "untitled");
  assert.equal(safeName(""), "untitled");
  assert.equal(safeName(ch(0x1f600).repeat(130)), ch(0x1f600).repeat(120));
  assert.equal(safeName('demo<>:"/\\|?*'), "demo_________");
});

test("clashes sort by code point, so an astral title follows a private-use one", () => {
  const child = (id: string, title: string) => ({ id, title, token: `tok_demo_${id}`, occupies: () => [] });
  // UTF-16 order would put the astral U+1F600 (a surrogate pair) before U+E000; Python does not.
  const astral = `demo${String.fromCodePoint(0x1f600)}`;
  const privateUse = `demo${String.fromCodePoint(0xe000)}`;
  assert.deepEqual(placeChildren([child("a", astral), child("b", privateUse)], new Map(), new Set()), [astral, privateUse]);
  assert.deepEqual(placeChildren([child("a", "Demo"), child("b", "demo"), child("c", "DEMO")], new Map(), new Set()), [
    "Demo [demo_a]",
    "demo [demo_b]",
    "DEMO",
  ]);
});

test("docs backup walks Drive and every wiki space and fetches every output", async () => {
  const root = join(await tempDir(), "archive");
  const { report } = await backup(root, new FakeFeishu(demoAccount()));
  assert.equal(report.status, "completed");
  assert.deepEqual(report.errors, []);
  assert.deepEqual(await filesUnder(join(root, "docs")), DEMO_FILES);

  const index = await jsonLines(join(root, "docs", "index.jsonl"));
  assert.deepEqual(Object.keys(index[0] ?? {}), ["source", "type", "token", "title", "raw", "base", "dir", "targets"]);
  // Depth first, each directory in listing order; wiki entries carry the node's obj_type and obj_token.
  assert.deepEqual(
    index.map((entry) => `${entry.source} ${entry.type} ${entry.token} ${entry.dir} | ${entry.base}`),
    [
      "drive docx doxcndemoplanbb drive | Demo plan [planbb]",
      "drive docx doxcndemoplanaa drive | Demo plan",
      "drive docx doxcndemoweekly1 drive | demo 周报 [eekly1]",
      "drive doc doccndemoweekly2 drive | Demo 周报",
      "drive docx doxcndemountitled drive | untitled",
      "drive mindnote bmncndemoblank1 drive | untitled [blank1]",
      "drive sheet shtcndemoslash drive | demo a_b",
      "drive sheet shtcndemosheet drive | Demo sheet",
      "drive bitable bascndemobase drive | Demo base",
      "drive slides sldcndemoslides drive | Demo slides",
      "drive file boxcndemoreport drive | demo report.PDF",
      "drive mindnote bmncndemomind drive | Demo mind",
      "drive shortcut shortcutdemo1 drive | Demo shortcut",
      "drive folder fldcndemofolder drive | Demo folder",
      "drive folder fldcndemonested drive/Demo folder | Demo nested",
      "drive sheet shtcndemodeep drive/Demo folder/Demo nested | Demo deep sheet",
      "drive folder fldcndemolocked drive | Demo locked",
      "wiki docx doxcndemowikihome wiki/Demo space | Demo wiki home",
      "wiki sheet shtcndemowikisheet wiki/Demo space/Demo wiki home | Demo wiki sheet",
      "wiki mindnote bmncndemoother wiki/Demo space [edemo2] | Demo other mind",
      "wiki docx doxcndemoprivate wiki/Demo library | Demo private",
    ],
  );
  assert.deepEqual(index[1]?.targets, ["docs/drive/Demo plan.docx", "docs/drive/Demo plan.md"]);
  assert.deepEqual(index[10]?.targets, ["docs/drive/demo report.PDF"]);
  assert.deepEqual(index[11]?.targets, []);
  assert.equal((index[17]?.raw as RawItem).node_token, "wikcndemohome");

  // Each file holds its own document, however the titles clash.
  assert.equal(await text(root, "docs/drive/Demo plan.docx"), "demo docx doxcndemoplanaa");
  assert.equal(await text(root, "docs/drive/Demo plan [planbb].md"), "# demo markdown doxcndemoplanbb\n");
  assert.equal(await text(root, "docs/drive/Demo 周报.docx"), "demo docx doccndemoweekly2");
  assert.equal(await text(root, "docs/drive/demo report.PDF"), "%PDF-1.4 demo report");
  assert.deepEqual(JSON.parse(await text(root, "docs/drive/Demo plan.comments.json")).map((item: RawItem) => item.comment_id), ["demo_c1", "demo_c2"]);
  assert.deepEqual(JSON.parse(await text(root, "docs/drive/Demo mind.mindnote.json")).nodes.map((item: RawItem) => item.id), ["demo_n1", "demo_n2"]);
  const records = JSON.parse(await text(root, "docs/drive/Demo base.base/tbldemo1.records.json"));
  assert.deepEqual(Object.keys(records), ["table", "fields", "records"]);
  assert.equal(records.table.table_id, "tbldemo1");
  assert.equal(records.records.length, 3);
  assert.equal(await text(root, "docs/drive/Demo base.base/attachments/boxcndemoatt1-demo pic.png"), "demo png");

  const failures = await jsonLines(join(root, "docs", "failures.jsonl"));
  assert.deepEqual(Object.keys(failures[0] ?? {}), ["token", "type", "format", "path", "error", "at"]);
  assert.deepEqual(
    failures.map((failure) => [failure.format, failure.path, failure.token]),
    [
      ["folder", "docs/drive/Demo locked", "fldcndemolocked"],
      ["pptx", "docs/drive/Demo slides.pptx", "sldcndemoslides"],
      ["comments", "docs/drive/Demo 周报.comments.json", "doccndemoweekly2"],
      ["attachment", "docs/drive/Demo base.base/attachments/boxcndemoatt3-file", "boxcndemoatt3"],
    ],
  );
  assert.deepEqual(
    report.permanent_failures.map((failure) => [failure.module, failure.unit, failure.id]),
    failures.map((failure) => ["docs", failure.format, failure.path]),
  );

  const verdict = await verifyDocs(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units, {
    exports: { expected: 19, present: 18, failed: 1, missing: 0 },
    files: { expected: 1, present: 1, failed: 0, missing: 0 },
    comments: { expected: 13, present: 12, failed: 1, missing: 0 },
    mindnotes: { expected: 3, present: 3, failed: 0, missing: 0 },
    bases: { expected: 1, present: 1, failed: 0, missing: 0 },
    records: { expected: 1, present: 1, failed: 0, missing: 0 },
    attachments: { expected: 3, present: 2, failed: 1, missing: 0 },
  });
  assert.deepEqual(verdict.lines, ["entries 21 (drive 17, wiki 4)", "directories that could not be listed: docs/drive/Demo locked"]);
});

const isListing = (call: FakeCall): boolean =>
  call.kind === "get" &&
  (call.path === "/open-apis/drive/explorer/v2/root_folder/meta" ||
    call.path === "/open-apis/drive/v1/files" ||
    call.path.startsWith("/open-apis/wiki/v2/spaces") ||
    call.path.endsWith("/tables"));

test("a second run lists again and changes no file", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const before = await snapshot(root, ["runs"]);

  const fake = new FakeFeishu(demoAccount());
  const { report } = await backup(root, fake, { clock: fixedClock("2026-11-23T08:00:00.000Z") });
  assert.equal(report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);
  // Only listings: recorded failures (the locked folder, the slides export,
  // the legacy doc's comments, the gone attachment) are not tried again.
  assert.deepEqual(
    fake.calls.filter((call) => call.path !== "/open-apis/authen/v1/user_info" && !isListing(call)),
    [],
  );
  assert.equal(fake.calls.filter((call) => call.params.folder_token === "fldcndemolocked").length, 0);
});

test("a run that crashes after any number of calls, then a rerun, ends byte-identical", async () => {
  const baselineRoot = join(await tempDir(), "archive");
  const baselineFake = new FakeFeishu(demoAccount());
  await backup(baselineRoot, baselineFake);
  const baseline = contents(await snapshot(baselineRoot, ["runs"]));
  const totalCalls = baselineFake.calls.length;
  assert.ok(totalCalls > 40);

  const scenarios = [
    ...Array.from({ length: totalCalls - 1 }, (_, i) => ({ crashAfter: i + 1, itemConcurrency: 1 })),
    ...[5, 17, 33, totalCalls - 3].map((crashAfter) => ({ crashAfter, itemConcurrency: 8 })),
  ];
  const scenario = async ({ crashAfter, itemConcurrency }: (typeof scenarios)[number]): Promise<void> => {
    const root = join(await tempDir(), "archive");
    const crashing = new FakeFeishu(demoAccount());
    crashing.crashAfter = crashAfter;
    const crashed = await backup(root, crashing, { itemConcurrency });
    assert.equal(crashed.report.status, "failed", `crash after ${crashAfter}`);
    assert.match(crashed.report.fatal ?? "", /simulated crash/);

    const rerun = await backup(root, new FakeFeishu(demoAccount()), { itemConcurrency });
    assert.equal(rerun.report.status, "completed", `rerun after crash at ${crashAfter}`);
    assert.deepEqual(contents(await snapshot(root, ["runs"])), baseline, `crash after ${crashAfter} calls, item concurrency ${itemConcurrency}`);
  };
  // Scenarios are independent archives; running a few at once overlaps their fsyncs.
  for (let next = 0; next < scenarios.length; next += 6) await Promise.all(scenarios.slice(next, next + 6).map(scenario));
});

test("names stick: a same-titled doc that sorts first is added beside the existing one", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const before = await snapshot(join(root, "docs", "drive"));

  // doxcndemoplan00 sorts before doxcndemoplanaa, so on a fresh archive it
  // would take "Demo plan" and push the existing doc to "Demo plan [planaa]".
  const account = withDocs((docs, exports) => {
    exports.set("doxcndemoplan00", docxExport("doxcndemoplan00"));
    return withRootItems(docs, (items) => [rootItem("doxcndemoplan00", "docx", "Demo plan"), ...items]);
  });
  const { report } = await backup(root, new FakeFeishu(account));
  assert.equal(report.status, "completed");

  const after = await snapshot(join(root, "docs", "drive"));
  for (const [path, file] of before) assert.deepEqual(after.get(path), file, `${path} is untouched`);
  assert.equal(await text(root, "docs/drive/Demo plan.docx"), "demo docx doxcndemoplanaa");
  assert.equal(await text(root, "docs/drive/Demo plan [plan00].docx"), "demo docx doxcndemoplan00");
  const index = await jsonLines(join(root, "docs", "index.jsonl"));
  assert.deepEqual(
    index.filter((entry) => entry.title === "Demo plan" && entry.dir === "drive").map((entry) => [entry.token, entry.base]),
    [
      ["doxcndemoplan00", "Demo plan [plan00]"],
      ["doxcndemoplanbb", "Demo plan [planbb]"],
      ["doxcndemoplanaa", "Demo plan"],
    ],
  );

  // The same account on a fresh archive gets the scripts' names.
  const fresh = join(await tempDir(), "archive");
  await backup(fresh, new FakeFeishu(account));
  const freshIndex = await jsonLines(join(fresh, "docs", "index.jsonl"));
  assert.deepEqual(
    freshIndex.filter((entry) => entry.title === "Demo plan" && entry.dir === "drive").map((entry) => [entry.token, entry.base]),
    [
      ["doxcndemoplan00", "Demo plan"],
      ["doxcndemoplanbb", "Demo plan [planbb]"],
      ["doxcndemoplanaa", "Demo plan [planaa]"],
    ],
  );
});

test("a new doc never takes over the files a deleted doc left", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));

  // The untitled doc is deleted and a new untitled doc appears in its place.
  const account = withDocs((docs, exports) => {
    exports.set("doxcndemonew1", docxExport("doxcndemonew1"));
    return withRootItems(docs, (items) => [...items.filter((item) => item.token !== "doxcndemountitled"), rootItem("doxcndemonew1", "docx", "")]);
  });
  const { report } = await backup(root, new FakeFeishu(account));
  assert.equal(report.status, "completed");
  assert.equal(await text(root, "docs/drive/untitled.docx"), "demo docx doxcndemountitled");
  assert.equal(await text(root, "docs/drive/untitled [monew1].docx"), "demo docx doxcndemonew1");
  const index = await jsonLines(join(root, "docs", "index.jsonl"));
  assert.equal(index.find((entry) => entry.token === "doxcndemonew1")?.base, "untitled [monew1]");
  assert.equal(index.find((entry) => entry.token === "doxcndemountitled")?.base, "untitled");
  assert.equal((await verifyDocs(root)).complete, true);

  const before = await snapshot(root, ["runs"]);
  const third = await backup(root, new FakeFeishu(account), { clock: fixedClock("2026-11-23T08:00:00.000Z") });
  assert.equal(third.report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);
});

test("transient failures are reported and retried next run; permanent ones are recorded once", async () => {
  const root = join(await tempDir(), "archive");
  const network = { exit: 4, error: { type: "network", subtype: "timeout", message: "dial timeout", retryable: true } };
  const account = withDocs((docs, exports) => {
    // The sheet export outlives lark-cli's polling; the doc export lands outside its staging directory.
    exports.set("shtcndemosheet", { ...(exports.get("shtcndemosheet") as FakeExport), timedOut: true });
    exports.set("doccndemoweekly2", { ...(exports.get("doccndemoweekly2") as FakeExport), name: "../demo escape" });
    return docs;
  });
  const fake = new FakeFeishu(account);
  fake.script((call) => call.path === "/open-apis/mindnote/v1/mindnotes/bmncndemomind/nodes", network, network, network);
  const first = await backup(root, fake);
  assert.equal(first.report.status, "completed_with_errors");
  assert.deepEqual(first.report.errors.map((error) => [error.unit, error.id, error.kind]).sort(), [
    ["docx", "docs/drive/Demo 周报.docx", "shape"],
    ["mindnote", "docs/drive/Demo mind.mindnote.json", "transient"],
    ["xlsx", "docs/drive/Demo sheet.xlsx", "transient"],
  ]);
  const failures = (await jsonLines(join(root, "docs", "failures.jsonl"))).map((failure) => failure.path);
  assert.equal(failures.length, 4);
  assert.ok(!failures.includes("docs/drive/Demo sheet.xlsx"));
  const verdict = await verifyDocs(root);
  assert.equal(verdict.complete, false);
  assert.deepEqual(verdict.units.exports, { expected: 19, present: 16, failed: 1, missing: 2 });
  assert.deepEqual(verdict.units.mindnotes, { expected: 3, present: 2, failed: 0, missing: 1 });

  const second = new FakeFeishu(demoAccount());
  const { report } = await backup(root, second);
  assert.equal(report.status, "completed");
  assert.deepEqual(
    second.calls.filter((call) => !isListing(call) && call.path !== "/open-apis/authen/v1/user_info").map((call) => `${call.path} ${call.params.token ?? ""}`).sort(),
    ["/open-apis/mindnote/v1/mindnotes/bmncndemomind/nodes ", "drive +export doccndemoweekly2", "drive +export shtcndemosheet"],
  );
  assert.equal(await text(root, "docs/drive/Demo sheet.xlsx"), "demo xlsx shtcndemosheet");
  assert.equal((await jsonLines(join(root, "docs", "failures.jsonl"))).length, 4);
  assert.equal((await verifyDocs(root)).complete, true);
});

test("a listing that fails for now keeps the previous index; one that fails for good keeps backed-up items in its subtree", async () => {
  const root = join(await tempDir(), "archive");
  await backup(root, new FakeFeishu(demoAccount()));
  const index = await text(root, "docs/index.jsonl");

  const network = { exit: 4, error: { type: "network", subtype: "timeout", message: "dial timeout", retryable: true } };
  const added = withDocs((docs, exports) => {
    exports.set("doxcndemoplan00", docxExport("doxcndemoplan00"));
    return withRootItems(docs, (items) => [...items, rootItem("doxcndemoplan00", "docx", "Demo late")]);
  });
  const flaky = new FakeFeishu(added);
  flaky.script((call) => call.params.folder_token === "fldcndemonested", network, network, network);
  const first = await backup(root, flaky);
  assert.equal(first.report.status, "completed_with_errors");
  assert.deepEqual(
    first.report.errors.map((error) => [error.unit, error.id, error.kind]),
    [["folder", "docs/drive/Demo folder/Demo nested", "transient"]],
  );
  assert.equal(await text(root, "docs/index.jsonl"), index);
  assert.equal(flaky.calls.some((call) => call.params.token === "doxcndemoplan00"), false);

  const recovered = await backup(root, new FakeFeishu(added));
  assert.equal(recovered.report.status, "completed");
  assert.equal(await text(root, "docs/drive/Demo late.docx"), "demo docx doxcndemoplan00");

  const locked = withDocs((docs) => ({ ...docs, folders: new Map([...docs.folders].filter(([token]) => token !== "fldcndemonested")) }));
  const lockedRun = await backup(root, new FakeFeishu(locked));
  assert.equal(lockedRun.report.status, "completed");
  const after = await jsonLines(join(root, "docs", "index.jsonl"));
  assert.ok(after.some((entry) => entry.token === "shtcndemodeep"));
  assert.ok(after.some((entry) => entry.token === "fldcndemonested"));
  assert.deepEqual(
    lockedRun.report.permanent_failures.map((failure) => [failure.unit, failure.id]),
    [["folder", "docs/drive/Demo folder/Demo nested"]],
  );
});

test("verify reports docs as not backed up until the first walk", async () => {
  const root = join(await tempDir(), "archive");
  const fake = new FakeFeishu({ ...demoAccount(), scopes: ["drive:drive:readonly"] });
  const { report } = await backup(root, fake);
  assert.deepEqual(
    report.skipped.map((step) => step.step),
    ["index", "export", "files", "bases", "mindnotes"],
  );
  assert.equal((await verifyDocs(root)).notBackedUp, true);

  await backup(root, new FakeFeishu(demoAccount()));
  await rm(join(root, "docs", "drive", "Demo plan.md"));
  const verdict = await verifyDocs(root);
  assert.equal(verdict.notBackedUp, undefined);
  assert.equal(verdict.complete, false);
  assert.deepEqual(verdict.units.exports, { expected: 19, present: 17, failed: 1, missing: 1 });
});

test("docs backup exports when the archive path goes through a symlink", async () => {
  const dir = await tempDir();
  const real = join(dir, "real");
  await mkdir(real);
  await symlink(real, join(dir, "link"), "junction");
  const root = join(dir, "link", "archive");
  const { report } = await backup(root, new FakeFeishu(demoAccount()));
  assert.equal(report.status, "completed");
  assert.deepEqual(report.errors, []);
});

test("wiki file nodes with children and siblings sharing output names never collide", async () => {
  const wikiFile = (nodeToken: string, objToken: string, title: string, parent: string, hasChild: boolean): RawItem => ({
    space_id: DEMO_SPACE,
    node_token: nodeToken,
    obj_token: objToken,
    obj_type: "file",
    parent_node_token: parent,
    node_type: "origin",
    origin_node_token: nodeToken,
    origin_space_id: DEMO_SPACE,
    has_child: hasChild,
    title,
    obj_create_time: "1700000000",
    obj_edit_time: "1700000100",
    node_create_time: "1700000000",
    creator: "ou_demo_me",
    owner: "ou_demo_me",
  });
  const account = withDocs((docs, exports) => {
    exports.set("doccndemotwin1", { type: "doc", name: "Demo twin", files: { docx: "demo docx doccndemotwin1" } });
    const withDrive = withRootItems(docs, (items) => [
      ...items,
      rootItem("doccndemotwin1", "doc", "Demo twin"),
      rootItem("boxcndemotwin2", "file", "Demo twin.docx"),
    ]);
    return {
      ...withDrive,
      nodes: new Map([
        ...withDrive.nodes,
        [DEMO_SPACE, [...(withDrive.nodes.get(DEMO_SPACE) ?? []), wikiFile("wikcndemohandout", "boxcndemohandout", "Demo handout.pdf", "", true)]],
        [`${DEMO_SPACE}/wikcndemohandout`, [wikiFile("wikcndemosupp", "boxcndemosupp", "Demo supplement.pdf", "wikcndemohandout", false)]],
      ]),
      files: new Map([
        ...withDrive.files,
        ["boxcndemotwin2", Buffer.from("uploaded demo twin docx")],
        ["boxcndemohandout", Buffer.from("%PDF-1.4 demo handout")],
        ["boxcndemosupp", Buffer.from("%PDF-1.4 demo supplement")],
      ]),
      comments: new Map([
        ...withDrive.comments,
        ["doccndemotwin1", { type: "doc", items: [] }],
        ["boxcndemotwin2", { type: "file", items: [] }],
        ["boxcndemohandout", { type: "file", items: [] }],
        ["boxcndemosupp", { type: "file", items: [] }],
      ]),
    };
  });

  const root = join(await tempDir(), "archive");
  const first = await backup(root, new FakeFeishu(account));
  assert.equal(first.report.status, "completed");
  assert.deepEqual(first.report.errors, []);
  assert.equal(await text(root, "docs/drive/Demo twin.docx"), "demo docx doccndemotwin1");
  assert.equal(await text(root, "docs/drive/Demo twin.docx [otwin2].docx"), "uploaded demo twin docx");
  assert.equal(await text(root, "docs/wiki/Demo space/Demo handout.pdf"), "%PDF-1.4 demo handout");
  assert.equal(await text(root, "docs/wiki/Demo space/Demo handout.pdf.children/Demo supplement.pdf"), "%PDF-1.4 demo supplement");
  assert.equal((await verifyDocs(root)).complete, true);

  const before = await snapshot(root, ["runs"]);
  const second = await backup(root, new FakeFeishu(account), { clock: fixedClock("2026-11-23T08:00:00.000Z") });
  assert.equal(second.report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), before);

  // If a pre-fix index.jsonl gave both siblings the same target, a rerun keeps the doc and disambiguates the file.
  const indexPath = join(root, "docs", "index.jsonl");
  const collidingIndex = (await readFile(indexPath, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const entry = JSON.parse(line) as RawItem;
      if (entry.token === "boxcndemotwin2") return JSON.stringify({ ...entry, base: "Demo twin.docx", targets: ["docs/drive/Demo twin.docx"] });
      return line;
    })
    .join("\n") + "\n";
  await writeFile(indexPath, collidingIndex);
  await rm(join(root, "docs", "drive", "Demo twin.docx [otwin2].docx"));
  const repaired = await backup(root, new FakeFeishu(account), { clock: fixedClock("2026-11-24T08:00:00.000Z") });
  assert.equal(repaired.report.status, "completed");
  assert.equal(await text(root, "docs/drive/Demo twin.docx"), "demo docx doccndemotwin1");
  assert.equal(await text(root, "docs/drive/Demo twin.docx [otwin2].docx"), "uploaded demo twin docx");
  assert.equal((await verifyDocs(root)).complete, true);
});

test("deleted docs and bases with saved output stay in the index; unsaved ones are dropped", async () => {
  const root = join(await tempDir(), "archive");
  const initial = withDocs((docs, exports) => {
    exports.set("doxcndemounsaved", { ...docxExport("doxcndemounsaved"), timedOut: true });
    return withRootItems(docs, (items) => [...items, rootItem("doxcndemounsaved", "docx", "Demo unsaved")]);
  });
  const first = await backup(root, new FakeFeishu(initial));
  assert.equal(first.report.status, "completed_with_errors");
  assert.ok((await jsonLines(join(root, "docs", "index.jsonl"))).some((entry) => entry.token === "doxcndemounsaved"));

  const gone = new Set(["doxcndemoplanaa", "bascndemobase", "doxcndemounsaved"]);
  const afterDelete = withDocs((docs, exports) => {
    for (const token of gone) exports.delete(token);
    return {
      ...withRootItems(docs, (items) => items.filter((item) => !gone.has(String(item.token)))),
      comments: new Map([...docs.comments].filter(([token]) => !gone.has(token))),
      tables: new Map([...docs.tables].filter(([token]) => token !== "bascndemobase")),
      fields: new Map([...docs.fields].filter(([key]) => !key.startsWith("bascndemobase/"))),
      records: new Map([...docs.records].filter(([key]) => !key.startsWith("bascndemobase/"))),
    };
  });

  const second = await backup(root, new FakeFeishu(afterDelete), { clock: fixedClock("2026-11-23T08:00:00.000Z") });
  assert.equal(second.report.status, "completed");
  const index = await jsonLines(join(root, "docs", "index.jsonl"));
  assert.ok(index.some((entry) => entry.token === "doxcndemoplanaa"));
  assert.ok(index.some((entry) => entry.token === "bascndemobase"));
  assert.equal(index.some((entry) => entry.token === "doxcndemounsaved"), false);
  assert.equal(await text(root, "docs/drive/Demo plan.docx"), "demo docx doxcndemoplanaa");
  assert.equal(await text(root, "docs/drive/Demo base.xlsx"), "demo xlsx bascndemobase");

  const verdict = await verifyDocs(root);
  assert.equal(verdict.complete, true);
  assert.deepEqual(verdict.units.bases, { expected: 1, present: 1, failed: 0, missing: 0 });

  const beforeThird = await snapshot(root, ["runs"]);
  const thirdFake = new FakeFeishu(afterDelete);
  const third = await backup(root, thirdFake, { clock: fixedClock("2026-11-24T08:00:00.000Z") });
  assert.equal(third.report.status, "completed");
  assert.deepEqual(await snapshot(root, ["runs"]), beforeThird);
  const touched = thirdFake.calls.filter(
    (call) =>
      (call.kind === "shortcut" && gone.has(String(call.params.token))) ||
      call.path.startsWith("/open-apis/bitable/v1/apps/bascndemobase/"),
  );
  assert.deepEqual(touched, []);
});
