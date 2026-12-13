import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { classifyFailure } from "../src/transport/classify.ts";
import { parseAuthStatus, parseVersion } from "../src/transport/authStatus.ts";
import { createLarkCliTransport } from "../src/transport/larkCli.ts";
import { LARK_CLI_VERSION, resolveLarkCliBin } from "../src/transport/larkCliBin.ts";
import { tempDir } from "./helpers.ts";

const envelope = (error: Record<string, unknown>): string => JSON.stringify({ ok: false, identity: "user", error }, null, 2) + "\n";
const kindOf = (exitCode: number | null, stderr: string) => classifyFailure({ exitCode, stdout: "", stderr }).kind;

test("error kinds from lark-cli envelopes and exit codes", () => {
  const cases: Array<[string, number | null, string, string]> = [
    ["Lark rate limit", 1, envelope({ type: "api", subtype: "rate_limit", code: 99991400, message: "limit", retryable: true }), "rate_limited"],
    ["gateway 429", 1, envelope({ type: "api", subtype: "rate_limit", code: 429, message: "HTTP 429", retryable: true }), "rate_limited"],
    ["network timeout", 4, envelope({ type: "network", subtype: "timeout", message: "timeout", retryable: true }), "transient"],
    ["upstream 5xx", 4, envelope({ type: "network", subtype: "server_error", code: 502, message: "HTTP 502" }), "transient"],
    ["internal", 5, envelope({ type: "internal", subtype: "invalid_response", message: "bad body" }), "transient"],
    ["larkive built a bad call", 2, envelope({ type: "validation", subtype: "invalid_argument", message: "bad flag" }), "transient"],
    ["token expired", 3, envelope({ type: "authentication", subtype: "token_expired", code: 99991677, message: "expired" }), "auth"],
    ["scope missing", 3, envelope({ type: "authorization", subtype: "missing_scope", code: 99991679, message: "scope" }), "auth"],
    ["not configured", 3, envelope({ type: "config", subtype: "not_configured", message: "not configured" }), "auth"],
    ["policy challenge", 6, envelope({ type: "policy", subtype: "challenge_required", code: 21000, message: "challenge" }), "auth"],
    ["sub-item id", 1, envelope({ type: "api", subtype: "unknown", code: 234003, message: "File not in msg" }), "permanent"],
    ["HTTP 404", 1, envelope({ type: "api", subtype: "not_found", code: 404, message: "HTTP 404" }), "permanent"],
    ["resource permission", 3, envelope({ type: "authorization", subtype: "permission_denied", message: "denied" }), "permanent"],
    ["no envelope", 1, "panic: something\n", "transient"],
    ["killed", null, "", "transient"],
    ["auth exit without envelope", 3, "token gone\n", "auth"],
  ];
  for (const [name, exitCode, stderr, kind] of cases) assert.equal(kindOf(exitCode, stderr), kind, name);
});

test("classification keeps the fields callers act on", () => {
  const error = classifyFailure({
    exitCode: 1,
    stdout: "",
    stderr: "warning: something first\n" + envelope({ type: "api", subtype: "rate_limit", code: 99991400, message: "slow down", hint: "wait", retryable: true, retry_after_seconds: 7 }),
  });
  assert.deepEqual(error, {
    kind: "rate_limited",
    retryAfterMs: 7000,
    detail: { exitCode: 1, type: "api", subtype: "rate_limit", code: 99991400, message: "slow down", hint: "wait" },
  });
});

// A stand-in lark-cli: records its argv, cwd and notifier env, then answers by path.
const STUB = `const fs = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({ args, cwd: process.cwd(), quiet: process.env.LARKSUITE_CLI_NO_UPDATE_NOTIFIER }) + "\\n");
if (args[0] === "--version") { process.stdout.write("lark-cli version 1.0.100\\n"); process.exit(0); }
if (args[0] === "auth") {
  process.stdout.write(JSON.stringify({ appId: "cli_demo", identities: { user: { status: "ready", available: true, scope: "im:chat:read offline_access" } } }));
  process.exit(0);
}
if (args[0] === "minutes") {
  fs.writeFileSync("saved.m4a", "demo");
  process.stdout.write(JSON.stringify({ ok: true, identity: "user", data: { saved_path: join(process.cwd(), "saved.m4a"), size_bytes: 4 } }));
  process.exit(0);
}
const path = args[2];
const out = args.indexOf("--output");
if (path.endsWith("/missing")) {
  process.stderr.write(JSON.stringify({ ok: false, identity: "user", error: { type: "api", subtype: "unknown", code: 234003, message: "File not in msg" } }, null, 2));
  process.exit(1);
}
if (out >= 0) {
  fs.writeFileSync(args[out + 1], "%PDF-1.4");
  process.stdout.write(JSON.stringify({ saved_path: join(process.cwd(), args[out + 1]), size_bytes: 8, content_type: "application/pdf" }, null, 2));
} else {
  process.stdout.write('{\\n  "ok": true,\\n  "identity": "user",\\n  "data": {"items": [], "has_more": false, "big": 12345678901234567890}\\n}\\n');
}
`;

test("the lark-cli transport spawns argv, parses envelopes and downloads into dest", async (t) => {
  const dir = await tempDir();
  const bin = join(dir, "lark-cli.cjs");
  await writeFile(bin, STUB);
  const log = join(dir, "calls.jsonl");
  process.env.STUB_LOG = log;
  t.after(() => delete process.env.STUB_LOG);
  const transport = createLarkCliTransport({ bin });

  const listed = await transport.getJson("/open-apis/im/v1/chats", { page_size: "100", types: "p2p,group" });
  assert.equal(listed.ok, true);
  assert.equal(JSON.stringify(listed.ok && listed.value), '{"items":[],"has_more":false,"big":12345678901234567890}');

  const downloads = join(dir, "downloads");
  await mkdir(downloads);
  const saved = await transport.download("/open-apis/im/v1/messages/om_demo_1/resources/file_v3_demo_x", { type: "file" }, { dir: downloads, name: "x" });
  assert.deepEqual(saved, { ok: true, value: { contentType: "application/pdf", sizeBytes: 8 } });
  assert.equal(await readFile(join(downloads, "x"), "utf8"), "%PDF-1.4");

  const missing = await transport.download("/open-apis/im/v1/messages/om_demo_1/resources/missing", { type: "file" }, { dir: downloads, name: "y" });
  assert.equal(!missing.ok && missing.error.kind, "permanent");

  const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls[0].args, ["api", "GET", "/open-apis/im/v1/chats", "--as", "user", "--params", '{"page_size":"100","types":"p2p,group"}']);
  assert.deepEqual(calls[1].args.slice(-2), ["--output", "x"]);
  assert.equal(await realpath(calls[1].cwd), await realpath(downloads));
});

test("shortcuts run as the user with JSON output in cwd, quietly", async (t) => {
  const dir = await tempDir();
  const bin = join(dir, "lark-cli.cjs");
  await writeFile(bin, STUB);
  const log = join(dir, "calls.jsonl");
  process.env.STUB_LOG = log;
  t.after(() => delete process.env.STUB_LOG);
  const transport = createLarkCliTransport({ bin });

  const work = join(dir, "work");
  await mkdir(work);
  const saved = await transport.shortcut(["minutes", "+download", "--minute-tokens", "obcn_demo_1", "--output-dir", "."], work);
  const mget = await transport.getJson("/open-apis/im/v1/messages/mget", { message_ids: ["om_demo_a", "om_demo_b"] });
  assert.equal(mget.ok, true);
  assert.deepEqual(await transport.grantedScopes(), new Set(["im:chat:read", "offline_access"]));
  assert.equal(await transport.version(), "1.0.100");

  const calls = (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls[0].args, ["minutes", "+download", "--minute-tokens", "obcn_demo_1", "--output-dir", ".", "--as", "user", "--format", "json"]);
  assert.equal(await realpath(calls[0].cwd), await realpath(work));
  assert.deepEqual(saved, { ok: true, value: { saved_path: join(calls[0].cwd, "saved.m4a"), size_bytes: 4 } });
  assert.equal(calls[1].args.at(-1), '{"message_ids":["om_demo_a","om_demo_b"]}');
  assert.ok(calls.every((call) => call.quiet === "1"), "notifiers are off for every call");
});

test("auth status: configured and logged in, logged out, not configured", () => {
  const status = (stdout: string, stderr = "") => parseAuthStatus({ stdout, stderr });
  const ready = status(JSON.stringify({ appId: "cli_demo", brand: "feishu", identities: { user: { status: "ready", available: true, scope: "a:b c:d", refreshExpiresAt: "2099-01-01T00:00:00Z" } } }));
  assert.ok(ready?.configured === true && ready.user.available && ready.user.scopes.has("c:d") && ready.user.refreshExpiresAt !== undefined);
  const missing = status(JSON.stringify({ appId: "cli_demo", identities: { user: { status: "missing", available: false } } }));
  assert.ok(missing?.configured === true && !missing.user.available && missing.user.scopes.size === 0);
  const unconfigured = status("", envelope({ type: "config", subtype: "not_configured", message: "not configured" }));
  assert.deepEqual(unconfigured, { configured: false, message: "not configured" });
  assert.equal(status("panic\n"), undefined);
  assert.equal(parseVersion("lark-cli version 1.0.100\n"), "1.0.100");
});

test("larkive runs the lark-cli it pins unless LARKIVE_LARK_CLI names another", async () => {
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.dependencies["@larksuite/cli"], LARK_CLI_VERSION, "the dependency is pinned to exactly the tested version");
  assert.deepEqual(Object.keys(pkg.dependencies), ["@larksuite/cli"], "lark-cli is the only runtime dependency");
  assert.equal(pkg.allowScripts["@larksuite/cli"], true, "npm 12 runs the postinstall that downloads the binary only for a package allowScripts names");
  assert.deepEqual(resolveLarkCliBin({ LARKIVE_LARK_CLI: "/opt/demo/lark-cli" }), { path: "/opt/demo/lark-cli", source: "env" });
  const pinned = resolveLarkCliBin({});
  assert.equal(pinned.source, "pinned");
  assert.match(pinned.path, /@larksuite[\\/]cli[\\/]bin[\\/]lark-cli(\.exe)?$/);
});
