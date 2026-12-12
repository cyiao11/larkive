// Building blocks for the fake Feishu: lark-cli shaped results and pagination.
import { classifyFailure } from "../../src/transport/classify.ts";
import type { CallResult, QueryParams, RawItem } from "../../src/types.ts";

export const ok = (value: unknown): CallResult<unknown> => ({ ok: true, value });

// A failure exactly as the real transport reports it: an error envelope run
// through the real classifier.
export const envelopeFailure = (exit: number, error: Record<string, unknown>): CallResult<never> => ({
  ok: false,
  error: classifyFailure({ exitCode: exit, stdout: "", stderr: JSON.stringify({ ok: false, identity: "user", error }, null, 2) }),
});

export const notFound = (message: string, code = 230011): CallResult<never> =>
  envelopeFailure(1, { type: "api", subtype: "unknown", code, message });

export const permissionDenied = (message: string, code?: number): CallResult<never> =>
  envelopeFailure(3, { type: "authorization", subtype: "permission_denied", ...(code === undefined ? {} : { code }), message });

// One page of a list endpoint. page_token is the offset of the next page.
export function paginate(
  items: readonly RawItem[],
  params: QueryParams,
  options: { readonly itemsKey?: string; readonly tokenKey?: string; readonly defaultSize?: number } = {},
): Record<string, unknown> {
  const itemsKey = options.itemsKey ?? "items";
  const tokenKey = options.tokenKey ?? "page_token";
  const size = Number(params.page_size ?? options.defaultSize ?? 20);
  const offset = Number(params.page_token ?? 0);
  const end = offset + size;
  return end < items.length
    ? { has_more: true, [itemsKey]: items.slice(offset, end), [tokenKey]: String(end) }
    : { has_more: false, [itemsKey]: items.slice(offset) };
}

// `--flag value` pairs of a shortcut call; a flag without a value is "true".
export function flagsOf(args: readonly string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("--")) continue;
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) flags[arg.slice(2)] = "true";
    else {
      flags[arg.slice(2)] = next;
      i++;
    }
  }
  return flags;
}
