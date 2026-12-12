// `larkive doctor`: whether this machine is ready to back up, as checks that
// each name the exact fix, for a human (fix) and for an agent (remedy). A
// pure function of its inputs: the CLI passes the real Node version, lark-cli
// binary and clock, tests pass fakes. It reads only local state
// (`lark-cli --version` and `lark-cli auth status --json`).
import { type Brand, BRAND_TEXT } from "./brand.ts";
import { type Detailed, DOCTOR_NEXT, larkive, LOGIN_NEXT, shellWord, type UserAction } from "./outcome.ts";
import { SCOPES } from "./scopes.ts";
import { parseAuthStatus, parseVersion, type AuthStatus, type UserAuth } from "./transport/authStatus.ts";
import { type Exit, LarkCliMissingError } from "./transport/larkCli.ts";
import { LARK_CLI_VERSION, type LarkCliBin } from "./transport/larkCliBin.ts";

// What an agent does about a problem: has the human do user_action, then runs next.
export interface Remedy {
  readonly next: string | null;
  readonly user_action?: UserAction;
}

export type Check =
  | { readonly name: string; readonly status: "ok"; readonly detail: string }
  | { readonly name: string; readonly status: "warn" | "fail"; readonly detail: string; readonly fix: string; readonly remedy: Remedy };

// Runs the resolved lark-cli, by default with a 30 second timeout; rejects
// with LarkCliMissingError when it is not found.
export type Exec = (args: readonly string[], timeoutMs?: number) => Promise<Exit>;

export interface AuthInputs {
  readonly bin: LarkCliBin;
  readonly exec: Exec;
  readonly now: Date;
  // Where a new app goes, when the caller knows (`larkive login --brand`).
  readonly brand?: Brand | undefined;
}

export interface DoctorInputs extends AuthInputs {
  readonly nodeVersion: string;
  // Where larkive is installed, so the fix can name the `npm install` to run.
  readonly installDir: string;
}

const ok = (name: string, detail: string): Check => ({ name, status: "ok", detail });
const warn = (name: string, detail: string, fix: string, remedy: Remedy): Check => ({ name, status: "warn", detail, fix, remedy });
const fail = (name: string, detail: string, fix: string, remedy: Remedy): Check => ({ name, status: "fail", detail, fix, remedy });
const STOP: Remedy = { next: null };

export const failed = (checks: readonly Check[]): boolean => checks.some((check) => check.status === "fail");

function nodeCheck(version: string): Check {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 18)) return ok("Node.js", version);
  return fail("Node.js", `${version}, but larkive needs 22.18 or newer`, "install Node.js 22.18 or newer (https://nodejs.org)", {
    next: DOCTOR_NEXT,
    user_action: { url: "https://nodejs.org", instruction: "Install Node.js 22.18 or newer." },
  });
}

async function larkCliCheck({ bin, exec, installDir }: DoctorInputs): Promise<{ readonly check: Check; readonly found: boolean }> {
  const reinstall = `reinstall larkive with npm (\`npm install\` in ${installDir}) so it installs @larksuite/cli ${LARK_CLI_VERSION}`;
  const fix = bin.source === "env" ? `point LARKIVE_LARK_CLI at lark-cli ${LARK_CLI_VERSION}, or unset it to use the copy larkive installs` : reinstall;
  const npmInstall: Remedy = { next: `cd ${shellWord(installDir)} && npm install` };
  const remedy = bin.source === "env" ? STOP : npmInstall;
  const where = { pinned: `the pinned copy at ${bin.path}`, env: `LARKIVE_LARK_CLI=${bin.path}`, path: "lark-cli from PATH" }[bin.source];
  let exit: Exit;
  try {
    exit = await exec(["--version"]);
  } catch (error) {
    if (!(error instanceof LarkCliMissingError)) throw error;
    const detail = bin.source === "env" ? `not found: LARKIVE_LARK_CLI=${bin.path}` : "not installed, and there is no lark-cli on PATH";
    return { check: fail("lark-cli", detail, fix, remedy), found: false };
  }
  const version = exit.exitCode === 0 ? parseVersion(exit.stdout) : undefined;
  if (version === undefined) return { check: fail("lark-cli", `${where} did not report its version (exit ${exit.exitCode ?? exit.signal})`, fix, remedy), found: true };
  if (version !== LARK_CLI_VERSION) return { check: fail("lark-cli", `${version} (${where}), but larkive needs exactly ${LARK_CLI_VERSION}`, fix, remedy), found: true };
  if (bin.source === "path") return { check: warn("lark-cli", `${version} from PATH, because the pinned copy is not installed`, reinstall, npmInstall), found: true };
  return { check: ok("lark-cli", `${version} (${where})`), found: true };
}

// The app's page in the developer console, on the brand's own site.
export const consoleUrl = (status: AuthStatus & { readonly configured: true }): string => `${BRAND_TEXT[status.brand].site}/app/${status.appId ?? ""}`;

const LOGIN: Remedy = { next: LOGIN_NEXT };

function refreshCheck(user: UserAuth, now: Date, appPage: string): Check {
  const until = user.refreshExpiresAt === undefined ? Number.NaN : Date.parse(user.refreshExpiresAt);
  if (Number.isNaN(until)) {
    const expiry = user.expiresAt === undefined ? "lasts about 2 hours" : `expires at ${user.expiresAt}`;
    return fail(
      "refresh token",
      `none, so the login ${expiry} and cannot renew itself`,
      `enable \`offline_access\` in the developer console (${appPage}/auth) and publish a new version if the app does not have it, then run \`larkive login\``,
      LOGIN,
    );
  }
  if (until <= now.getTime()) return fail("refresh token", `expired at ${user.refreshExpiresAt}`, "run `larkive login`", LOGIN);
  return ok("refresh token", `renews the login until ${user.refreshExpiresAt}`);
}

// offline_access shows up as the refresh token, which refreshCheck covers.
const DATA_SCOPES = SCOPES.filter((entry) => entry.section !== "Login");

function scopeCheck(granted: ReadonlySet<string>, appPage: string): Check {
  const missing = DATA_SCOPES.filter((entry) => !granted.has(entry.scope));
  if (missing.length === 0) return ok("scopes", `all ${DATA_SCOPES.length} read-only scopes granted`);
  const groups = new Map<string, string[]>();
  for (const entry of missing) {
    const group = `${entry.section}, ${entry.need === "required" ? "required" : "optional (larkive skips what needs them)"}`;
    groups.set(group, [...(groups.get(group) ?? []), entry.scope]);
  }
  const detail = [`${missing.length} of ${DATA_SCOPES.length} missing`, ...[...groups].map(([group, scopes]) => `${group}: ${scopes.join(", ")}`)].join("\n");
  const fix = `enable the scopes above in the developer console (${appPage}/auth) and publish a new version, then run \`larkive login\`. If the app already has them, \`larkive login\` alone is enough`;
  // `larkive login --no-wait` checks which scopes the app has and says what to enable.
  return missing.some((entry) => entry.need === "required") ? fail("scopes", detail, fix, LOGIN) : warn("scopes", detail, fix, LOGIN);
}

export interface AuthRead {
  readonly exit: Exit;
  readonly status: AuthStatus | undefined;
}

export async function readAuth(exec: Exec): Promise<AuthRead> {
  const exit = await exec(["auth", "status", "--json"]);
  return { exit, status: parseAuthStatus(exit) };
}

// The app, login, refresh token and scope checks; `larkive login` runs these too.
export async function authChecks(inputs: AuthInputs): Promise<Check[]> {
  return checksOf(await readAuth(inputs.exec), inputs);
}

export function checksOf({ exit, status }: AuthRead, { bin, now, brand }: Omit<AuthInputs, "exec">): Check[] {
  const lark = `"${bin.path}"`;
  if (status === undefined) {
    const said = exit.stderr.trim().split("\n")[0] ?? "";
    return [fail("app", `could not read lark-cli auth status (exit ${exit.exitCode ?? exit.signal})${said === "" ? "" : `: ${said}`}`, `run ${lark} auth status --json to see what lark-cli reports`, STOP)];
  }
  if (!status.configured) {
    // `larkive login --no-wait` creates the app.
    const init = brand === undefined ? "config init --new (with --brand lark for a Lark account)" : `config init --new --brand ${brand}`;
    return [fail("app", status.message, `run ${lark} ${init} and finish setting up the app in the browser`, LOGIN)];
  }
  const app = ok("app", `${status.appId ?? "unknown app id"} (${status.brand})`);
  if (!status.user.available) {
    return [app, fail("login", status.user.status === "missing" ? "nobody is logged in" : `the user login is ${status.user.status}`, "run `larkive login`", LOGIN)];
  }
  const appPage = consoleUrl(status);
  return [app, ok("login", `logged in as ${status.user.openId ?? "unknown open_id"}`), refreshCheck(status.user, now, appPage), scopeCheck(status.user.scopes, appPage)];
}

export async function doctor(inputs: DoctorInputs): Promise<Check[]> {
  const larkCli = await larkCliCheck(inputs);
  const checks = [nodeCheck(inputs.nodeVersion), larkCli.check];
  return larkCli.found ? [...checks, ...(await authChecks(inputs))] : checks;
}

const LABEL = { ok: "ok", warn: "warn", fail: "FAIL" } as const;

export function formatChecks(checks: readonly Check[]): string {
  const width = Math.max(...checks.map((check) => check.name.length)) + 2;
  const lines = checks.flatMap((check) => {
    const [first, ...rest] = check.detail.split("\n");
    return [
      `${LABEL[check.status].padEnd(6)}${check.name.padEnd(width)}${first}`,
      ...rest.map((line) => `${" ".repeat(6 + width)}${line}`),
      ...(check.status === "ok" ? [] : [`      fix: ${check.fix}`]),
    ];
  });
  const failures = checks.filter((check) => check.status === "fail").length;
  const warnings = checks.filter((check) => check.status === "warn").length;
  const summary =
    failures > 0
      ? `${failures} ${failures === 1 ? "check" : "checks"} failed. Fix ${failures === 1 ? "it" : "them"}, then rerun \`larkive doctor\`.`
      : warnings > 0
        ? `Ready, with ${warnings} ${warnings === 1 ? "warning" : "warnings"}. Run \`larkive backup\`.`
        : "Ready. Run `larkive backup`.";
  return `${lines.join("\n")}\n\n${summary}\n`;
}

// Checks as --json prints them: the top-level next and user_action come from
// the first failed check, so each check keeps only what a person reads.
export const plainChecks = (checks: readonly Check[]) =>
  checks.map((check) => (check.status === "ok" ? check : { name: check.name, status: check.status, detail: check.detail, fix: check.fix }));

// The first failed check decides what happens next; with none, the backup.
export function nextFor(checks: readonly Check[]): Remedy & { readonly problem?: string } {
  const problem = checks.find((check): check is Exclude<Check, { status: "ok" }> => check.status === "fail");
  if (problem === undefined) return { next: larkive("backup", "--json") };
  return { problem: `${problem.name}: ${problem.detail.split("\n")[0]}`, ...problem.remedy };
}

export function doctorOutcome(checks: readonly Check[]): Detailed {
  const { problem, ...remedy } = nextFor(checks);
  const warnings = checks.filter((check) => check.status === "warn").length;
  const message = problem ?? (warnings > 0 ? `Ready to back up, with ${warnings} ${warnings === 1 ? "warning" : "warnings"}.` : "Ready to back up.");
  return { status: problem === undefined ? "ready" : "not_ready", message, ...remedy, checks: plainChecks(checks) };
}
