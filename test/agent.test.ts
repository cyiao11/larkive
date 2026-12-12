import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { shellWord } from "../src/outcome.ts";
import { LOGIN_SCOPES, SCOPES } from "../src/scopes.ts";
import { CLI, larkive, stubLarkCli } from "./helpers.ts";

interface Json {
  readonly command: string;
  readonly ok: boolean;
  readonly status: string;
  readonly message: string;
  readonly next: string | null;
  readonly user_action?: { readonly url: string; readonly instruction: string };
  readonly [detail: string]: unknown;
}

// Runs larkive with --json and parses stdout, which must be exactly one object.
async function json(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: Json; stderr: string }> {
  const result = await larkive(args, env);
  let out: Json;
  try {
    out = JSON.parse(result.stdout);
  } catch {
    throw new Error(`larkive ${args.join(" ")} printed no JSON (exit ${result.code}):\n${result.stdout}\n${result.stderr}`);
  }
  assert.equal(out.ok, result.code === 0, "ok mirrors the exit code");
  return { code: result.code, out, stderr: result.stderr };
}

const resumeHandle = (out: Json): string => {
  const match = /^larkive login --resume (\S+) --json$/.exec(out.next ?? "");
  assert.ok(match?.[1] !== undefined, `next resumes the login: ${out.next}`);
  assert.equal(out.handle, match[1]);
  return match[1];
};

const OPTIONAL = SCOPES.filter((entry) => entry.need === "optional").map((entry) => entry.scope);

test("a new account: doctor, then login --no-wait and --resume through app, console and approval", async (t) => {
  const { dir, env } = await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" });
  const approve = (name: string) => writeFile(join(dir, `stub-lark-cli-${name}`), "");

  const doctor = await json(["doctor", "--json"], env);
  assert.equal(doctor.code, 1);
  assert.deepEqual(
    { status: doctor.out.status, message: doctor.out.message, next: doctor.out.next },
    { status: "not_ready", message: "app: not configured", next: "larkive login --no-wait --json" },
  );
  assert.deepEqual(
    (doctor.out.checks as Array<{ name: string }>).map((check) => check.name),
    ["Node.js", "lark-cli", "app"],
  );
  assert.equal(doctor.out.user_action, undefined);

  // No app: lark-cli config init --new runs on in the background, and the link comes back at once.
  await writeFile(join(dir, "stub-lark-cli-app-scopes"), "offline_access");
  const created = await json(["login", "--no-wait", "--json"], env);
  assert.equal(created.code, 1);
  assert.equal(created.out.status, "create_app");
  assert.equal(created.out.user_action?.url, "https://open.feishu.cn/page/cli?user_code=DEMO-APP");
  assert.match(created.out.user_action?.instruction ?? "", /create larkive's app in Feishu.*自建应用发布申请/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "stub-lark-cli-config-init.json"), "utf8")).argv, ["config", "init", "--new", "--brand", "feishu"]);
  const appHandle = resumeHandle(created.out);
  t.after(() => {
    try {
      process.kill(JSON.parse(Buffer.from(appHandle, "base64url").toString()).pid);
    } catch {
      // already exited
    }
  });

  // The person creates the app; it has published no data scope yet, so login sends them to the console first.
  await approve("app.approved");
  const consoleStep = await json(["login", "--resume", appHandle, "--json"], env);
  assert.equal(consoleStep.code, 1);
  assert.equal(consoleStep.out.status, "enable_scopes");
  assert.equal(consoleStep.out.next, "larkive login --no-wait --json");
  const missing = LOGIN_SCOPES.filter((scope) => scope !== "offline_access");
  const expectedImport = { scopes: { tenant: [], user: missing } };
  assert.deepEqual(consoleStep.out.missing_scopes, missing);
  assert.deepEqual(consoleStep.out.scopes_import, expectedImport);
  assert.equal(consoleStep.out.user_action?.url, "https://open.feishu.cn/app/cli_demo/auth");
  const feishuInstruction = consoleStep.out.user_action?.instruction ?? "";
  assert.ok(feishuInstruction.includes(JSON.stringify(expectedImport)));
  assert.match(feishuInstruction, /批量导入\/导出权限.*adding the 37 scopes.*版本管理与发布/);
  assert.doesNotMatch(feishuInstruction, /user_access_token|\/safe|\?q=/);

  // They publish every required scope but no optional one: that is enough to log in.
  await writeFile(join(dir, "stub-lark-cli-app-scopes"), LOGIN_SCOPES.filter((scope) => !OPTIONAL.includes(scope)).join(" "));
  const authorize = await json(["login", "--no-wait", "--json"], env);
  assert.equal(authorize.code, 1);
  assert.equal(authorize.out.status, "authorize");
  assert.equal(authorize.out.user_action?.url, "https://accounts.feishu.cn/oauth/v1/device/verify?user_code=DEMO-DEVICE-1");
  assert.match(authorize.out.user_action?.instruction ?? "", /授权.*within 10 minutes/);
  assert.ok(Date.parse(String(authorize.out.expires_at)) > Date.now());
  const request = JSON.parse(await readFile(join(dir, "stub-lark-cli-device-demo-device-1.json"), "utf8"));
  assert.deepEqual(request.argv, ["auth", "login", "--no-wait", "--json", "--scope", LOGIN_SCOPES.join(" ")]);

  await approve("device-demo-device-1.approved");
  const done = await json(["login", "--resume", resumeHandle(authorize.out), "--json"], env);
  assert.equal(done.code, 0, done.out.message);
  assert.equal(done.out.status, "logged_in");
  assert.equal(done.out.next, "larkive backup --json");
  assert.match(done.out.message, /^Logged in\. scopes: \d+ of \d+ missing; larkive skips what needs them\.$/);

  const ready = await json(["doctor", "--json"], env);
  assert.equal(ready.code, 0);
  assert.equal(ready.out.status, "ready");
  assert.match(ready.out.message, /^Ready to back up, with 1 warning\.$/);
  assert.equal(ready.out.next, "larkive backup --json");
});

test("a new Lark account: login --brand lark creates the app on Lark, and each step names Lark's console", async (t) => {
  const { dir, env } = await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" });
  const han = /\p{Script=Han}/u;
  await writeFile(join(dir, "stub-lark-cli-app-scopes"), "offline_access");
  const created = await json(["login", "--no-wait", "--brand", "lark", "--json"], env);
  assert.equal(created.out.status, "create_app");
  assert.deepEqual(JSON.parse(await readFile(join(dir, "stub-lark-cli-config-init.json"), "utf8")).argv, ["config", "init", "--new", "--brand", "lark"]);
  assert.equal(created.out.user_action?.url, "https://open.larksuite.com/page/cli?user_code=DEMO-APP");
  assert.match(created.out.user_action?.instruction ?? "", /create larkive's app in Lark \(scan the QR code with the Lark mobile app/);
  assert.doesNotMatch(created.out.user_action?.instruction ?? "", han);
  const appHandle = resumeHandle(created.out);
  t.after(() => {
    try {
      process.kill(JSON.parse(Buffer.from(appHandle, "base64url").toString()).pid);
    } catch {
      // already exited
    }
  });

  await writeFile(join(dir, "stub-lark-cli-app.approved"), "");
  const consoleStep = await json(["login", "--resume", appHandle, "--json"], env);
  assert.equal(consoleStep.out.status, "enable_scopes");
  assert.equal(consoleStep.out.next, "larkive login --no-wait --brand lark --json");
  const missingLark = LOGIN_SCOPES.filter((scope) => scope !== "offline_access");
  const expectedLarkImport = { scopes: { tenant: [], user: missingLark } };
  assert.equal(consoleStep.out.user_action?.url, "https://open.larksuite.com/app/cli_demo/auth");
  assert.deepEqual(consoleStep.out.scopes_import, expectedLarkImport);
  const instruction = consoleStep.out.user_action?.instruction ?? "";
  assert.ok(instruction.includes(JSON.stringify(expectedLarkImport)));
  assert.match(instruction, /Permissions & Scopes.*Batch Actions -> Batch import\/export scopes.*Version Management & Release/);
  assert.doesNotMatch(instruction, /user_access_token|\/safe|\?q=/);
  assert.doesNotMatch(instruction, han);

  await writeFile(join(dir, "stub-lark-cli-app-scopes"), LOGIN_SCOPES.join(" "));
  const authorize = await json(["login", "--no-wait", "--brand", "lark", "--json"], env);
  assert.equal(authorize.out.status, "authorize");
  assert.match(authorize.out.user_action?.instruction ?? "", /^Open the link and click Authorize within 10 minutes\./);

  const both = await json(["login", "--resume", resumeHandle(authorize.out), "--brand", "lark", "--json"], env);
  assert.equal(both.code, 2);
  assert.match(both.out.message, /drop --brand/);
  const unknown = await json(["login", "--no-wait", "--brand", "demo", "--json"], env);
  assert.equal(unknown.code, 2);
  assert.match(unknown.out.message, /^--brand takes feishu or lark; got demo$/);
});

test("login --json without --no-wait waits like a plain login, with the link on stderr", async () => {
  const { dir, env } = await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out" });
  const child = spawn(process.execPath, [CLI, "login", "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => void (stdout += chunk.toString()));
  await new Promise<void>((resolve) => {
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.includes("user_code=DEMO-DEVICE-1")) resolve();
    });
  });
  assert.equal(stdout, "", "nothing on stdout until the login is done");
  await writeFile(join(dir, "stub-lark-cli-device-demo-device-1.approved"), "");
  const code = await new Promise<number | null>((resolve) => child.on("exit", resolve));
  assert.equal(code, 0);
  const out = JSON.parse(stdout);
  assert.deepEqual({ status: out.status, next: out.next, handle: out.handle }, { status: "logged_in", next: "larkive backup --json", handle: undefined });
});

test("login --no-wait when already logged in changes nothing", async () => {
  const { dir, env } = await stubLarkCli();
  const login = await json(["login", "--no-wait", "--json"], env);
  assert.equal(login.code, 0);
  assert.equal(login.out.status, "logged_in");
  assert.equal(login.out.message, "Logged in, with every scope larkive asks for.");
  await assert.rejects(readFile(join(dir, "stub-lark-cli-login.json")), "no new authorization, so lark-cli keeps its key");
});

test("login failures: an expired link, a stopped app setup, a bad handle, a missing --json", async () => {
  const expired = await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out", STUB_LARK_CLI_WAIT_MS: "0" });
  const started = await json(["login", "--no-wait", "--json"], expired.env);
  const timedOut = await json(["login", "--resume", String(started.out.handle), "--json"], expired.env);
  assert.equal(timedOut.code, 3);
  assert.deepEqual(
    { status: timedOut.out.status, message: timedOut.out.message, next: timedOut.out.next },
    { status: "failed", message: "The login did not complete: authorization failed: Authorization timed out, please try again", next: "larkive login --no-wait --json" },
  );

  const stopped = await stubLarkCli({ STUB_LARK_CLI_AUTH: "unconfigured" });
  const app = await json(["login", "--no-wait", "--json"], stopped.env);
  const { pid } = JSON.parse(Buffer.from(String(app.out.handle), "base64url").toString());
  process.kill(pid);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const lost = await json(["login", "--resume", String(app.out.handle), "--json"], stopped.env);
  assert.equal(lost.code, 3);
  assert.equal(lost.out.status, "failed");
  assert.match(lost.out.message, /^lark-cli stopped before the app was created/);
  assert.equal(lost.out.next, "larkive login --no-wait --json");

  const bad = await json(["login", "--resume", "not-a-handle", "--json"], stopped.env);
  assert.equal(bad.code, 2);
  assert.deepEqual({ status: bad.out.status, next: bad.out.next }, { status: "error", next: null });
  assert.match(bad.out.message, /--resume takes the handle/);

  const human = await larkive(["login", "--no-wait"], stopped.env);
  assert.equal(human.code, 2);
  assert.match(human.stderr, /add --json/);
  assert.equal(human.stdout, "");
});

test("doctor --json: a missing login, an unreadable status and a usage error", async () => {
  const loggedOut = await json(["doctor", "--json"], (await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out" })).env);
  assert.equal(loggedOut.code, 1);
  assert.deepEqual(
    { message: loggedOut.out.message, next: loggedOut.out.next },
    { message: "login: nobody is logged in", next: "larkive login --no-wait --json" },
  );

  const { dir, env } = await stubLarkCli();
  const broken = join(dir, "broken-lark-cli.mjs");
  await writeFile(broken, `if (process.argv[2] === "--version") console.log("lark-cli version 1.0.100");\nelse {\n  console.error("panic: demo");\n  process.exitCode = 5;\n}\n`);
  const unreadable = await json(["doctor", "--json"], { ...env, LARKIVE_LARK_CLI: broken });
  assert.equal(unreadable.code, 1);
  assert.equal(unreadable.out.next, null, "nothing larkive can run fixes it");
  assert.match(unreadable.out.message, /^app: could not read lark-cli auth status \(exit 5\): panic: demo$/);

  const usage = await json(["doctor", "--nope", "--json"], env);
  assert.equal(usage.code, 2);
  assert.equal(usage.out.status, "error");
});

test("backup, verify and open --json: what to run next, and each failure", async () => {
  const { dir, env } = await stubLarkCli();
  const archive = join(dir, "archive");

  // Not backed up yet: verify and open say to back up.
  for (const command of ["verify", "open"]) {
    const none = await json([command, "--archive", archive, "--json"], env);
    assert.equal(none.code, 2);
    assert.equal(none.out.command, command);
    assert.deepEqual({ status: none.out.status, next: none.out.next }, { status: "error", next: `larkive backup --archive ${shellWord(archive)} --json` });
  }

  // Only the extras, without the task scopes: a backup that completes, and a verify that knows a rerun would add nothing.
  await writeFile(join(dir, "stub-lark-cli-login.json"), JSON.stringify({ scope: LOGIN_SCOPES.filter((scope) => !scope.startsWith("task:")).join(" ") }));
  const extras = await json(["backup", "--archive", archive, "--only", "extras", "--json"], env);
  assert.equal(extras.code, 0, extras.stderr);
  assert.equal(extras.out.status, "completed");
  assert.equal(extras.out.next, `larkive verify --archive ${shellWord(archive)} --only extras --json`);
  assert.equal(extras.out.archive, archive);
  assert.match(String(extras.out.report), /[\\/]runs[\\/].+\.json$/);
  assert.deepEqual(extras.out.skipped, [{ module: "extras", step: "tasks", missing_scopes: ["task:task:read", "task:tasklist:read"], required: false }]);
  assert.match(extras.stderr, /^skipped extras\/tasks: scope task:task:read, task:tasklist:read not granted/m, "the human lines stay on stderr");

  const verified = await json(["verify", "--archive", archive, "--only", "extras", "--json"], env);
  assert.equal(verified.code, 1);
  assert.equal(verified.out.status, "incomplete");
  assert.equal(verified.out.message, "Backed up everything the granted scopes allow; not granted, so not backed up: extras/tasks.");
  assert.equal(verified.out.next, `larkive open --archive ${shellWord(archive)} --json`);
  const [module] = verified.out.modules as Array<{ id: string; complete: boolean; units: Record<string, { missing: number }> }>;
  assert.equal(module?.id, "extras");
  assert.ok((module?.units.tasks?.missing ?? 0) > 0);

  // The other modules were never backed up, so verify sends the agent back to backup.
  const everything = await json(["verify", "--archive", archive, "--json"], env);
  assert.equal(everything.out.status, "incomplete");
  assert.match(everything.out.message, /^Not complete yet: chats, people, minutes, recordings, docs, extras\./);
  assert.equal(everything.out.next, `larkive backup --archive ${shellWord(archive)} --json`);

  // A run lark-cli stops for authentication exits 3 and sends the agent to doctor.
  const loggedOut = await stubLarkCli({ STUB_LARK_CLI_AUTH: "logged_out" });
  const aborted = await json(["backup", "--archive", join(loggedOut.dir, "archive"), "--json"], loggedOut.env);
  assert.equal(aborted.code, 3);
  assert.deepEqual(
    { status: aborted.out.status, message: aborted.out.message, next: aborted.out.next },
    { status: "aborted", message: "lark-cli stopped the run: need user authorization", next: "larkive doctor --json" },
  );

  // The archive is in use: exit 2, nothing to run.
  await mkdir(archive, { recursive: true });
  await writeFile(join(archive, ".lock"), `${process.pid}\n`);
  const locked = await json(["backup", "--archive", archive, "--json"], env);
  assert.equal(locked.code, 2);
  assert.deepEqual({ status: locked.out.status, next: locked.out.next }, { status: "error", next: null });
  assert.match(locked.out.message, /^archive is in use by process/);
});

test("open --json prints the workbench link while it keeps serving", async (t) => {
  const { dir, env } = await stubLarkCli();
  const archive = join(dir, "demo");
  await larkive(["demo", archive], env);
  const child = spawn(process.execPath, [CLI, "open", "--archive", archive, "--port", "0", "--no-open", "--json"], {
    env: { ...env, LARKIVE_CACHE: join(dir, "cache") },
    stdio: ["ignore", "pipe", "ignore"],
  });
  t.after(() => child.kill("SIGINT"));
  const out = await new Promise<Json>((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      try {
        resolve(JSON.parse(text));
      } catch {
        // not the whole object yet
      }
    });
    child.on("exit", () => reject(new Error(text)));
  });
  assert.deepEqual({ command: out.command, ok: out.ok, status: out.status, next: out.next }, { command: "open", ok: true, status: "running", next: null });
  assert.match(String(out.url), /^http:\/\/127\.0\.0\.1:\d+\/auth\?t=[\w-]+$/);
  assert.equal(out.user_action?.url, out.url);
  assert.equal(out.pid, child.pid);
  assert.equal((await fetch(String(out.url), { redirect: "manual" })).status, 302);
});
