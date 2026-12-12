// Shared test helpers. Every id is synthetic and contains `demo`.
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { RawItem } from "../src/types.ts";

// Temp dirs are removed when the test process exits, after every test's after
// hooks have closed the databases and stopped the processes that hold files
// in them: Windows cannot delete an open file.
const dirs: string[] = [];
process.on("exit", () => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
});

export async function tempDir(prefix = "larkive-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const STUB = pathToFileURL(fileURLToPath(new URL("./stubLarkCli.ts", import.meta.url))).href;
const run = promisify(execFile);

// Runs `larkive <args>` and returns its exit code and output.
export async function larkive(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

// The stub lark-cli (test/stubLarkCli.ts) in a temp dir that is also HOME, so
// even a wrong binary could not reach an account; extra sets STUB_LARK_CLI_*.
export async function stubLarkCli(extra: NodeJS.ProcessEnv = {}): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await tempDir();
  const bin = join(dir, "lark-cli.mjs");
  await writeFile(bin, `import(${JSON.stringify(STUB)}).then((m) => m.serve(process.argv.slice(2)));\n`);
  return { dir, env: { ...process.env, LARKIVE_LARK_CLI: bin, HOME: dir, ...extra } };
}

export interface DemoMessage {
  readonly id: string;
  readonly createTime: number;
  readonly msgType?: string;
  readonly content?: unknown;
  readonly chatId?: string;
  readonly threadId?: string;
  readonly upperMessageId?: string;
}

// A message item shaped like GET /im/v1/messages returns it.
export function demoMessage(message: DemoMessage): RawItem {
  return {
    body: { content: JSON.stringify(message.content ?? { text: `demo text ${message.id}` }) },
    chat_id: message.chatId ?? "oc_demo_0001",
    create_time: String(message.createTime),
    deleted: false,
    message_id: message.id,
    msg_type: message.msgType ?? "text",
    sender: { id: "ou_demo_sender", id_type: "open_id", sender_type: "user" },
    update_time: String(message.createTime),
    updated: false,
    ...(message.threadId === undefined ? {} : { thread_id: message.threadId }),
    ...(message.upperMessageId === undefined ? {} : { upper_message_id: message.upperMessageId }),
  };
}

// Every file under dir (relative path -> bytes and mtime), skipping top-level
// entries listed in skip.
export async function snapshot(dir: string, skip: readonly string[] = []): Promise<Map<string, { text: string; mtimeMs: number }>> {
  const files = new Map<string, { text: string; mtimeMs: number }>();
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const rel = relative(dir, path);
      if (skip.includes(rel.split(sep)[0] ?? "")) continue;
      if (entry.isDirectory()) await walk(path);
      else files.set(rel, { text: (await readFile(path)).toString("base64"), mtimeMs: (await stat(path)).mtimeMs });
    }
  };
  await walk(dir);
  return files;
}

export const contents = (files: Map<string, { text: string; mtimeMs: number }>): Map<string, string> =>
  new Map([...files].map(([path, file]) => [path, file.text]));
