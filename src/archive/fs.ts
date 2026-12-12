// File primitives that keep the archive crash-safe: whole files are written to
// a temp path and renamed into place; JSONL files are append-only and tolerate
// a torn last line.
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseJson } from "../json.ts";

export class ArchiveCorruptError extends Error {
  constructor(file: string, detail: string) {
    super(`archive file ${file} is corrupt: ${detail}`);
  }
}

const isMissing = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

export async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function listDir(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).sort();
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
}

// tmpDir must be on the same filesystem as target so rename is atomic.
export async function writeFileAtomic(target: string, data: string | Uint8Array, tmpDir: string): Promise<void> {
  await mkdir(tmpDir, { recursive: true });
  await mkdir(dirname(target), { recursive: true });
  const tmp = join(tmpDir, randomUUID());
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, target);
}

// Leaves the file (and its mtime) alone when the content is already right.
export async function writeIfChanged(target: string, text: string, tmpDir: string): Promise<boolean> {
  if ((await readIfExists(target)) === text) return false;
  await writeFileAtomic(target, text, tmpDir);
  return true;
}

// The complete lines of a JSONL file. A torn last line (no trailing newline)
// is skipped; repairJsonl removes it before the next append.
export async function readJsonl(file: string): Promise<unknown[]> {
  const text = await readIfExists(file);
  if (text === undefined) return [];
  const end = text.lastIndexOf("\n");
  if (end < 0) return [];
  const records: unknown[] = [];
  text
    .slice(0, end)
    .split("\n")
    .forEach((line, index) => {
      if (line.trim() === "") return;
      try {
        records.push(parseJson(line));
      } catch {
        throw new ArchiveCorruptError(file, `line ${index + 1} is not valid JSON`);
      }
    });
  return records;
}

// Cuts a torn last line left by a crash mid-append. Complete lines are never touched.
export async function repairJsonl(file: string): Promise<void> {
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a) return;
  await truncate(file, bytes.lastIndexOf(0x0a) + 1);
}

export async function appendJsonl(file: string, records: readonly unknown[]): Promise<void> {
  if (records.length === 0) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
}
