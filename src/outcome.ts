import type { Brand } from "./brand.ts";

export interface UserAction {
  readonly url: string;
  // What to tell the human along with the URL.
  readonly instruction: string;
}

export interface Outcome {
  readonly status: string;
  // One sentence for the human.
  readonly message: string;
  // The command to run once any user_action is done; null when there is none.
  readonly next: string | null;
  readonly user_action?: UserAction;
}

// An Outcome plus the command's own fields.
export type Detailed = Outcome & { readonly [detail: string]: unknown };

// A word as a POSIX shell reads it back.
export const shellWord = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

export const larkive = (...args: readonly string[]): string => ["larkive", ...args].map(shellWord).join(" ");

export const LOGIN_NEXT = larkive("login", "--no-wait", "--json");
// A login that starts again: on Lark, the app it may create must be a Lark one too.
export const loginNext = (brand: Brand): string => (brand === "feishu" ? LOGIN_NEXT : larkive("login", "--no-wait", "--brand", brand, "--json"));
export const DOCTOR_NEXT = larkive("doctor", "--json");
