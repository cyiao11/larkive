// A module's failures.jsonl outside chats/: one JSON object per permanent
// failure, never retried automatically; delete a line to retry its unit. Each
// file has its own key fields (minutes: token and stage, docs: path, others:
// unit and id), so readers take what they need from each object.
import type { RawItem } from "../types.ts";
import { isObject } from "../json.ts";
import { appendJsonl, ArchiveCorruptError, readJsonl, repairJsonl } from "./fs.ts";

export async function readFailureLines(file: string): Promise<RawItem[]> {
  return (await readJsonl(file)).map((line) => {
    if (!isObject(line)) throw new ArchiveCorruptError(file, "a line is not a JSON object");
    return line;
  });
}

// Keys of the recorded failures, as key(line) returns them (undefined skips a line).
export async function failedKeys(file: string, key: (line: RawItem) => string | undefined): Promise<ReadonlySet<string>> {
  return new Set((await readFailureLines(file)).flatMap((line) => key(line) ?? []));
}

export async function appendFailureLines(file: string, lines: readonly object[]): Promise<void> {
  if (lines.length === 0) return;
  await repairJsonl(file);
  await appendJsonl(file, lines);
}

// The usual key: `${unit}:${id}` from a { unit, id, error, at } line.
export const unitKey = (line: RawItem): string | undefined =>
  typeof line.unit === "string" && typeof line.id === "string" ? `${line.unit}:${line.id}` : undefined;
