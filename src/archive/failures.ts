// chats/<chat_id>/failures.jsonl: permanent per-unit failures. A recorded unit
// is never retried automatically; delete its line to retry it.
import { isObject } from "../json.ts";
import type { ErrorDetail, FailureRecord, FailureUnit } from "../types.ts";
import { appendJsonl, ArchiveCorruptError, readJsonl, repairJsonl } from "./fs.ts";
import { failuresPath } from "./layout.ts";

const UNITS: ReadonlySet<string> = new Set<FailureUnit>(["messages", "thread", "merged", "media", "members", "pins", "announcement", "cards"]);
const isUnit = (value: unknown): value is FailureUnit => typeof value === "string" && UNITS.has(value);

function parseDetail(value: unknown): ErrorDetail {
  const detail = isObject(value) ? value : {};
  const optionalString = (field: unknown): string | undefined => (typeof field === "string" ? field : undefined);
  return {
    exitCode: typeof detail.exitCode === "number" ? detail.exitCode : null,
    type: optionalString(detail.type) ?? "unknown",
    subtype: optionalString(detail.subtype),
    code: typeof detail.code === "number" ? detail.code : undefined,
    message: optionalString(detail.message) ?? "",
    hint: optionalString(detail.hint),
  };
}

export async function readFailures(chatDir: string): Promise<FailureRecord[]> {
  const file = failuresPath(chatDir);
  return (await readJsonl(file)).map((record) => {
    if (!isObject(record) || !isUnit(record.unit) || typeof record.id !== "string") {
      throw new ArchiveCorruptError(file, "a line is not a failure record");
    }
    const owners = Array.isArray(record.owner_message_ids) ? record.owner_message_ids.map(String) : undefined;
    return {
      unit: record.unit,
      id: record.id,
      ...(owners === undefined ? {} : { owner_message_ids: owners }),
      error: parseDetail(record.error),
      at: typeof record.at === "string" ? record.at : "",
    };
  });
}

export async function appendFailures(chatDir: string, records: readonly FailureRecord[]): Promise<void> {
  if (records.length === 0) return;
  await repairJsonl(failuresPath(chatDir));
  await appendJsonl(failuresPath(chatDir), records);
}
