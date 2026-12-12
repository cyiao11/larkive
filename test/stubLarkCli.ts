// A stand-in `lark-cli` process that serves the demo account with lark-cli's
// wire contract: success envelope or download result on stdout, error
// envelope on stderr with lark-cli's exit code. It also answers --version,
// `auth status --json`, `auth scopes --json`, `auth login` (blocking,
// `--no-wait` and `--device-code`) and `config init --new`.
//
// STUB_LARK_CLI_AUTH picks the starting state: "ready" (the default),
// "logged_out" or "unconfigured". The rest lives in files under
// $STUB_LARK_CLI_STATE (default $HOME), so a test, or a person playing the
// user, can walk a new account through setup:
//   stub-lark-cli-config-init.json  { argv } of the last `config init`
//   stub-lark-cli-app.json        the app `config init --new` created, on
//                                 its --brand; it waits until
//                                 stub-lark-cli-app.approved exists
//   stub-lark-cli-app-scopes      the scopes the app has published, one line;
//                                 without it, every scope larkive asks for
//   stub-lark-cli-device-<code>.json  a `--no-wait` login; `--device-code`
//                                 waits until stub-lark-cli-device-<code>.approved exists
//   stub-lark-cli-login.json      { argv, scope } of the last login: who is
//                                 logged in, with what it granted
// A blocking `auth login` exits with STUB_LARK_CLI_LOGIN_EXIT (default 0).
// STUB_LARK_CLI_WAIT_MS bounds every wait (default 600000, lark-cli's own).
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { LOGIN_SCOPES } from "../src/scopes.ts";
import type { CallResult } from "../src/types.ts";
import { demoAccount } from "./demoAccount.ts";
import { FakeFeishu } from "./fakeFeishu.ts";

function reply(result: CallResult<unknown>, success: (value: unknown) => unknown): void {
  if (!result.ok) {
    const { exitCode, ...error } = result.error.detail;
    process.stderr.write(JSON.stringify({ ok: false, identity: "user", error }, null, 2) + "\n");
    process.exitCode = exitCode ?? 1;
    return;
  }
  process.stdout.write(JSON.stringify(success(result.value), null, 2) + "\n");
}

const envelope = (value: unknown) => ({ ok: true, identity: "user", data: value });

function fail(exitCode: number, error: Record<string, unknown>): void {
  process.stderr.write(JSON.stringify({ ok: false, identity: "user", error }, null, 2) + "\n");
  process.exitCode = exitCode;
}

const stateDir = process.env.STUB_LARK_CLI_STATE ?? process.env.HOME ?? ".";
const file = (name: string): string => join(stateDir, `stub-lark-cli-${name}`);
const auth = process.env.STUB_LARK_CLI_AUTH ?? "ready";
const waitMs = Number(process.env.STUB_LARK_CLI_WAIT_MS ?? 600_000);

const configured = (): boolean => auth !== "unconfigured" || existsSync(file("app.json"));

function grantedScope(): string | undefined {
  if (existsSync(file("login.json"))) return JSON.parse(readFileSync(file("login.json"), "utf8")).scope;
  return auth === "ready" ? LOGIN_SCOPES.join(" ") : undefined;
}

function appScopes(): string[] {
  if (!existsSync(file("app-scopes"))) return [...LOGIN_SCOPES];
  return readFileSync(file("app-scopes"), "utf8").split(/\s+/).filter(Boolean);
}

const flag = (argv: readonly string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index < 0 ? undefined : argv[index + 1];
};

// What a login grants: what it asked for, as far as the app has published it.
function grant(argv: readonly string[], requested: readonly string[]): string[] {
  const published = new Set(appScopes());
  const granted = requested.filter((scope) => published.has(scope));
  writeFileSync(file("login.json"), JSON.stringify({ argv, scope: granted.join(" ") }));
  return granted;
}

async function until(path: string): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) return false;
    await sleep(100);
  }
  return true;
}

const notConfigured = (): void => fail(3, { type: "config", subtype: "not_configured", message: "not configured" });

// --brand picks the site the link opens and the app lives on; feishu by default.
async function configInit(argv: readonly string[]): Promise<void> {
  writeFileSync(file("config-init.json"), JSON.stringify({ argv }));
  const brand = flag(argv, "--brand") ?? "feishu";
  const site = brand === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  process.stderr.write(`\nOpen the link below to configure app:\n\n  ${site}/page/cli?user_code=DEMO-APP\n\nWaiting for app configuration...\n`);
  if (!(await until(file("app.approved")))) {
    fail(3, { type: "config", subtype: "expired", message: "app registration expired, please run config init again" });
    return;
  }
  writeFileSync(file("app.json"), JSON.stringify({ appId: "cli_demo", brand }));
  process.stderr.write("\nApp configured! App ID: cli_demo\n");
  process.stdout.write(JSON.stringify({ appId: "cli_demo", appSecret: "****", brand }, null, 2) + "\n");
}

const appBrand = (): string => (existsSync(file("app.json")) ? JSON.parse(readFileSync(file("app.json"), "utf8")).brand : "feishu");

async function authLogin(argv: readonly string[]): Promise<void> {
  if (!configured()) return notConfigured();
  const deviceCode = flag(argv, "--device-code");
  if (deviceCode !== undefined) {
    const pending = file(`device-${deviceCode}.json`);
    if (!existsSync(pending)) return fail(3, { type: "authentication", subtype: "unknown", message: "authorization failed: invalid device code" });
    if (!(await until(file(`device-${deviceCode}.approved`)))) {
      return fail(3, { type: "authentication", subtype: "unknown", message: "authorization failed: Authorization timed out, please try again" });
    }
    const request = JSON.parse(readFileSync(pending, "utf8"));
    rmSync(pending);
    const granted = grant(request.argv, request.scope);
    const missing = request.scope.filter((scope: string) => !granted.includes(scope));
    process.stdout.write(JSON.stringify({ event: "authorization_complete", user_open_id: "ou_demo_me", scope: granted.join(" "), missing }) + "\n");
    process.exitCode = missing.length === 0 ? 0 : 3;
    return;
  }
  const requested = (flag(argv, "--scope") ?? "").split(/\s+/).filter(Boolean);
  if (argv.includes("--no-wait")) {
    const code = `demo-device-${readdirSync(stateDir).filter((name) => name.startsWith("stub-lark-cli-device-")).length + 1}`;
    writeFileSync(file(`device-${code}.json`), JSON.stringify({ argv, scope: requested }));
    const url = `https://accounts.feishu.cn/oauth/v1/device/verify?user_code=${code.toUpperCase()}`;
    process.stdout.write(JSON.stringify({ verification_url: url, device_code: code, expires_in: 600, hint: "demo" }) + "\n");
    return;
  }
  process.stdout.write("Open this URL to authorize: https://accounts.feishu.cn/oauth/v1/device/verify?user_code=DEMO-CODE\n");
  process.exitCode = Number(process.env.STUB_LARK_CLI_LOGIN_EXIT ?? 0);
  if (process.exitCode === 0) grant(argv, requested);
}

function authStatus(): void {
  if (!configured()) return notConfigured();
  const scope = grantedScope();
  const user =
    scope === undefined
      ? { status: "missing", available: false, message: "User identity: missing (no user logged in)" }
      : { status: "ready", available: true, openId: "ou_demo_me", tokenStatus: "valid", scope, refreshExpiresAt: "2099-01-01T00:00:00Z" };
  process.stdout.write(JSON.stringify({ appId: "cli_demo", brand: appBrand(), identities: { user } }, null, 2) + "\n");
}

export async function serve(argv: readonly string[]): Promise<void> {
  if (argv[0] === "--version") {
    process.stdout.write("lark-cli version 1.0.100\n");
    return;
  }
  if (argv[0] === "config" && argv[1] === "init") return configInit(argv);
  if (argv[0] === "auth" && argv[1] === "login") return authLogin(argv);
  if (argv[0] === "auth" && argv[1] === "status") return authStatus();
  if (argv[0] === "auth" && argv[1] === "scopes") {
    if (!configured()) return notConfigured();
    const scopes = appScopes();
    process.stdout.write(JSON.stringify({ appId: "cli_demo", brand: appBrand(), count: scopes.length, tokenType: "user", userScopes: scopes }, null, 2) + "\n");
    return;
  }
  if (!configured()) return notConfigured();
  if (grantedScope() === undefined) return fail(3, { type: "authentication", subtype: "token_missing", message: "need user authorization", hint: "run `lark-cli auth login`" });
  const fake = new FakeFeishu(demoAccount());
  if (argv[0] !== "api") {
    const args = argv.filter((arg, i) => !(arg === "--as" || argv[i - 1] === "--as" || arg === "--format" || argv[i - 1] === "--format"));
    reply(await fake.shortcut(args, process.cwd()), envelope);
    return;
  }
  const [, , path = "", ...flags] = argv;
  const params: Record<string, string> = JSON.parse(flag(flags, "--params") ?? "{}");
  const output = flag(flags, "--output");
  if (output === undefined) {
    reply(await fake.getJson(path, params), envelope);
    return;
  }
  reply(await fake.download(path, params, { dir: process.cwd(), name: output }), (value) => {
    const download = value as { sizeBytes: number; contentType?: string };
    return { saved_path: `${process.cwd()}/${output}`, size_bytes: download.sizeBytes, content_type: download.contentType ?? "" };
  });
}
