#!/usr/bin/env node
// larkive command line. Exit codes: 0 done, 1 incomplete or errors (rerun to
// continue), 2 usage or archive problem, 3 lark-cli needs login.
// The index reads many small files at once; libuv's default pool of 4 threads
// would serialize them. Set before any file IO starts the pool.
process.env.UV_THREADPOOL_SIZE ??= "64";
import { homedir, tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ArchiveCorruptError } from "./archive/fs.ts";
import { ArchiveLockedError } from "./archive/lock.ts";
import { ManifestError } from "./archive/manifest.ts";
import { ArchiveLocationError, resolveArchiveRoot } from "./archive/root.ts";
import { isModuleId, MODULE_IDS, type ModuleId } from "./backup/module.ts";
import { createRunStats, formatCounters, startProgress } from "./backup/progress.ts";
import { type RunReport, runBackup } from "./backup/run.ts";
import { type Brand, BRANDS, parseBrand } from "./brand.ts";
import { DemoTargetError, writeDemoArchive } from "./demo.ts";
import { doctor, doctorOutcome, type Exec, failed, formatChecks } from "./doctor.ts";
import { type Lang, LANGS, parseLang, systemLang } from "./lang.ts";
import { decodeHandle, login, type LoginOutcome, resumeLogin, startLogin } from "./login.ts";
import { type Detailed, DOCTOR_NEXT, larkive, LOGIN_NEXT, shellWord } from "./outcome.ts";
import { LarkCliMissingError, createLarkCliTransport, runLarkCli } from "./transport/larkCli.ts";
import { type LarkCliBin, pathFallbackWarning, resolveLarkCliBin } from "./transport/larkCliBin.ts";
import { formatVerify, NotAnArchiveError, verifyArchive, verifyOutcome } from "./verify.ts";
import { openBrowser, openWorkbench } from "./workbench/open.ts";

const USAGE = `usage:
  larkive doctor [--json]
  larkive login [--json] [--brand feishu|lark] [--no-wait | --resume HANDLE]
  larkive backup [--archive DIR] [--only MODULES] [--chat CHAT_ID]... [--concurrency N] [--item-concurrency N] [--no-media] [--json]
  larkive verify [--archive DIR] [--only MODULES] [--json]
  larkive open [--archive DIR] [--port N] [--lang zh|en] [--no-open] [--json]
  larkive demo DIR [--lang zh|en]

doctor checks Node.js, lark-cli, the login and the granted scopes, and prints
the fix for each problem. login asks lark-cli to authorize larkive's read-only
scopes: it prints a URL to open and waits until you approve. With no app set
up yet, login --json creates one on --brand's site: feishu (open.feishu.cn,
the default) or lark (open.larksuite.com).

--json prints one JSON object on stdout: status, message, the next command
and, when a person must act, user_action { url, instruction }. login --no-wait
--json returns at once with the URL and a resume command instead of waiting;
login --resume HANDLE --json continues. docs/runbook.md describes the whole flow.

open and demo take --lang zh|en: the workbench's language until a browser
picks one with its 中文 / English link, and the demo archive's. The default
follows the system locale: zh for a Chinese one, else en.

MODULES is a comma-separated subset of ${MODULE_IDS.join(",")} (default: all, in that order).
--chat limits every chat-based step to those chats. --no-media skips chat media
and Minutes recordings.
The archive defaults to $LARKIVE_ARCHIVE, then ~/Larkive. larkive runs the
lark-cli it was installed with; LARKIVE_LARK_CLI names another binary.
`;

class UsageError extends Error {}

const printJson = (command: string, code: number, outcome: Detailed): void =>
  void process.stdout.write(`${JSON.stringify({ command, ok: code === 0, ...outcome }, null, 2)}\n`);

const say = (text: string): void => void process.stderr.write(text.endsWith("\n") ? text : `${text}\n`);

function larkCliBin(): LarkCliBin {
  const bin = resolveLarkCliBin(process.env);
  if (bin.source === "path") say(pathFallbackWarning());
  return bin;
}

const larkCliExec =
  (bin: LarkCliBin): Exec =>
  (args, timeoutMs = 30_000) =>
    runLarkCli(bin.path, args, { cwd: tmpdir(), timeoutMs });

const installDir = (): string => dirname(dirname(fileURLToPath(import.meta.url)));

const archiveRoot = (flag: string | undefined): string =>
  resolveArchiveRoot({ flag, env: process.env, home: homedir(), cwd: process.cwd() });

// parseArgs throws plain errors for unknown or malformed flags.
function intFlag(name: string, raw: string | undefined, fallback: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 32) throw new UsageError(`${name} must be an integer from 1 to 32`);
  return value;
}

function modulesFlag(raw: string | undefined): readonly ModuleId[] {
  if (raw === undefined) return MODULE_IDS;
  const wanted = raw.split(",").map((id) => id.trim()).filter(Boolean);
  const unknown = wanted.filter((id) => !isModuleId(id));
  if (wanted.length === 0 || unknown.length > 0) throw new UsageError(`--only takes ${MODULE_IDS.join(",")}; got ${raw}`);
  return MODULE_IDS.filter((id) => wanted.includes(id));
}

function brandFlag(raw: string | undefined): Brand | undefined {
  if (raw === undefined) return undefined;
  const brand = parseBrand(raw);
  if (brand === undefined) throw new UsageError(`--brand takes ${BRANDS.join(" or ")}; got ${raw}`);
  return brand;
}

// --lang for open and demo; without it, the system locale's language.
function langFlag(raw: string | undefined): Lang {
  if (raw === undefined) return systemLang(process.env);
  const lang = parseLang(raw);
  if (lang === undefined) throw new UsageError(`--lang takes ${LANGS.join(" or ")}; got ${raw}`);
  return lang;
}

function asUsage<T>(parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

async function backup(args: string[]): Promise<number> {
  const { values } = asUsage(() =>
    parseArgs({
      args,
      strict: true,
      options: {
        archive: { type: "string" },
        only: { type: "string" },
        chat: { type: "string", multiple: true },
        concurrency: { type: "string" },
        "item-concurrency": { type: "string" },
        "no-media": { type: "boolean" },
        json: { type: "boolean" },
      },
    }),
  );
  const modules = modulesFlag(values.only);
  const concurrency = intFlag("--concurrency", values.concurrency, 4);
  const itemConcurrency = intFlag("--item-concurrency", values["item-concurrency"], 8);
  const root = archiveRoot(values.archive);
  say(`larkive backup -> ${root}`);
  const transport = createLarkCliTransport({ bin: larkCliBin().path });
  const stats = createRunStats();
  const stopProgress = startProgress(stats, process.stderr);
  let outcome;
  try {
    outcome = await runBackup({
      root,
      transport,
      modules,
      concurrency,
      itemConcurrency,
      media: values["no-media"] !== true,
      stats,
      ...(values.chat === undefined ? {} : { chatIds: values.chat }),
    });
  } finally {
    stopProgress();
  }
  const { report, reportPath } = outcome;
  for (const module of stats.modules) say(formatCounters(module));
  for (const step of report.skipped) {
    say(`skipped ${step.module}/${step.step}: scope ${step.missing_scopes.join(", ")} not granted (run \`larkive doctor\`)`);
  }
  say(`${report.status} in ${Math.round(report.duration_ms / 1000)}s: ${report.permanent_failures.length} permanent failure(s) recorded; run report ${reportPath}`);
  if (report.errors.length > 0) say(`${report.errors.length} unit(s) failed this run and will be retried by the next run (see the run report).`);
  if (report.abort !== undefined) {
    say(`lark-cli: ${report.abort.message}`);
    if (report.abort.hint !== undefined) say(report.abort.hint);
  }
  if (report.status === "failed") say(report.fatal?.split("\n")[0] ?? "backup failed");
  const code = report.abort !== undefined ? 3 : report.status === "completed" ? 0 : 1;
  if (values.json === true) printJson("backup", code, backupOutcome(report, reportPath, root, values.only, larkive("backup", ...args)));
  return code;
}

function backupOutcome(report: RunReport, reportPath: string, root: string, only: string | undefined, rerun: string): Detailed {
  const neededScopes = report.skipped.some((step) => step.required);
  const seconds = Math.round(report.duration_ms / 1000);
  const [message, next] = ({
    completed: [`Backed up in ${seconds}s.`, larkive("verify", "--archive", root, ...(only === undefined ? [] : ["--only", only]), "--json")],
    completed_with_errors: neededScopes
      ? ["Backed up what the granted scopes allow; steps that need a scope not granted were skipped.", LOGIN_NEXT]
      : [`${report.errors.length} unit(s) failed this run; the next run retries them.`, rerun],
    // A login while this ran replaces lark-cli's key and stops the run; doctor tells that from a lost login.
    aborted: [`lark-cli stopped the run: ${report.abort?.message ?? "authentication failed"}`, DOCTOR_NEXT],
    failed: [report.fatal?.split("\n")[0] ?? "The backup failed.", null],
  } satisfies Record<RunReport["status"], readonly [string, string | null]>)[report.status];
  return {
    status: report.status,
    message,
    next,
    archive: root,
    report: reportPath,
    duration_s: seconds,
    counts: report.counts,
    skipped: report.skipped,
    errors: grouped(report.errors.map((error) => ({ module: error.module, unit: error.unit, reason: error.message }))),
    permanent_failures: grouped(report.permanent_failures.map((failure) => ({ module: failure.module, unit: failure.unit, reason: failure.error.message }))),
  };
}

// Failures counted by module, unit and reason, without the ids they name.
function grouped(items: ReadonlyArray<{ readonly module: string; readonly unit: string; readonly reason: string }>) {
  const counts = new Map<string, { module: string; unit: string; reason: string; count: number }>();
  for (const item of items) {
    const key = JSON.stringify([item.module, item.unit, item.reason]);
    const entry = counts.get(key) ?? { ...item, count: 0 };
    entry.count++;
    counts.set(key, entry);
  }
  return [...counts.values()];
}

async function verify(args: string[]): Promise<number> {
  const { values } = asUsage(() =>
    parseArgs({ args, strict: true, options: { archive: { type: "string" }, only: { type: "string" }, json: { type: "boolean" } } }),
  );
  const root = archiveRoot(values.archive);
  const modules = modulesFlag(values.only);
  const result = await verifyArchive(root, modules);
  const code = result.complete ? 0 : 1;
  if (values.json === true) printJson("verify", code, await verifyOutcome(result, root, modules, values.only));
  else process.stdout.write(formatVerify(result));
  return code;
}

async function doctorCommand(args: string[]): Promise<number> {
  const { values } = asUsage(() => parseArgs({ args, strict: true, options: { json: { type: "boolean" } } }));
  const bin = resolveLarkCliBin(process.env);
  const checks = await doctor({ nodeVersion: process.versions.node, bin, exec: larkCliExec(bin), now: new Date(), installDir: installDir() });
  const code = failed(checks) ? 1 : 0;
  if (values.json === true) printJson("doctor", code, doctorOutcome(checks));
  else process.stdout.write(formatChecks(checks));
  return code;
}

// One login step waits this long for the person before it says it still waits.
const LOGIN_WAIT_MS = 90_000;

async function loginCommand(args: string[]): Promise<number> {
  const { values } = asUsage(() =>
    parseArgs({
      args,
      strict: true,
      options: { json: { type: "boolean" }, brand: { type: "string" }, "no-wait": { type: "boolean" }, resume: { type: "string" } },
    }),
  );
  const noWait = values["no-wait"] === true;
  const brand = brandFlag(values.brand);
  if (noWait && values.resume !== undefined) throw new UsageError("--no-wait starts a login and --resume continues one; pass only one");
  if (brand !== undefined && values.resume !== undefined) throw new UsageError("--resume continues on the brand the login started with; drop --brand");
  if ((noWait || values.resume !== undefined) && values.json !== true) throw new UsageError("--no-wait and --resume print JSON; add --json");
  const bin = larkCliBin();
  const exec = larkCliExec(bin);
  if (values.json !== true) return login(bin, exec, brand);
  const inputs = { bin, exec, now: () => new Date(), waitMs: LOGIN_WAIT_MS, brand: brand ?? "feishu" };
  const resume = (handle: string): Promise<LoginOutcome> => {
    const step = decodeHandle(handle);
    if (step === undefined) throw new UsageError("--resume takes the handle that `larkive login --no-wait --json` returned");
    return resumeLogin(step, inputs);
  };
  let outcome = values.resume === undefined ? await startLogin(inputs) : await resume(values.resume);
  // Without --no-wait or --resume, wait like a plain login, with each link on stderr.
  let shown: string | undefined;
  while (!noWait && values.resume === undefined && outcome.handle !== undefined && outcome.user_action !== undefined) {
    if (outcome.user_action.url !== shown) say(`${outcome.user_action.instruction}\n  ${(shown = outcome.user_action.url)}`);
    outcome = await resume(outcome.handle);
  }
  const { exitCode, ...rest } = outcome;
  printJson("login", exitCode, rest);
  return exitCode;
}

async function open(args: string[]): Promise<number> {
  const { values } = asUsage(() =>
    parseArgs({
      args,
      strict: true,
      options: { archive: { type: "string" }, port: { type: "string" }, lang: { type: "string" }, "no-open": { type: "boolean" }, json: { type: "boolean" } },
    }),
  );
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new UsageError("--port must be an integer from 0 to 65535");
  const lang = langFlag(values.lang);
  const root = archiveRoot(values.archive);
  say(`larkive open -> ${root}`);
  const workbench = await openWorkbench({ root, port, say, lang });
  say(`workbench: ${workbench.url}`);
  say("press Ctrl+C to stop");
  if (values.json === true) {
    printJson("open", 0, {
      status: "running",
      message: "The workbench is running. It stops when this process stops.",
      next: null,
      user_action: { url: workbench.url, instruction: "Open the link to read and search your archive. It works while larkive open keeps running." },
      archive: root,
      url: workbench.url,
      lang,
      pid: process.pid,
    });
  }
  if (values["no-open"] !== true) openBrowser(workbench.url, say);
  await new Promise<void>((done) => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void workbench.close().then(done));
  });
  return 0;
}

async function demo(args: string[]): Promise<number> {
  const { values, positionals } = asUsage(() => parseArgs({ args, strict: true, allowPositionals: true, options: { lang: { type: "string" } } }));
  const [dir, ...rest] = positionals;
  if (dir === undefined || rest.length > 0) throw new UsageError("demo takes exactly one directory");
  const lang = langFlag(values.lang);
  const target = resolve(dir);
  await writeDemoArchive(target, lang);
  say(`wrote a demo archive to ${target}`);
  say(`try it: larkive open --archive ${JSON.stringify(target)}`);
  return 0;
}

const HELP_FLAGS = new Set(["help", "--help", "-h"]);

// What to run after an error that stops a command (exit 2).
function nextAfter(error: unknown): string | null {
  if (error instanceof LarkCliMissingError) return `cd ${shellWord(installDir())} && npm install`;
  if (error instanceof NotAnArchiveError) return larkive("backup", "--archive", error.root, "--json");
  return null;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  const json = args.includes("--json");
  if (command !== undefined && [command, ...args].some((arg) => HELP_FLAGS.has(arg))) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  try {
    if (command === "doctor") return await doctorCommand(args);
    if (command === "login") return await loginCommand(args);
    if (command === "backup") return await backup(args);
    if (command === "verify") return await verify(args);
    if (command === "open") return await open(args);
    if (command === "demo") return await demo(args);
    throw new UsageError(command === undefined ? "missing command" : `unknown command ${command}`);
  } catch (error) {
    const known = [UsageError, ArchiveLocationError, ArchiveLockedError, ManifestError, NotAnArchiveError, ArchiveCorruptError, LarkCliMissingError, DemoTargetError];
    if (!known.some((kind) => error instanceof kind)) throw error;
    const message = error instanceof Error ? error.message : String(error);
    say(error instanceof UsageError ? `larkive: ${message}\n\n${USAGE}` : `larkive: ${message}`);
    if (json && command !== undefined) printJson(command, 2, { status: "error", message, next: nextAfter(error) });
    return 2;
  }
}

process.exitCode = await main(process.argv.slice(2));
