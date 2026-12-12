// The real Transport: spawns lark-cli with an argument array, never a shell.
// Contract (lark-cli 1.0.100):
//   api:      `api GET <path> --as user --params <json>`; exit 0, stdout
//             {"ok":true,"identity":"user","data":<API data>}
//   download: the same plus `--output <name>`; exit 0, stdout
//             {"saved_path","size_bytes","content_type"} (not an envelope;
//             Content-Disposition is not exposed)
//   shortcut: `<domain> +<name> ... --as user --format json`; exit 0, stdout
//             is a success envelope whose data names any saved file
//   failure:  non-zero exit, error envelope on stderr (see classify.ts)
// lark-cli writes files only under its allowed roots, so calls that save files
// run with cwd set to the destination directory and a relative name.
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isObject, parseJson } from "../json.ts";
import { READ_ONLY_SHORTCUTS, type CallResult, type CliError, type Download, type OpenApiGetPath, type QueryParams, type ReadOnlyShortcutArgs, type Transport } from "../types.ts";
import { parseAuthStatus, parseVersion } from "./authStatus.ts";
import { classifyFailure } from "./classify.ts";
import { larkCliCommand } from "./larkCliBin.ts";

export class LarkCliMissingError extends Error {}

export interface Exit {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface LarkCliOptions {
  readonly bin: string;
  readonly timeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  // Shortcuts include recording downloads and export polling, so they get longer.
  readonly shortcutTimeoutMs?: number;
}

// Update and skills notices would otherwise land in the JSON output.
const ALLOWED_SHORTCUTS: ReadonlySet<string> = new Set(READ_ONLY_SHORTCUTS);

function assertReadOnlyShortcut(args: ReadOnlyShortcutArgs): void {
  const command = `${args[0]} ${args[1]}`;
  if (!ALLOWED_SHORTCUTS.has(command)) {
    throw new Error(`refusing non-read-only shortcut: ${command}`);
  }
}

export const QUIET_ENV = { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: "1", LARKSUITE_CLI_NO_SKILLS_NOTIFIER: "1" } as const;

const unparsed = (message: string, exit: Exit): CliError => ({
  kind: "transient",
  detail: { exitCode: exit.exitCode, type: "unparsed", subtype: undefined, code: undefined, message, hint: undefined },
});

export function parseSuccessEnvelope(stdout: string): unknown {
  const envelope = parseJson(stdout);
  if (!isObject(envelope) || envelope.ok !== true) throw new Error("not a success envelope");
  return envelope.data ?? {};
}

export function parseDownloadOutput(stdout: string): Download {
  const meta = parseJson(stdout);
  if (!isObject(meta) || typeof meta.size_bytes !== "number") throw new Error("not a download result");
  return {
    contentType: typeof meta.content_type === "string" && meta.content_type !== "" ? meta.content_type : undefined,
    sizeBytes: meta.size_bytes,
  };
}

// Spawns bin with args; rejects only when bin cannot be found.
export function runLarkCli(bin: string, args: readonly string[], options: { readonly cwd?: string; readonly timeoutMs: number }): Promise<Exit> {
  const [file, argv] = larkCliCommand(bin, args);
  return new Promise((resolve, reject) => {
    execFile(
      file,
      argv,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 512 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
        env: { ...process.env, ...QUIET_ENV },
      },
      (error, stdout, stderr) => {
        if (error !== null && error.code === "ENOENT") {
          reject(new LarkCliMissingError(`${bin} not found. Reinstall larkive (npm install) or put lark-cli on PATH.`));
          return;
        }
        const exitCode = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ exitCode, signal: error?.signal ?? null, stdout, stderr });
      },
    );
  });
}

export function createLarkCliTransport(options: LarkCliOptions): Transport {
  const { bin } = options;

  const call = async <T>(args: readonly string[], cwd: string | undefined, timeoutMs: number, parse: (exit: Exit) => Promise<CallResult<T>>) => {
    const exit = await runLarkCli(bin, args, { cwd, timeoutMs });
    if (exit.exitCode !== 0) return { ok: false as const, error: classifyFailure(exit) };
    return parse(exit);
  };

  const envelopeData = async (exit: Exit): Promise<CallResult<unknown>> => {
    try {
      return { ok: true, value: parseSuccessEnvelope(exit.stdout) };
    } catch {
      return { ok: false, error: unparsed("lark-cli exited 0 without a success envelope", exit) };
    }
  };

  const baseArgs = (path: OpenApiGetPath, params: QueryParams): string[] => ["api", "GET", path, "--as", "user", "--params", JSON.stringify(params)];

  return {
    getJson: (path, params) => call(baseArgs(path, params), undefined, options.timeoutMs ?? 120_000, envelopeData),
    download: (path, params, dest) =>
      call([...baseArgs(path, params), "--output", dest.name], dest.dir, options.downloadTimeoutMs ?? 600_000, async (exit) => {
        let download: Download;
        try {
          download = parseDownloadOutput(exit.stdout);
        } catch {
          return { ok: false, error: unparsed("lark-cli exited 0 without a download result", exit) };
        }
        const saved = await stat(join(dest.dir, dest.name)).catch(() => undefined);
        if (saved === undefined || saved.size !== download.sizeBytes) {
          return { ok: false, error: unparsed(`downloaded file is missing or not ${download.sizeBytes} bytes`, exit) };
        }
        return { ok: true, value: download };
      }),
    shortcut: (args, cwd) => {
      assertReadOnlyShortcut(args);
      return call([...args, "--as", "user", "--format", "json"], cwd, options.shortcutTimeoutMs ?? 4 * 3_600_000, envelopeData);
    },
    grantedScopes: async () => {
      const status = parseAuthStatus(await runLarkCli(bin, ["auth", "status", "--json"], { cwd: tmpdir(), timeoutMs: 30_000 }));
      return status?.configured === true && status.user.available ? status.user.scopes : undefined;
    },
    version: async () => parseVersion((await runLarkCli(bin, ["--version"], { cwd: tmpdir(), timeoutMs: 30_000 })).stdout),
  };
}
