import assert from "node:assert/strict";
import { test } from "node:test";
import { type Check, doctor, type DoctorInputs, failed, formatChecks } from "../src/doctor.ts";
import { LOGIN_SCOPES, SCOPES } from "../src/scopes.ts";
import { type Exit, LarkCliMissingError } from "../src/transport/larkCli.ts";
import type { LarkCliBin } from "../src/transport/larkCliBin.ts";

const NOW = new Date("2026-11-23T12:00:00Z");
const PINNED: LarkCliBin = { path: "/opt/demo/lark-cli", source: "pinned" };
const DATA_SCOPE_COUNT = SCOPES.filter((entry) => entry.section !== "Login").length;

const exit = (stdout: string, exitCode = 0, stderr = ""): Exit => ({ exitCode, signal: null, stdout, stderr });

const READY_USER = {
  status: "ready",
  available: true,
  openId: "ou_demo_me",
  tokenStatus: "valid",
  scope: LOGIN_SCOPES.join(" "),
  expiresAt: "2026-11-23T14:00:00Z",
  refreshExpiresAt: "2026-11-30T12:00:00Z",
  grantedAt: "2026-11-23T12:00:00Z",
};

interface Setup {
  readonly nodeVersion?: string;
  readonly bin?: LarkCliBin;
  readonly missing?: boolean;
  readonly version?: string;
  readonly brand?: string;
  readonly user?: Record<string, unknown>;
  readonly status?: Exit;
}

// A machine where everything is ready, changed by setup.
function machine(setup: Setup = {}): DoctorInputs {
  return {
    nodeVersion: setup.nodeVersion ?? "22.18.0",
    bin: setup.bin ?? PINNED,
    installDir: "/opt/demo/larkive",
    now: NOW,
    exec: async (args) => {
      if (setup.missing === true) throw new LarkCliMissingError("not found");
      if (args.join(" ") === "--version") return exit(`lark-cli version ${setup.version ?? "1.0.100"}\n`);
      if (args.join(" ") === "auth status --json") {
        const user = { ...READY_USER, ...setup.user };
        return setup.status ?? exit(JSON.stringify({ appId: "cli_demo", brand: setup.brand ?? "feishu", identities: { user } }));
      }
      throw new Error(`doctor ran an unexpected lark-cli command: ${args.join(" ")}`);
    },
  };
}

async function check(setup: Setup, name: string): Promise<Check | undefined> {
  return (await doctor(machine(setup))).find((one) => one.name === name);
}

const without = (...scopes: string[]): string => LOGIN_SCOPES.filter((scope) => !scopes.includes(scope)).join(" ");
const REINSTALL = "reinstall larkive with npm (`npm install` in /opt/demo/larkive) so it installs @larksuite/cli 1.0.100";
const NPM_INSTALL = { next: "cd /opt/demo/larkive && npm install" };
const LOGIN = { next: "larkive login --no-wait --json" };

test("a ready machine: every check ok, and doctor says to back up", async () => {
  const checks = await doctor(machine());
  assert.equal(failed(checks), false);
  assert.equal(
    formatChecks(checks),
    [
      "ok    Node.js        22.18.0",
      "ok    lark-cli       1.0.100 (the pinned copy at /opt/demo/lark-cli)",
      "ok    app            cli_demo (feishu)",
      "ok    login          logged in as ou_demo_me",
      "ok    refresh token  renews the login until 2026-11-30T12:00:00Z",
      `ok    scopes         all ${DATA_SCOPE_COUNT} read-only scopes granted`,
      "",
      "Ready. Run `larkive backup`.",
      "",
    ].join("\n"),
  );
});

test("a broken machine: each problem with its fix", async () => {
  const checks = await doctor(
    machine({
      nodeVersion: "22.17.1",
      bin: { path: "lark-cli", source: "path" },
      user: { refreshExpiresAt: undefined, scope: without("im:chat:read", "task:task:read") },
    }),
  );
  assert.equal(failed(checks), true);
  assert.equal(
    formatChecks(checks),
    [
      "FAIL  Node.js        22.17.1, but larkive needs 22.18 or newer",
      "      fix: install Node.js 22.18 or newer (https://nodejs.org)",
      "warn  lark-cli       1.0.100 from PATH, because the pinned copy is not installed",
      `      fix: ${REINSTALL}`,
      "ok    app            cli_demo (feishu)",
      "ok    login          logged in as ou_demo_me",
      "FAIL  refresh token  none, so the login expires at 2026-11-23T14:00:00Z and cannot renew itself",
      "      fix: enable `offline_access` in the developer console (https://open.feishu.cn/app/cli_demo/auth) and publish a new version if the app does not have it, then run `larkive login`",
      `FAIL  scopes         2 of ${DATA_SCOPE_COUNT} missing`,
      "                     Chats, required: im:chat:read",
      "                     Calendar and tasks, optional (larkive skips what needs them): task:task:read",
      "      fix: enable the scopes above in the developer console (https://open.feishu.cn/app/cli_demo/auth) and publish a new version, then run `larkive login`. If the app already has them, `larkive login` alone is enough",
      "",
      "3 checks failed. Fix them, then rerun `larkive doctor`.",
      "",
    ].join("\n"),
  );
});

test("Node.js older than 22.18 fails", async () => {
  assert.deepEqual(await check({ nodeVersion: "20.11.0" }, "Node.js"), {
    name: "Node.js",
    status: "fail",
    detail: "20.11.0, but larkive needs 22.18 or newer",
    fix: "install Node.js 22.18 or newer (https://nodejs.org)",
    remedy: { next: "larkive doctor --json", user_action: { url: "https://nodejs.org", instruction: "Install Node.js 22.18 or newer." } },
  });
  assert.equal((await check({ nodeVersion: "24.0.0" }, "Node.js"))?.status, "ok");
});

test("a missing lark-cli fails and stops the checks that need it", async () => {
  const checks = await doctor(machine({ missing: true, bin: { path: "lark-cli", source: "path" } }));
  assert.deepEqual(
    checks.map((one) => one.name),
    ["Node.js", "lark-cli"],
  );
  assert.deepEqual(checks[1], { name: "lark-cli", status: "fail", detail: "not installed, and there is no lark-cli on PATH", fix: REINSTALL, remedy: NPM_INSTALL });

  assert.deepEqual(await check({ missing: true, bin: { path: "/opt/demo/other-cli", source: "env" } }, "lark-cli"), {
    name: "lark-cli",
    status: "fail",
    detail: "not found: LARKIVE_LARK_CLI=/opt/demo/other-cli",
    fix: "point LARKIVE_LARK_CLI at lark-cli 1.0.100, or unset it to use the copy larkive installs",
    remedy: { next: null },
  });
});

test("a lark-cli other than the pinned version fails", async () => {
  assert.deepEqual(await check({ version: "1.0.99" }, "lark-cli"), {
    name: "lark-cli",
    status: "fail",
    detail: "1.0.99 (the pinned copy at /opt/demo/lark-cli), but larkive needs exactly 1.0.100",
    fix: REINSTALL,
    remedy: NPM_INSTALL,
  });
});

test("lark-cli from PATH warns, and LARKIVE_LARK_CLI at the pinned version is ok", async () => {
  assert.deepEqual(await check({ bin: { path: "lark-cli", source: "path" } }, "lark-cli"), {
    name: "lark-cli",
    status: "warn",
    detail: "1.0.100 from PATH, because the pinned copy is not installed",
    fix: REINSTALL,
    remedy: NPM_INSTALL,
  });
  assert.deepEqual(await check({ bin: { path: "/opt/demo/other-cli", source: "env" } }, "lark-cli"), {
    name: "lark-cli",
    status: "ok",
    detail: "1.0.100 (LARKIVE_LARK_CLI=/opt/demo/other-cli)",
  });
});

test("an unconfigured app fails with the lark-cli command that sets one up", async () => {
  const configError = JSON.stringify({ ok: false, error: { type: "config", subtype: "not_configured", message: "not configured" } });
  const checks = await doctor(machine({ status: exit("", 3, configError) }));
  assert.deepEqual(checks.at(-1), {
    name: "app",
    status: "fail",
    detail: "not configured",
    fix: 'run "/opt/demo/lark-cli" config init --new (with --brand lark for a Lark account) and finish setting up the app in the browser',
    remedy: LOGIN,
  });

  const unreadable = await check({ status: exit("", 5, "panic: demo\n") }, "app");
  assert.equal(unreadable?.status, "fail");
  assert.equal(unreadable?.detail, "could not read lark-cli auth status (exit 5): panic: demo");
});

test("nobody logged in fails with larkive login", async () => {
  const checks = await doctor(machine({ user: { status: "missing", available: false, scope: undefined } }));
  assert.deepEqual(checks.at(-1), { name: "login", status: "fail", detail: "nobody is logged in", fix: "run `larkive login`", remedy: LOGIN });
});

test("no refresh token fails with the offline_access scope guidance on each brand's console", async () => {
  const feishu = await check({ user: { refreshExpiresAt: undefined } }, "refresh token");
  assert.deepEqual(feishu, {
    name: "refresh token",
    status: "fail",
    detail: "none, so the login expires at 2026-11-23T14:00:00Z and cannot renew itself",
    fix: "enable `offline_access` in the developer console (https://open.feishu.cn/app/cli_demo/auth) and publish a new version if the app does not have it, then run `larkive login`",
    remedy: LOGIN,
  });
  const lark = await check({ brand: "lark", user: { refreshExpiresAt: undefined } }, "refresh token");
  assert.deepEqual(lark, {
    name: "refresh token",
    status: "fail",
    detail: "none, so the login expires at 2026-11-23T14:00:00Z and cannot renew itself",
    fix: "enable `offline_access` in the developer console (https://open.larksuite.com/app/cli_demo/auth) and publish a new version if the app does not have it, then run `larkive login`",
    remedy: LOGIN,
  });
});

test("an expired refresh token fails with larkive login", async () => {
  assert.deepEqual(await check({ user: { refreshExpiresAt: "2026-11-23T11:59:59Z" } }, "refresh token"), {
    name: "refresh token",
    status: "fail",
    detail: "expired at 2026-11-23T11:59:59Z",
    fix: "run `larkive login`",
    remedy: LOGIN,
  });
});

test("missing required scopes fail and name their section", async () => {
  const scopes = await check({ user: { scope: without("im:chat:read", "docx:document:readonly", "drive:file:download") } }, "scopes");
  assert.equal(scopes?.status, "fail");
  assert.equal(scopes?.detail, `3 of ${DATA_SCOPE_COUNT} missing\nChats, required: im:chat:read\nDocs, required: drive:file:download, docx:document:readonly`);
});

test("missing optional scopes only warn, and doctor still passes", async () => {
  const checks = await doctor(machine({ user: { scope: without("im:feed.flag:read", "vc:note:read") } }));
  assert.equal(failed(checks), false);
  const scopes = checks.find((one) => one.name === "scopes");
  assert.deepEqual(scopes, {
    name: "scopes",
    status: "warn",
    detail: [
      `2 of ${DATA_SCOPE_COUNT} missing`,
      "Chats, optional (larkive skips what needs them): im:feed.flag:read",
      "Minutes and meetings, optional (larkive skips what needs them): vc:note:read",
    ].join("\n"),
    fix: "enable the scopes above in the developer console (https://open.feishu.cn/app/cli_demo/auth) and publish a new version, then run `larkive login`. If the app already has them, `larkive login` alone is enough",
    remedy: LOGIN,
  });
  assert.match(formatChecks(checks), /Ready, with 1 warning\. Run `larkive backup`\.\n$/);
});

test("offline_access counts as granted through the refresh token", async () => {
  assert.equal((await check({ user: { scope: without("offline_access") } }, "scopes"))?.status, "ok");
});
