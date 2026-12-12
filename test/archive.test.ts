import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { entryPageHtml } from "../src/archive/entryPage.ts";
import { writeIfChanged } from "../src/archive/fs.ts";
import { entryPagePath, lockPath } from "../src/archive/layout.ts";
import { acquireLock, ArchiveLockedError } from "../src/archive/lock.ts";
import { ensureManifest, ManifestError } from "../src/archive/manifest.ts";
import { ArchiveLocationError, assertOutsideGitWorkTree, resolveArchiveRoot } from "../src/archive/root.ts";
import { runBackup } from "../src/backup/run.ts";
import { writeDemoArchive } from "../src/demo.ts";
import { demoAccount } from "./demoAccount.ts";
import { FakeFeishu } from "./fakeFeishu.ts";
import { tempDir } from "./helpers.ts";

test("archive root: --archive beats LARKIVE_ARCHIVE beats ~/Larkive", () => {
  // resolve() makes them absolute on Windows too (C:\work).
  const base = { home: resolve("/home/demo"), cwd: resolve("/work") };
  assert.equal(resolveArchiveRoot({ ...base, flag: "rel/arc", env: { LARKIVE_ARCHIVE: "/env/arc" } }), join(base.cwd, "rel", "arc"));
  assert.equal(resolveArchiveRoot({ ...base, flag: undefined, env: { LARKIVE_ARCHIVE: "/env/arc" } }), resolve("/env/arc"));
  assert.equal(resolveArchiveRoot({ ...base, flag: undefined, env: { LARKIVE_ARCHIVE: "" } }), join(base.home, "Larkive"));
  assert.equal(resolveArchiveRoot({ ...base, flag: undefined, env: {} }), join(base.home, "Larkive"));
});

test("git guard refuses any archive inside a git work tree", async () => {
  const dir = await tempDir();
  const repo = join(dir, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  await assert.rejects(assertOutsideGitWorkTree(repo), ArchiveLocationError);
  await assert.rejects(assertOutsideGitWorkTree(join(repo, "not", "created", "yet")), ArchiveLocationError);

  // Worktrees and submodules have a .git file instead of a directory.
  const worktree = join(dir, "worktree");
  await mkdir(worktree);
  await writeFile(join(worktree, ".git"), "gitdir: elsewhere\n");
  await assert.rejects(assertOutsideGitWorkTree(join(worktree, "archive")), ArchiveLocationError);

  // A symlink that lands inside a repo is judged by where the files land. A
  // junction is Windows' directory link that needs no privilege; elsewhere the
  // type is ignored.
  await symlink(repo, join(dir, "link"), "junction");
  await assert.rejects(assertOutsideGitWorkTree(join(dir, "link", "archive")), ArchiveLocationError);

  await assert.doesNotReject(assertOutsideGitWorkTree(join(dir, "outside", "archive")));
});

test("writeIfChanged leaves identical files untouched", async () => {
  const dir = await tempDir();
  const file = join(dir, "a.json");
  assert.equal(await writeIfChanged(file, "one\n", join(dir, ".tmp")), true);
  const before = (await stat(file)).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await writeIfChanged(file, "one\n", join(dir, ".tmp")), false);
  assert.equal((await stat(file)).mtimeMs, before);
  assert.equal(await writeIfChanged(file, "two\n", join(dir, ".tmp")), true);
  assert.equal(await readFile(file, "utf8"), "two\n");
});

test("manifest is created once and refuses another account", async () => {
  const root = await tempDir();
  const account = { open_id: "ou_demo_me", union_id: "on_demo_me", tenant_key: undefined };
  const now = new Date("2026-01-02T03:04:05.000Z");
  const created = await ensureManifest({ root, tmpDir: join(root, ".tmp"), account, now });
  assert.deepEqual(created, { format: 1, account, created_at: now.toISOString() });
  const again = await ensureManifest({ root, tmpDir: join(root, ".tmp"), account, now: new Date() });
  assert.equal(again.created_at, now.toISOString());
  await assert.rejects(
    ensureManifest({ root, tmpDir: join(root, ".tmp"), account: { ...account, open_id: "ou_demo_other" }, now }),
    ManifestError,
  );
});

test("lock admits one writer and takes over a lock left by a dead process", async () => {
  const root = await tempDir();
  const lock = await acquireLock(root);
  await assert.rejects(acquireLock(root), ArchiveLockedError);
  await lock.release();

  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  await writeFile(lockPath(root), `${dead}\n`);
  const taken = await acquireLock(root);
  assert.equal((await readFile(lockPath(root), "utf8")).trim(), String(process.pid));
  await taken.release();
});

test("backup and demo write a zero-personal-data HOW_TO_OPEN.html entry page", async () => {
  const base = await tempDir("larkive-entry-");
  const forbidLegacy = /git clone|npm install|larkive open --archive|data-role="cmd"|data-role="clone-cmd"|<details|~\/Larkive/;

  const enDir = join(base, "demo-en");
  await writeDemoArchive(enDir, "en");
  assert.equal(basename(entryPagePath(enDir)), "HOW_TO_OPEN.html");
  const enHtml = await readFile(join(enDir, "HOW_TO_OPEN.html"), "utf8");
  assert.doesNotMatch(enHtml, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u);
  assert.doesNotMatch(enHtml, /ou_demo_me|Jamie Lin/);
  assert.doesNotMatch(enHtml, forbidLegacy);

  const zhDir = join(base, "demo-zh");
  await writeDemoArchive(zhDir, "zh");
  const zhHtml = await readFile(join(zhDir, "HOW_TO_OPEN.html"), "utf8");
  assert.doesNotMatch(zhHtml, /ou_demo_me|林晓/);
  assert.doesNotMatch(zhHtml, forbidLegacy);

  const backupDir = join(base, "backup");
  const clock = { now: () => new Date("2026-11-22T12:00:00.000Z"), sleep: async () => {}, random: () => 0.5 };
  await runBackup({ root: backupDir, transport: new FakeFeishu(demoAccount()), clock, concurrency: 1, modules: ["chats"] });
  const backupHtml = await readFile(entryPagePath(backupDir), "utf8");
  assert.doesNotMatch(backupHtml, /ou_demo_me|Demo group/);
  assert.doesNotMatch(backupHtml, forbidLegacy);
  await assert.rejects(readFile(join(backupDir, "open-workbench.html"), "utf8"), { code: "ENOENT" });
  const firstMtime = (await stat(entryPagePath(backupDir))).mtimeMs;
  await new Promise((done) => setTimeout(done, 20));
  await runBackup({ root: backupDir, transport: new FakeFeishu(demoAccount()), clock, concurrency: 1, modules: ["chats"] });
  assert.equal((await stat(entryPagePath(backupDir))).mtimeMs, firstMtime);
});

test("HOW_TO_OPEN.html resolves POSIX, Windows drive, and UNC file URLs, toggles language, and falls back when non-file", () => {
  const enSsr = entryPageHtml("en");
  assert.doesNotMatch(enSsr, /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u);
  assert.match(enSsr, /<code data-role="dir">Path unavailable, drag this folder into your assistant<\/code>/);
  assert.match(enSsr, /<pre data-role="prompt">Open my existing Feishu\/Lark archive with https:\/\/github\.com\/cyiao11\/larkive\. Follow AGENTS\.md to run open offline without logging in or backing up again\.<\/pre>/);

  const runPage = (location: { protocol: string; host: string; pathname: string }, language = "en-US", html = entryPageHtml()) => {
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(script !== undefined);
    const nodes = new Map<string, { textContent: string; listeners: Record<string, () => void>; attrs: Record<string, string> }>();
    const node = (key: string, attrs: Record<string, string> = {}) => {
      let existing = nodes.get(key);
      if (existing === undefined) {
        existing = { textContent: "", listeners: {}, attrs };
        nodes.set(key, existing);
      }
      return {
        get textContent() {
          return existing.textContent;
        },
        set textContent(value: string) {
          existing.textContent = value;
        },
        getAttribute: (name: string) => existing.attrs[name] ?? null,
        addEventListener: (event: string, fn: () => void) => {
          existing.listeners[event] = fn;
        },
      };
    };
    const copyBtns = [node("copy:prompt", { "data-copy": "prompt" })];
    const document = {
      documentElement: { lang: "" },
      title: "",
      querySelector: (selector: string) => node(selector),
      querySelectorAll: (selector: string) => (selector === "[data-copy]" ? copyBtns : []),
    };
    let copied = "";
    runInNewContext(script, {
      location,
      document,
      navigator: {
        language,
        clipboard: {
          writeText: (value: string) => {
            copied = value;
            return Promise.resolve();
          },
        },
      },
      setTimeout,
    });
    return {
      lang: () => document.documentElement.lang,
      text: (selector: string) => nodes.get(selector)?.textContent ?? "",
      toggleLang: () => nodes.get('[data-action="lang"]')?.listeners.click?.(),
      copyPrompt: () => {
        nodes.get("copy:prompt")?.listeners.click?.();
        return copied;
      },
    };
  };

  const posix = runPage({ protocol: "file:", host: "", pathname: "/home/demo/My%20Archive/HOW_TO_OPEN.html" }, "zh-CN");
  assert.equal(posix.lang(), "zh");
  assert.equal(posix.text('[data-role="dir"]'), "/home/demo/My Archive");
  assert.equal(
    posix.text('[data-role="prompt"]'),
    "用 https://github.com/cyiao11/larkive 打开我已有的飞书备份工作台，归档目录是 /home/demo/My Archive，按仓库里的 AGENTS.md 直接离线运行 open，不需要登录飞书或重新备份。",
  );
  assert.match(posix.text('[data-i18n="dragHint"]'), /拖进助手/);
  posix.toggleLang();
  assert.equal(posix.lang(), "en");
  assert.equal(posix.text('[data-role="dir"]'), "/home/demo/My Archive");
  assert.equal(
    posix.text('[data-role="prompt"]'),
    "Open my existing Feishu/Lark archive at /home/demo/My Archive with https://github.com/cyiao11/larkive. Follow AGENTS.md to run open offline without logging in or backing up again.",
  );
  assert.match(posix.text('[data-i18n="dragHint"]'), /drag this folder into your assistant/);
  assert.equal(posix.copyPrompt(), posix.text('[data-role="prompt"]'));

  const win = runPage({ protocol: "file:", host: "", pathname: "/D:/Backups/Feishu%20Archive/HOW_TO_OPEN.html" }, "en-US");
  assert.equal(win.text('[data-role="dir"]'), "D:\\Backups\\Feishu Archive");
  assert.match(win.text('[data-role="prompt"]'), /at D:\\Backups\\Feishu Archive with https:\/\/github\.com\/cyiao11\/larkive\./);

  const unc = runPage({ protocol: "file:", host: "nas", pathname: "/share/FeishuArchive/HOW_TO_OPEN.html" }, "en-US");
  assert.equal(unc.text('[data-role="dir"]'), "\\\\nas\\share\\FeishuArchive");
  assert.match(unc.text('[data-role="prompt"]'), /at \\\\nas\\share\\FeishuArchive with https:\/\/github\.com\/cyiao11\/larkive\./);

  const dollar = runPage({ protocol: "file:", host: "", pathname: "/tmp/my%24%26archive/HOW_TO_OPEN.html" }, "en-US");
  assert.equal(dollar.text('[data-role="dir"]'), "/tmp/my$&archive");
  assert.match(dollar.text('[data-role="prompt"]'), /at \/tmp\/my\$&archive with https:\/\/github\.com\/cyiao11\/larkive\./);

  const nonFile = runPage({ protocol: "https:", host: "example.com", pathname: "/share/HOW_TO_OPEN.html" }, "zh-CN");
  assert.equal(nonFile.text('[data-role="dir"]'), "未自动读取到路径，请直接把当前文件夹拖进助手");
  assert.equal(
    nonFile.text('[data-role="prompt"]'),
    "用 https://github.com/cyiao11/larkive 打开我已有的飞书备份工作台，按仓库里的 AGENTS.md 直接离线运行 open，不需要登录飞书或重新备份。",
  );
  nonFile.toggleLang();
  assert.equal(nonFile.text('[data-role="dir"]'), "Path unavailable, drag this folder into your assistant");
  assert.equal(
    nonFile.text('[data-role="prompt"]'),
    "Open my existing Feishu/Lark archive with https://github.com/cyiao11/larkive. Follow AGENTS.md to run open offline without logging in or backing up again.",
  );

  const fixedEn = runPage({ protocol: "https:", host: "example.com", pathname: "/share/HOW_TO_OPEN.html" }, "zh-CN", enSsr);
  assert.equal(fixedEn.lang(), "en");
  assert.equal(fixedEn.text('[data-role="dir"]'), "Path unavailable, drag this folder into your assistant");
  assert.equal(
    fixedEn.text('[data-role="prompt"]'),
    "Open my existing Feishu/Lark archive with https://github.com/cyiao11/larkive. Follow AGENTS.md to run open offline without logging in or backing up again.",
  );
});
