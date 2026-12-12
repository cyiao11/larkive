import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { shellWord } from "../src/outcome.ts";
import { LOGIN_SCOPES } from "../src/scopes.ts";
import { EXPECTED_MEDIA, GROUP } from "./demoAccount.ts";
import { larkive, stubLarkCli } from "./helpers.ts";

test("larkive backup then verify, through the lark-cli LARKIVE_LARK_CLI names", async () => {
  const { dir, env } = await stubLarkCli();
  const archive = join(dir, "archive");

  const before = await larkive(["verify", "--archive", archive], env);
  assert.equal(before.code, 2);

  // Every module, in table order, each with its summary line. --json leaves
  // stderr as it is and adds one object on stdout.
  const backup = await larkive(["backup", "--archive", archive, "--concurrency", "4", "--item-concurrency", "8", "--json"], env);
  assert.equal(backup.code, 0, backup.stderr);
  const outcome = JSON.parse(backup.stdout);
  assert.deepEqual(
    { command: outcome.command, ok: outcome.ok, status: outcome.status, next: outcome.next, skipped: outcome.skipped, errors: outcome.errors },
    { command: "backup", ok: true, status: "completed", next: `larkive verify --archive ${shellWord(archive)} --json`, skipped: [], errors: [] },
  );
  // Each reason once, with how many items it stopped and no ids.
  const failures: Array<{ module: string; count: number }> = outcome.permanent_failures;
  assert.equal(failures.reduce((sum, entry) => sum + entry.count, 0), 11);
  assert.deepEqual(Object.keys(failures[0] ?? {}), ["module", "unit", "reason", "count"]);
  assert.deepEqual(Object.keys(outcome.counts), ["chats", "people", "minutes", "recordings", "docs", "extras"]);
  const summaries = backup.stderr.split("\n").filter((line) => /^(chats|people|minutes|recordings|docs|extras) /.test(line));
  assert.deepEqual(summaries.map((line) => line.split(" ")[0]), ["chats", "people", "minutes", "recordings", "docs", "extras"]);
  assert.match(backup.stderr, /^chats 3\/3/m);
  assert.match(backup.stderr, /^completed in/m);
  assert.deepEqual(await readdir(join(archive, "chats", GROUP, "media")), EXPECTED_MEDIA);
  const manifest = JSON.parse(await readFile(join(archive, "larkive.json"), "utf8"));
  assert.equal(manifest.lark_cli_version, "1.0.100");
  assert.equal(manifest.larkive_version, JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version);

  const verify = await larkive(["verify", "--archive", archive], env);
  assert.equal(verify.code, 0, verify.stdout);
  assert.match(verify.stdout, /media 10\/11 \(1 failed\)/);
  for (const id of ["chats", "people", "minutes", "recordings", "docs", "extras"]) {
    assert.match(verify.stdout, new RegExp(`^${id}: .*  complete$`, "m"));
  }
  assert.match(verify.stdout, /archive complete/);
  const verified = JSON.parse((await larkive(["verify", "--archive", archive, "--json"], env)).stdout);
  assert.deepEqual(
    { status: verified.status, message: verified.message, next: verified.next },
    { status: "complete", message: "The archive is complete.", next: `larkive open --archive ${shellWord(archive)} --json` },
  );
  assert.deepEqual(verified.modules[0].units.media, { expected: 11, present: 10, failed: 1, missing: 0 });
  const onlyChats = await larkive(["verify", "--archive", archive, "--only", "chats"], env);
  assert.doesNotMatch(onlyChats.stdout, /^== minutes/m);

  const usage = await larkive(["backup", "--nope"], env);
  assert.equal(usage.code, 2);
  const badModule = await larkive(["backup", "--only", "chats,nope"], env);
  assert.equal(badModule.code, 2);
  assert.match(badModule.stderr, /--only takes/);
});

test("larkive doctor exits 0 when ready and 1 when a check fails", async () => {
  const ready = await larkive(["doctor"], (await stubLarkCli()).env);
  assert.equal(ready.code, 0, ready.stdout);
  assert.match(ready.stdout, /^ok {4}login +logged in as ou_demo_me$/m);
  assert.match(ready.stdout, /^Ready\. Run `larkive backup`\.$/m);

  const loggedOut = await larkive(["doctor"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out" })).env);
  assert.equal(loggedOut.code, 1);
  assert.match(loggedOut.stdout, /^FAIL {2}login +nobody is logged in\n {6}fix: run `larkive login`$/m);

  const unconfigured = await larkive(["doctor"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" })).env);
  assert.equal(unconfigured.code, 1);
  assert.match(unconfigured.stdout, /^FAIL {2}app +not configured\n {6}fix: run ".*lark-cli\.mjs" config init --new/m);

  assert.equal((await larkive(["doctor", "--nope"], (await stubLarkCli()).env)).code, 2);
});

test("larkive login asks lark-cli for exactly LOGIN_SCOPES, then reports the login", async () => {
  const { dir, env } = await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out" });
  assert.equal((await larkive(["doctor"], env)).code, 1);

  const login = await larkive(["login"], env);
  assert.equal(login.code, 0, login.stderr);
  const received = JSON.parse(await readFile(join(dir, "stub-lark-cli-login.json"), "utf8"));
  assert.deepEqual(received.argv, ["auth", "login", "--scope", LOGIN_SCOPES.join(" ")]);
  assert.match(login.stderr, new RegExp(`^larkive requests ${LOGIN_SCOPES.length} read-only scopes\\.`, "m"));
  assert.match(login.stdout, /verify\?user_code=DEMO-CODE/, "lark-cli's own output reaches the user");
  assert.match(login.stdout, /^ok {4}login +logged in as ou_demo_me$/m);
  assert.match(login.stdout, /^ok {4}scopes +all \d+ read-only scopes granted$/m);
  assert.equal((await larkive(["doctor"], env)).code, 0);

  const refused = await larkive(["login"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out", STUB_LARK_CLI_LOGIN_EXIT: "1" })).env);
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /^lark-cli auth login failed \(exit 1\)\.$/m);
  assert.match(refused.stdout, /^FAIL {2}login +nobody is logged in$/m);

  // lark-cli exits 3 when it leaves out a scope the app lacks, though the login worked.
  const partial = await larkive(["login"], (await stubLarkCli({ STUB_LARK_CLI_LOGIN_EXIT: "3" })).env);
  assert.equal(partial.code, 0, partial.stderr);
  assert.match(partial.stderr, /^lark-cli auth login finished with exit 3; the checks below show what it granted\.$/m);

  // With no app, lark-cli's login fails with a config error, so nobody is logged in.
  const unconfigured = await larkive(["login"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" })).env);
  assert.equal(unconfigured.code, 3);
  assert.match(unconfigured.stdout, /^FAIL {2}app +not configured$/m);
  const lark = await larkive(["login", "--brand", "lark"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" })).env);
  assert.match(lark.stdout, /^ {6}fix: run ".*lark-cli\.mjs" config init --new --brand lark and finish setting up the app in the browser$/m);

  const missing = await larkive(["login"], { ...env, LARKIVE_LARK_CLI: join(dir, "no-such-lark-cli") });
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /no-such-lark-cli not found/);
});

test("--help, -h and help print the usage and exit 0, anywhere on the command line", async () => {
  for (const args of [["--help"], ["-h"], ["help"], ["backup", "--help"], ["open", "-h"]]) {
    const result = await larkive(args, process.env);
    assert.equal(result.code, 0, args.join(" "));
    assert.match(result.stdout, /^usage:/, args.join(" "));
  }
  const unknown = await larkive(["bogus"], process.env);
  assert.equal(unknown.code, 2);
});
