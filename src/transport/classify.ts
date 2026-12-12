// Turns a failed lark-cli call into a CliError. lark-cli 1.0.100 writes its
// error envelope to stderr: {"ok":false,"identity":"user","error":{"type",
// "subtype","code","message","hint","retryable","retry_after_seconds",...}}.
// type is its error category; exit status is 1 api, 2 validation,
// 3 authentication/authorization/config, 4 network, 5 internal, 6 policy.
import { isObject, parseJson } from "../json.ts";
import type { CliError, ErrorDetail } from "../types.ts";

export const RATE_LIMIT_CODE = 99991400;

interface EnvelopeError {
  readonly detail: ErrorDetail;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | undefined;
}

// The envelope is the whole stream, possibly after a few plain stderr lines.
function findEnvelope(text: string): { readonly [key: string]: unknown } | undefined {
  const starts = [0, ...[...text.matchAll(/\n\{/g)].map((match) => match.index + 1)];
  for (const start of starts) {
    try {
      const value = parseJson(text.slice(start));
      if (isObject(value) && value.ok === false && isObject(value.error)) return value.error;
    } catch {
      // not JSON from here; try the next line that opens an object
    }
  }
  return undefined;
}

function readEnvelope(exitCode: number | null, text: string): EnvelopeError | undefined {
  const error = findEnvelope(text);
  if (error === undefined) return undefined;
  const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
  const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
  return {
    detail: {
      exitCode,
      type: str(error.type) ?? "unknown",
      subtype: str(error.subtype),
      code: num(error.code),
      message: str(error.message) ?? "",
      hint: str(error.hint),
    },
    retryable: error.retryable === true,
    retryAfterSeconds: num(error.retry_after_seconds),
  };
}

// The decision table. "transient" is the safe default: retried a few times,
// then left for the next run, never written to failures.jsonl. Only errors
// that name a specific missing or forbidden resource are "permanent".
function kindOf({ detail, retryable }: EnvelopeError): CliError["kind"] {
  if (detail.code === RATE_LIMIT_CODE || detail.code === 429 || (detail.subtype === "rate_limit" && retryable)) {
    return "rate_limited";
  }
  switch (detail.type) {
    case "authentication":
    case "config":
      return "auth";
    case "authorization":
      return detail.subtype === "permission_denied" ? "permanent" : "auth";
    case "policy":
      return detail.subtype === "content_safety" ? "permanent" : "auth";
    case "api":
      return retryable || detail.subtype === "server_error" ? "transient" : "permanent";
    case "network":
    case "internal":
    case "validation":
      return "transient";
    default:
      return detail.exitCode === 3 ? "auth" : "transient";
  }
}

export function classifyFailure(input: {
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly stdout: string;
  readonly stderr: string;
}): CliError {
  const envelope = readEnvelope(input.exitCode, input.stderr) ?? readEnvelope(input.exitCode, input.stdout);
  if (envelope === undefined) {
    const firstLine = input.stderr.trim().split("\n")[0];
    const detail: ErrorDetail = {
      exitCode: input.exitCode,
      type: "unparsed",
      subtype: input.signal ?? undefined,
      code: undefined,
      message: firstLine || `lark-cli exited with ${input.exitCode ?? input.signal ?? "no status"} and no error envelope`,
      hint: undefined,
    };
    return input.exitCode === 3 ? { kind: "auth", detail } : { kind: "transient", detail };
  }
  const kind = kindOf(envelope);
  if (kind === "rate_limited") {
    const seconds = envelope.retryAfterSeconds;
    return { kind, retryAfterMs: seconds !== undefined && seconds > 0 ? seconds * 1000 : undefined, detail: envelope.detail };
  }
  return { kind, detail: envelope.detail };
}
