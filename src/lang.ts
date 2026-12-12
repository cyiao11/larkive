// The two languages larkive's workbench and demo archive come in, and the
// one the system locale picks when the command line does not say.

export type Lang = "zh" | "en";

export const LANGS: readonly Lang[] = ["zh", "en"];

export const parseLang = (value: unknown): Lang | undefined => LANGS.find((lang) => lang === value);

// zh for a Chinese system locale, en for any other. POSIX reads LC_ALL, then
// LC_MESSAGES, then LANG; with none set (Windows), the ICU default locale.
export function systemLang(env: Readonly<Record<string, string | undefined>>, icuLocale = Intl.DateTimeFormat().resolvedOptions().locale): Lang {
  const locale = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find((value) => value !== undefined && value !== "") ?? icuLocale;
  return /^zh/i.test(locale) ? "zh" : "en";
}
