import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkRepoPath, scanTextLine } from "../scripts/privacy-guard.ts";
import { createLarkCliTransport } from "../src/transport/larkCli.ts";
import { LARK_CLI_VERSION } from "../src/transport/larkCliBin.ts";
import type { ReadOnlyShortcutArgs } from "../src/types.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ALLOWED_DOT_ENTRIES = new Set([".github", ".githooks", ".gitignore", ".privacy-denylist.example"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage"]);

async function walkRepoFiles(dir: string, acc: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.name.startsWith(".") && !ALLOWED_DOT_ENTRIES.has(entry.name)) continue;
    if (entry.name.endsWith(".tsbuildinfo")) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) await walkRepoFiles(abs, acc);
    else acc.push(relative(ROOT, abs).replaceAll("\\", "/"));
  }
  return acc.sort();
}

const isBinaryBuffer = (buf: Buffer): boolean => buf.subarray(0, 8192).includes(0);

test("package.json and tsconfig.json enforce dependency and TypeScript invariants", async () => {
  const pkg = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
  assert.deepEqual(pkg.dependencies, { "@larksuite/cli": LARK_CLI_VERSION });
  assert.deepEqual(pkg.allowScripts, { "@larksuite/cli": true });
  assert.equal(pkg.engines?.node, ">=22.18");

  const tsconfig = JSON.parse(await readFile(join(ROOT, "tsconfig.json"), "utf8"));
  assert.equal(tsconfig.compilerOptions?.strict, true);
  assert.equal(tsconfig.compilerOptions?.erasableSyntaxOnly, true);
  assert.equal(tsconfig.compilerOptions?.noUncheckedIndexedAccess, true);
  assert.equal(tsconfig.compilerOptions?.verbatimModuleSyntax, true);
});

test("process spawning, network calls, explicit any, and transport boundaries hold across src, test, and scripts", async () => {
  const files = await walkRepoFiles(ROOT);
  const childProcessAllowed = new Set(["src/transport/larkCli.ts", "src/login.ts", "src/workbench/open.ts"]);
  const transportImportAllowed = new Set(["test/transport.test.ts", "test/invariants.test.ts"]);

  const forbiddenExecImport = new RegExp(["import\\s+[^;]*\\b(?:exec|execSync)\\b[^;]*from\\s+[\"'](?:node:)?child_process[\"']"].join(""));
  const forbiddenShellOption = new RegExp(["\\bshell\\s*:\\s*", "true\\b"].join(""));
  const forbiddenExplicitAny = new RegExp(["(?::\\s*", "any\\b|\\bas\\s+", "any\\b|<", "any>)"].join(""));

  for (const rel of files) {
    if (!rel.endsWith(".ts")) continue;
    const isCode = rel.startsWith("src/") || rel.startsWith("test/") || rel.startsWith("scripts/");
    if (!isCode) continue;
    const text = await readFile(join(ROOT, rel), "utf8");

    assert.doesNotMatch(text, forbiddenExecImport, `${rel}: shell exec/execSync import is forbidden; spawn argv arrays`);
    assert.doesNotMatch(text, forbiddenShellOption, `${rel}: shell option must never be true`);

    if (rel.startsWith("src/")) {
      if (/from\s+["'](?:node:)?child_process["']/.test(text)) {
        assert.ok(childProcessAllowed.has(rel), `${rel}: unexpected child_process import`);
      }
      assert.doesNotMatch(text, /from\s+["'](?:node:)?(?:https|net|tls)["']/, `${rel}: direct network module import is forbidden in src/`);
      if (/from\s+["'](?:node:)?http["']/.test(text)) {
        assert.ok(rel === "src/workbench/server.ts" || rel === "src/workbench/open.ts", `${rel}: unexpected http import`);
      }
      assert.doesNotMatch(text, /\bglobalThis\.fetch\s*\(|(?<![.\w])fetch\s*\(\s*["'`]/, `${rel}: direct HTTP fetch() is forbidden in src/`);
      assert.doesNotMatch(text, /["']api["']\s*,\s*["'](?:POST|PUT|PATCH|DELETE)["']/, `${rel}: non-GET API call is forbidden`);
      if (text.includes("--page-all")) {
        assert.equal(rel, "src/modules/extras.ts", `${rel}: --page-all is only allowed for im +flag-list`);
      }
      for (const [idx, line] of text.split(/\r?\n/).entries()) {
        if (/^\s*\/\//.test(line)) continue;
        assert.doesNotMatch(line, forbiddenExplicitAny, `${rel}:${idx + 1}: explicit any is forbidden in src/`);
      }
    }

    if (rel.startsWith("test/") && text.includes("createLarkCliTransport")) {
      assert.ok(transportImportAllowed.has(rel), `${rel}: tests must use FakeFeishu or stubLarkCli, not createLarkCliTransport`);
    }
  }
});

test("createLarkCliTransport rejects non-read-only shortcuts at runtime", () => {
  const transport = createLarkCliTransport({ bin: "/nonexistent/lark-cli" });
  const bad = ["im", "+messages-send", "--text", "hi"] as unknown as ReadOnlyShortcutArgs;
  assert.throws(() => transport.shortcut(bad, ROOT), /refusing non-read-only shortcut/);
});

test("repository files contain no personal Feishu data, local user paths, or stray binaries", async () => {
  const files = await walkRepoFiles(ROOT);
  const violations: string[] = [];

  for (const rel of files) {
    const buf = await readFile(join(ROOT, rel));
    const binary = isBinaryBuffer(buf);
    violations.push(...checkRepoPath(rel, binary));
    if (binary) continue;
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      violations.push(...scanTextLine(rel, line));
    }
  }

  assert.deepEqual(violations, []);
  const syntheticChat = `oc_${"a".repeat(24)}`;
  const syntheticDoc = `doxcn${"AbCd".repeat(5)}`;
  const syntheticPath = `${"/"}Users/alice/archive`;
  assert.equal(scanTextLine("src/sample.ts", syntheticChat).length, 1);
  assert.equal(scanTextLine("src/sample.ts", syntheticDoc).length, 1);
  assert.equal(scanTextLine("src/sample.ts", syntheticPath).length, 1);
  assert.equal(scanTextLine("src/sample.ts", "oc_demo_0001 doxcndemoplanbb").length, 0);
});

test("markdown links, CLAUDE.md pointer, and documented CLI subcommands stay valid", async () => {
  const claude = (await readFile(join(ROOT, "CLAUDE.md"), "utf8")).trim();
  assert.equal(claude, "@AGENTS.md");

  const validSubcommands = new Set(["doctor", "login", "backup", "verify", "open", "demo"]);
  const files = await walkRepoFiles(ROOT);

  for (const rel of files) {
    if (!rel.endsWith(".md")) continue;
    const text = await readFile(join(ROOT, rel), "utf8");
    const baseDir = dirname(join(ROOT, rel));
    const fencedChunks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1] ?? "");
    const proseWithoutFences = text.replace(/```[^\n]*\n[\s\S]*?```/g, "");

    for (const match of proseWithoutFences.matchAll(/\[[^\]]*\]\(([^)\s]+)\)|href="([^"]+)"/g)) {
      const target = (match[1] ?? match[2] ?? "").split("#")[0] ?? "";
      if (target === "" || /^(?:https?:|mailto:)/.test(target)) continue;
      await access(resolve(baseDir, target));
    }

    const codeChunks = [...fencedChunks, ...[...proseWithoutFences.matchAll(/`([^`\n]+)`/g)].map((m) => m[1] ?? "")];
    for (const chunk of codeChunks) {
      for (const match of chunk.matchAll(/(?:^|[\s;|&])(?:larkive|node src\/cli\.ts)[ \t]+([a-z][a-z-]*)\b/gm)) {
        const subcmd = match[1] ?? "";
        assert.ok(validSubcommands.has(subcmd), `${rel}: unknown CLI subcommand "${subcmd}" in "${match[0].trim()}"`);
      }
    }
  }
});
