// JSON.parse that keeps every number exactly as written. lark-cli decodes API
// responses with UseNumber, so an id-like integer above 2^53 reaches us intact;
// a plain JSON.parse would round it before the archive stores it. Numbers whose
// text would not survive a round trip come back as JSON.rawJSON values, which
// JSON.stringify writes out verbatim.

declare global {
  interface JSON {
    rawJSON(text: string): unknown;
  }
}

type Reviver = (key: string, value: unknown, context?: { readonly source?: string }) => unknown;

const keepNumberText: Reviver = (_key, value, context) =>
  typeof value === "number" && context?.source !== undefined && JSON.stringify(value) !== context.source
    ? JSON.rawJSON(context.source)
    : value;

export function parseJson(text: string): unknown {
  return JSON.parse(text, keepNumberText);
}

export const isObject = (value: unknown): value is { readonly [key: string]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
