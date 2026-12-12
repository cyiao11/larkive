// The login steps that wait for a person, with a fake lark-cli and clock:
// each step returns within waitMs, and resuming again picks up where it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exec } from "../src/doctor.ts";
import { decodeHandle, encodeHandle, type LoginInputs, type Pending, resumeLogin } from "../src/login.ts";
import type { Exit } from "../src/transport/larkCli.ts";

const NOW = new Date("2026-11-23T12:00:00Z");
const exit = (exitCode: number | null, stdout = "", stderr = ""): Exit => ({ exitCode, signal: exitCode === null ? "SIGTERM" : null, stdout, stderr });
const UNCONFIGURED = exit(3, "", JSON.stringify({ ok: false, error: { type: "config", message: "not configured" } }));

function inputs(exec: Exec): LoginInputs & { readonly calls: string[][] } {
  const calls: string[][] = [];
  return {
    bin: { path: "/opt/demo/lark-cli", source: "pinned" },
    exec: async (args, timeoutMs) => {
      calls.push([...args, `timeout=${timeoutMs ?? "default"}`]);
      return exec(args, timeoutMs);
    },
    now: () => NOW,
    waitMs: 5,
    brand: "feishu",
    calls,
  };
}

const AUTHORIZE: Pending = {
  step: "authorize",
  brand: "feishu",
  device_code: "demo-device",
  url: "https://accounts.feishu.cn/oauth/v1/device/verify?user_code=DEMO",
  expires_at: "2026-11-23T12:05:00Z",
};

test("a handle round-trips, and anything else is not one", () => {
  assert.deepEqual(decodeHandle(encodeHandle(AUTHORIZE)), AUTHORIZE);
  const app: Pending = { step: "create_app", brand: "lark", pid: 42, url: "https://open.feishu.cn/page/cli?user_code=DEMO", log: "/tmp/demo.log" };
  assert.deepEqual(decodeHandle(encodeHandle(app)), app);
  for (const bad of ["", "demo", Buffer.from('{"step":"authorize"}').toString("base64url")]) assert.equal(decodeHandle(bad), undefined);
  assert.equal(decodeHandle(encodeHandle({ ...AUTHORIZE, brand: "demo" as "lark" })), undefined, "a brand larkive does not know");
  const { brand: _, ...before } = AUTHORIZE;
  assert.deepEqual(decodeHandle(Buffer.from(JSON.stringify(before)).toString("base64url")), AUTHORIZE, "a handle from before --brand is Feishu's");
});

test("an approval not given within waitMs: still waiting, with the same link and handle", async () => {
  const fake = inputs(async () => exit(null));
  const outcome = await resumeLogin(AUTHORIZE, fake);
  assert.equal(outcome.status, "authorize");
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.message, "Still waiting for the user to approve the login.");
  assert.equal(outcome.user_action?.url, AUTHORIZE.url);
  assert.match(outcome.user_action?.instruction ?? "", /within 5 minutes/);
  assert.equal(outcome.handle, encodeHandle(AUTHORIZE));
  assert.deepEqual(fake.calls, [["auth", "login", "--device-code", "demo-device", "--json", "timeout=5"]]);
});

test("an expired link fails without asking lark-cli", async () => {
  const fake = inputs(async () => assert.fail("lark-cli was called"));
  const outcome = await resumeLogin({ ...AUTHORIZE, expires_at: "2026-11-23T11:59:59Z" }, fake);
  assert.deepEqual(
    { status: outcome.status, exitCode: outcome.exitCode, message: outcome.message, next: outcome.next },
    { status: "failed", exitCode: 3, message: "The login link expired before it was approved.", next: "larkive login --no-wait --json" },
  );
});

test("an app not created within waitMs: still waiting while lark-cli runs", async () => {
  const step: Pending = { step: "create_app", brand: "feishu", pid: process.pid, url: "https://open.feishu.cn/page/cli?user_code=DEMO", log: "/nonexistent/demo.log" };
  let now = NOW.getTime();
  const fake = { ...inputs(async () => UNCONFIGURED), now: () => new Date((now += 10)) };
  const outcome = await resumeLogin(step, fake);
  assert.equal(outcome.status, "create_app");
  assert.equal(outcome.message, "Still waiting for the user to create the app.");
  assert.equal(outcome.user_action?.url, step.url);
  assert.equal(outcome.handle, encodeHandle(step));
});
