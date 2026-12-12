// Safe HTML assembly. The html`` tag escapes every interpolated value unless it
// is already Html, so markup can only come from template literals in this
// codebase, never from archive data.

export class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
  toString(): string {
    return this.text;
  }
}

const ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ENTITIES[char] ?? char);

// Trusted markup, e.g. the output of another html`` call stored as a string.
export const raw = (text: string): Html => new Html(text);

// null, undefined and false render nothing; arrays render each item.
export type Fragment = Html | string | number | boolean | null | undefined | readonly Fragment[];

const render = (value: Fragment): string => {
  if (value === null || value === undefined || value === false || value === true) return "";
  if (value instanceof Html) return value.text;
  if (Array.isArray(value)) return value.map(render).join("");
  return escapeHtml(String(value));
};

export function html(strings: TemplateStringsArray, ...values: readonly Fragment[]): Html {
  let out = strings[0] ?? "";
  values.forEach((value, i) => {
    out += render(value) + (strings[i + 1] ?? "");
  });
  return new Html(out);
}

export const join = (items: readonly Fragment[]): Html => new Html(render(items));
