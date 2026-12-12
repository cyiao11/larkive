// Which lark-cli binary larkive runs. larkive depends on @larksuite/cli at
// exactly LARK_CLI_VERSION, so one `npm install` brings a tested transport.
// LARKIVE_LARK_CLI overrides it (tests point it at a stub); a missing pinned
// copy falls back to `lark-cli` on PATH.
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

export const LARK_CLI_VERSION = "1.0.100";

export interface LarkCliBin {
  readonly path: string;
  readonly source: "env" | "pinned" | "path";
}

function pinnedBinary(): string | undefined {
  try {
    const manifest = createRequire(import.meta.url).resolve("@larksuite/cli/package.json");
    const bin = join(dirname(manifest), "bin", process.platform === "win32" ? "lark-cli.exe" : "lark-cli");
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

export function resolveLarkCliBin(env: Readonly<Record<string, string | undefined>>): LarkCliBin {
  const override = env.LARKIVE_LARK_CLI;
  if (override !== undefined && override !== "") return { path: override, source: "env" };
  const pinned = pinnedBinary();
  return pinned === undefined ? { path: "lark-cli", source: "path" } : { path: pinned, source: "pinned" };
}

// The program and leading arguments that start bin with args. A JavaScript
// lark-cli (the npm package's own entry point is scripts/run.js) runs under
// this Node, because Windows cannot start a script from its #! line.
export const larkCliCommand = (bin: string, args: readonly string[]): readonly [string, string[]] =>
  /\.[cm]?js$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, [...args]];

export const pathFallbackWarning = (): string =>
  `warning: the pinned lark-cli ${LARK_CLI_VERSION} is not installed (run \`npm install\` where larkive is installed); using lark-cli from PATH`;
