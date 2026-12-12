// `larkive login`: asks lark-cli to authorize every scope larkive uses, then
// reports the result with doctor's app, login, refresh token and scope checks.
//
// `--no-wait` and `--resume` reach the same end in steps that each return
// within `waitMs`, for agents that can only show the user a link and end
// their turn. A step that needs the human returns their link and a handle;
// resuming with the handle waits for them, then takes the next step:
//   no app configured                 create_app: `lark-cli config init --new --brand B`, left running
//   the app lacks a required scope    enable_scopes: the developer console
//   not logged in, or a check fails   authorize: `lark-cli auth login --no-wait`
//   every check passes                logged_in
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isAlive } from "./archive/lock.ts";
import { type Brand, BRAND_TEXT, parseBrand } from "./brand.ts";
import { type AuthRead, authChecks, checksOf, consoleUrl, type Exec, failed, formatChecks, nextFor, plainChecks, readAuth } from "./doctor.ts";
import { isObject } from "./json.ts";
import { larkive, loginNext, type Outcome } from "./outcome.ts";
import { LOGIN_SCOPES, SCOPES } from "./scopes.ts";
import { type AuthStatus, loginCompleted, parseAppScopes, parseDeviceAuthorization } from "./transport/authStatus.ts";
import { classifyFailure } from "./transport/classify.ts";
import { LarkCliMissingError, QUIET_ENV } from "./transport/larkCli.ts";
import { type LarkCliBin, larkCliCommand } from "./transport/larkCliBin.ts";

// lark-cli prints the verification URL and waits for the browser, so it gets the terminal.
function runInteractive(bin: string, args: readonly string[]): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(...larkCliCommand(bin, args), { stdio: "inherit", env: { ...process.env, ...QUIET_ENV } });
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new LarkCliMissingError(`${bin} not found. Run \`larkive doctor\` to see how to fix it.`) : error),
    );
    child.once("close", resolve);
  });
}

// 0 logged in with nothing failing, 1 a check failed, 3 nobody is logged in
// because lark-cli's login failed. lark-cli also exits non-zero when it left
// out scopes the app has not enabled; the login still worked then, and the
// scope check says what is missing. brand is what --brand said, for the fix
// when no app is configured yet.
export async function login(bin: LarkCliBin, exec: Exec, brand: Brand | undefined): Promise<number> {
  process.stderr.write(`larkive requests ${LOGIN_SCOPES.length} read-only scopes. lark-cli prints a URL: open it, approve, and this continues.\n`);
  const code = await runInteractive(bin.path, ["auth", "login", "--scope", LOGIN_SCOPES.join(" ")]);
  const checks = await authChecks({ bin, exec, now: new Date(), brand });
  const loggedIn = checks.some((check) => check.name === "login" && check.status === "ok");
  if (code !== 0) {
    const exit = code === null ? "stopped by a signal" : `exit ${code}`;
    process.stderr.write(loggedIn ? `lark-cli auth login finished with ${exit}; the checks below show what it granted.\n` : `lark-cli auth login failed (${exit}).\n`);
  }
  process.stdout.write(formatChecks(checks));
  if (!loggedIn && code !== 0) return 3;
  return failed(checks) ? 1 : 0;
}

export interface LoginInputs {
  readonly bin: LarkCliBin;
  readonly exec: Exec;
  readonly now: () => Date;
  // How long one step waits for the human before it says it is still waiting.
  readonly waitMs: number;
  // The site a new app is created on. An existing app keeps its own.
  readonly brand: Brand;
}

// What a resume handle carries: everything the step needs, so nothing is kept on disk.
export type Pending =
  | { readonly step: "create_app"; readonly brand: Brand; readonly pid: number; readonly url: string; readonly log: string }
  | { readonly step: "authorize"; readonly brand: Brand; readonly device_code: string; readonly url: string; readonly expires_at: string };

export type LoginOutcome = Outcome & {
  readonly status: "logged_in" | "not_ready" | "create_app" | "enable_scopes" | "authorize" | "failed";
  // 0 logged in, 1 not yet (follow next), 3 the login failed (start again).
  readonly exitCode: 0 | 1 | 3;
  // Set while the step waits for the person: `larkive login --resume <handle>` continues.
  readonly handle?: string;
  readonly expires_at?: string;
  readonly missing_scopes?: readonly string[];
  readonly scopes_import?: { readonly scopes: { readonly tenant: readonly never[]; readonly user: readonly string[] } };
  readonly checks?: ReturnType<typeof plainChecks>;
};

export const encodeHandle = (pending: Pending): string => Buffer.from(JSON.stringify(pending)).toString("base64url");

export function decodeHandle(handle: string): Pending | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(handle, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isObject(value) || typeof value.url !== "string") return undefined;
  const { url } = value;
  // A handle from before --brand is Feishu's.
  const brand = value.brand === undefined ? "feishu" : parseBrand(value.brand);
  if (brand === undefined) return undefined;
  if (value.step === "create_app" && typeof value.pid === "number" && Number.isInteger(value.pid) && typeof value.log === "string") {
    return { step: "create_app", brand, pid: value.pid, url, log: value.log };
  }
  if (value.step === "authorize" && typeof value.device_code === "string" && typeof value.expires_at === "string") {
    return { step: "authorize", brand, device_code: value.device_code, url, expires_at: value.expires_at };
  }
  return undefined;
}

function pending(step: Pending, inputs: LoginInputs, still: boolean): LoginOutcome {
  const handle = encodeHandle(step);
  const next = larkive("login", "--resume", handle, "--json");
  const text = BRAND_TEXT[step.brand];
  if (step.step === "create_app") {
    const message = still ? "Still waiting for the user to create the app." : `The user must create larkive's ${text.name} app in the browser.`;
    return { status: "create_app", exitCode: 1, message, next, user_action: { url: step.url, instruction: text.createApp }, handle };
  }
  const minutes = Math.max(1, Math.round((Date.parse(step.expires_at) - inputs.now().getTime()) / 60_000));
  return {
    status: "authorize",
    exitCode: 1,
    message: still ? "Still waiting for the user to approve the login." : "The user must approve larkive's read-only access in the browser.",
    next,
    user_action: { url: step.url, instruction: text.authorize(minutes) },
    handle,
    expires_at: step.expires_at,
  };
}

const failure = (brand: Brand, message: string): LoginOutcome => ({ status: "failed", exitCode: 3, message, next: loginNext(brand) });

function finished(checks: ReturnType<typeof checksOf>): LoginOutcome {
  const { problem, ...remedy } = nextFor(checks);
  const plain = plainChecks(checks);
  if (problem === undefined) {
    const warned = checks.find((check) => check.status === "warn");
    const message = warned === undefined ? "Logged in, with every scope larkive asks for." : `Logged in. ${warned.name}: ${warned.detail.split("\n")[0]}; larkive skips what needs them.`;
    return { status: "logged_in", exitCode: 0, message, ...remedy, checks: plain };
  }
  return { status: "not_ready", exitCode: 1, message: problem, ...remedy, checks: plain };
}

// lark-cli blocks until the user creates the app, so it runs detached and
// outlives larkive; its log holds the link and, if it fails, the reason.
async function createApp(inputs: LoginInputs): Promise<LoginOutcome> {
  const log = join(await mkdtemp(join(tmpdir(), "larkive-app-")), "config-init.log");
  const fd = openSync(log, "w");
  const child = spawn(...larkCliCommand(inputs.bin.path, ["config", "init", "--new", "--brand", inputs.brand]), {
    detached: true,
    stdio: ["ignore", fd, fd],
    env: { ...process.env, ...QUIET_ENV },
    windowsHide: true,
  });
  closeSync(fd);
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", (error: NodeJS.ErrnoException) =>
      reject(error.code === "ENOENT" ? new LarkCliMissingError(`${inputs.bin.path} not found. Run \`larkive doctor\` to see how to fix it.`) : error),
    );
  });
  let exited = false;
  child.once("exit", () => void (exited = true));
  child.unref();
  const deadline = Date.now() + 30_000;
  for (;;) {
    const text = await readFile(log, "utf8");
    // lark-cli prints the link on its own line, indented by two spaces.
    const url = /^ {2}(https?:\/\/\S+)\s*$/m.exec(text)?.[1];
    if (url !== undefined && child.pid !== undefined) return pending({ step: "create_app", brand: inputs.brand, pid: child.pid, url, log }, inputs, false);
    if (exited || Date.now() > deadline) return failure(inputs.brand, `lark-cli config init --new gave no link: ${classifyFailure({ exitCode: 1, stdout: "", stderr: text }).detail.message}`);
    await sleep(100);
  }
}

const REQUIRED: ReadonlySet<string> = new Set(SCOPES.filter((entry) => entry.need === "required").map((entry) => entry.scope));

function enableScopes(status: AuthStatus & { readonly configured: true }, missing: readonly string[]): LoginOutcome {
  const appPage = consoleUrl(status);
  const text = BRAND_TEXT[status.brand];
  const scopesImport = { scopes: { tenant: [] as const, user: missing } };
  return {
    status: "enable_scopes",
    exitCode: 1,
    message: `The larkive app has not published ${missing.length} of the ${LOGIN_SCOPES.length} scopes larkive asks for, so a login now would leave them out.`,
    next: loginNext(status.brand),
    user_action: {
      url: `${appPage}/auth`,
      instruction: text.enableScopes(missing.length, appPage, JSON.stringify(scopesImport)),
    },
    missing_scopes: missing,
    scopes_import: scopesImport,
  };
}

// brand: the configured app's.
async function authorize(inputs: LoginInputs, brand: Brand): Promise<LoginOutcome> {
  const exit = await inputs.exec(["auth", "login", "--no-wait", "--json", "--scope", LOGIN_SCOPES.join(" ")]);
  const started = exit.exitCode === 0 ? parseDeviceAuthorization(exit.stdout) : undefined;
  if (started === undefined) return failure(brand, `lark-cli could not start the login: ${classifyFailure(exit).detail.message}`);
  const expiresAt = new Date(inputs.now().getTime() + started.expiresInSeconds * 1000).toISOString();
  return pending({ step: "authorize", brand, device_code: started.deviceCode, url: started.url, expires_at: expiresAt }, inputs, false);
}

// The app exists: finish if every check passes, send the human to the console
// if the app lacks a required scope (a login would silently leave it out),
// otherwise start the login.
async function withApp(inputs: LoginInputs, read: AuthRead): Promise<LoginOutcome> {
  const checks = checksOf(read, { bin: inputs.bin, now: inputs.now() });
  if (read.status === undefined || !read.status.configured || !failed(checks)) return finished(checks);
  const scopesExit = await inputs.exec(["auth", "scopes", "--json"]);
  const published = scopesExit.exitCode === 0 ? parseAppScopes(scopesExit.stdout) : undefined;
  const missing = published === undefined ? [] : LOGIN_SCOPES.filter((scope) => !published.has(scope));
  if (missing.some((scope) => REQUIRED.has(scope))) return enableScopes(read.status, missing);
  return authorize(inputs, read.status.brand);
}

export async function startLogin(inputs: LoginInputs): Promise<LoginOutcome> {
  const read = await readAuth(inputs.exec);
  return read.status?.configured === false ? createApp(inputs) : withApp(inputs, read);
}

async function resumeCreateApp(step: Pending & { readonly step: "create_app" }, inputs: LoginInputs): Promise<LoginOutcome> {
  const deadline = inputs.now().getTime() + inputs.waitMs;
  for (;;) {
    // Read before the status: lark-cli saves the app, then exits.
    const running = isAlive(step.pid);
    const read = await readAuth(inputs.exec);
    if (read.status?.configured !== false) return withApp(inputs, read);
    if (!running) {
      const said = await readFile(step.log, "utf8").catch(() => "");
      return failure(step.brand, `lark-cli stopped before the app was created: ${classifyFailure({ exitCode: 1, stdout: "", stderr: said }).detail.message}`);
    }
    if (inputs.now().getTime() >= deadline) return pending(step, inputs, true);
    await sleep(500);
  }
}

async function resumeAuthorize(step: Pending & { readonly step: "authorize" }, inputs: LoginInputs): Promise<LoginOutcome> {
  const left = Date.parse(step.expires_at) - inputs.now().getTime();
  if (left <= 0) return failure(step.brand, "The login link expired before it was approved.");
  const exit = await inputs.exec(["auth", "login", "--device-code", step.device_code, "--json"], Math.min(left, inputs.waitMs));
  // Stopped by the timeout: the human has not approved yet.
  if (exit.exitCode === null) return pending(step, inputs, true);
  if (exit.exitCode !== 0 && !loginCompleted(exit.stdout)) return failure(step.brand, `The login did not complete: ${classifyFailure(exit).detail.message}`);
  return finished(checksOf(await readAuth(inputs.exec), { bin: inputs.bin, now: inputs.now() }));
}

export const resumeLogin = (step: Pending, inputs: LoginInputs): Promise<LoginOutcome> =>
  step.step === "create_app" ? resumeCreateApp(step, inputs) : resumeAuthorize(step, inputs);
