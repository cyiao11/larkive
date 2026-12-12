// `larkive open`: build or refresh the index, serve the workbench on
// 127.0.0.1 and open the browser with a per-launch token.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { Server } from "node:http";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { listDir } from "../archive/fs.ts";
import { runsDir } from "../archive/layout.ts";
import { isObject } from "../json.ts";
import type { Lang } from "../lang.ts";
import { NotAnArchiveError } from "../verify.ts";
import { buildIndex } from "./indexer.ts";
import { loadPeople } from "./people.ts";
import { PLUGINS } from "./registry.ts";
import { createWorkbenchServer } from "./server.ts";
import { cacheDir, indexFile, openIndex } from "./store.ts";
import { setLaunchLanguage } from "./text.ts";

export const DEFAULT_PORT = 7130;

export interface OpenOptions {
  readonly root: string;
  // undefined: try DEFAULT_PORT, then any free port.
  readonly port: number | undefined;
  readonly say: (line: string) => void;
  // The UI's language for a browser that has not picked one.
  readonly lang: Lang;
  // For the online demo's build, which saves every page (scripts/online-demo.ts).
  readonly staticSite?: boolean;
}

export interface OpenWorkbench {
  readonly url: string;
  readonly server: Server;
  close(): Promise<void>;
}

async function isArchive(root: string): Promise<boolean> {
  for (const marker of ["larkive.json", "chats"]) if ((await stat(join(root, marker)).catch(() => undefined)) !== undefined) return true;
  return false;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address !== null ? address.port : port);
    });
  });
}

export async function openWorkbench(options: OpenOptions): Promise<OpenWorkbench> {
  if (!(await isArchive(options.root))) {
    throw new NotAnArchiveError(options.root, `${options.root} is not a larkive archive. Back one up with \`larkive backup\`, or try \`larkive demo <dir>\`.`);
  }
  const file = await indexFile(options.root, cacheDir(process.env, homedir(), process.platform));
  const db = openIndex(file, PLUGINS);
  let last = 0;
  const stats = await buildIndex(db, options.root, PLUGINS, {
    progress: (message) => {
      const now = Date.now();
      if (now - last < 1000) return;
      last = now;
      options.say(`indexing: ${message}`);
    },
    warn: (message) => options.say(`warning: ${message}`),
  });
  const phases = Object.entries(stats.phases).map(([phase, ms]) => `${phase} ${(ms / 1000).toFixed(1)}s`).join(", ");
  options.say(`index ready in ${(stats.durationMs / 1000).toFixed(1)}s (${phases}; ${stats.replaced} files read, ${stats.removed} removed): ${file}`);

  setLaunchLanguage(options.lang);
  const token = randomBytes(24).toString("base64url");
  const server = createWorkbenchServer({ root: options.root, db, people: await loadPeople(options.root), plugins: PLUGINS, token, backedUpAt: await lastBackup(options.root), staticSite: options.staticSite });
  let port: number;
  try {
    port = await listen(server, options.port ?? DEFAULT_PORT);
  } catch (error) {
    if (options.port !== undefined || !(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) throw error;
    port = await listen(server, 0);
  }
  void warmCache(file);
  return {
    url: `http://127.0.0.1:${port}/auth?t=${token}`,
    server,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}

// When the latest backup run finished, from runs/<started_at>.json.
async function lastBackup(root: string): Promise<number | undefined> {
  const latest = (await listDir(runsDir(root))).filter((name) => name.endsWith(".json")).at(-1);
  if (latest === undefined) return undefined;
  try {
    const run: unknown = JSON.parse(await readFile(join(runsDir(root), latest), "utf8"));
    const finished = isObject(run) && typeof run.finished_at === "string" ? Date.parse(run.finished_at) : NaN;
    return Number.isFinite(finished) ? finished : undefined;
  } catch {
    return undefined;
  }
}

// Reads the index file once so the OS caches it: the first searches after a
// launch otherwise wait on the disk (166 ms instead of 27 ms at p95 on the
// real archive).
async function warmCache(file: string): Promise<void> {
  try {
    for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) void chunk;
  } catch {
    // Only a speed-up; a failure changes nothing.
  }
}

const isWsl = (): boolean => process.platform === "linux" && (process.env.WSL_DISTRO_NAME !== undefined || /microsoft/i.test(release()));

// Opens url in the default browser; failures are reported, never fatal.
export function openBrowser(url: string, say: (line: string) => void): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", '""', url]]
        : isWsl()
          ? ["explorer.exe", [url]]
          : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => say(`could not start ${command}; open the URL above in your browser`));
    child.unref();
  } catch {
    say(`could not start ${command}; open the URL above in your browser`);
  }
}
