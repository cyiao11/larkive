import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FORBIDDEN_PATHS: readonly RegExp[] = [
  /(^|\/)larkive-archive\//,
  /(^|\/)lark-im-resources\//,
  /\.(sqlite|sqlite-wal|sqlite-shm|db|mp4|m4a|mp3|opus|amr|wav)$/i,
];

export const LEAK_PATTERNS: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  ["Feishu chat/user/message id", /\b(?:oc|ou|on|om|omt)_(?!demo)[0-9a-z]{20,}\b/g],
  ["Feishu resource key", /\b(?:img|file)_v\d_(?!demo)[0-9a-z_-]{16,}/g],
  ["Feishu app id", /\bcli_(?!demo)[0-9a-f]{16}\b/g],
  ["Feishu access token", /\b[ut]-[0-9A-Za-z._-]{30,}/g],
  ["Feishu doc or Minutes token", /\b(?:obcn|doxcn|doccn|shtcn|bascn|sldcn|boxcn|fldcn|wikcn|bmncn)(?!_?[Dd][Ee][Mm][Oo])[0-9A-Za-z]{16,}\b/g],
  ["Local user path", /(?:\/Users\/[A-Za-z0-9._-]+|C:\\Users\\[A-Za-z0-9._-]+)/g],
];

export const BINARY_ALLOWED = /^docs\/assets\//;

export function checkRepoPath(relPath: string, isBinary: boolean): string[] {
  const normalized = relPath.replaceAll("\\", "/");
  const problems: string[] = [];
  if (FORBIDDEN_PATHS.some((pattern) => pattern.test(normalized))) problems.push(`${normalized}: archive/media file`);
  if (isBinary && !BINARY_ALLOWED.test(normalized)) problems.push(`${normalized}: binary file outside docs/assets/`);
  return problems;
}

export function scanTextLine(relPath: string, line: string, denylist: readonly string[] = []): string[] {
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized === "scripts/privacy-guard.ts") return [];
  const problems: string[] = [];
  for (const [label, pattern] of LEAK_PATTERNS) {
    for (const match of line.matchAll(pattern)) problems.push(`${normalized}: ${label} "${match[0]}"`);
  }
  const lower = line.toLowerCase();
  for (const term of denylist) {
    if (lower.includes(term)) problems.push(`${normalized}: term from .privacy-denylist`);
  }
  return problems;
}

function runPreCommit(): void {
  const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const denylist: string[] = existsSync(".privacy-denylist")
    ? readFileSync(".privacy-denylist", "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim().toLowerCase())
        .filter((line) => line !== "" && !line.startsWith("#"))
    : [];

  const problems: string[] = [];
  for (const line of git("diff", "--cached", "--numstat", "--diff-filter=ACMR", "--no-renames").split("\n")) {
    if (line === "") continue;
    const [added, , path] = line.split("\t");
    if (path === undefined) continue;
    problems.push(...checkRepoPath(path, added === "-"));
  }

  let file = "";
  for (const line of git("diff", "--cached", "-U0", "--no-color", "--no-ext-diff", "--diff-filter=ACMR").split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.replace(/^\+\+\+ b\//, "");
      continue;
    }
    if (!line.startsWith("+")) continue;
    problems.push(...scanTextLine(file, line, denylist));
  }

  if (problems.length > 0) {
    console.error("privacy-guard: commit blocked, staged changes look like personal data:\n");
    for (const problem of [...new Set(problems)]) console.error(`  - ${problem}`);
    console.error("\nUse synthetic fixtures (ids containing `demo`) and keep archives outside the repo.");
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runPreCommit();
}
