// Regenerates the README screenshots from the demo archive, in both languages:
// docs/assets/{chat,search,minutes,docs,overview}.png in Chinese and docs/assets/en/ in English,
// and docs/assets/social-preview.png, the repository's preview on GitHub.
// Needs Chromium or Chrome: `chromium` on PATH, or its path in CHROME.
// Run from the repo root: node scripts/screenshots.ts
// Pass --art-only to refresh just the banners and social card from existing chat shots.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEMO, writeDemoArchive } from "../src/demo.ts";
import { overview, readIntro } from "./overview.ts";
import type { Lang } from "../src/lang.ts";

interface Shot {
  readonly name: string;
  readonly path: string;
  readonly dark?: boolean;
  // Runs in the page after it loads, to reach the state the screenshot shows.
  readonly setup?: string;
}

const WIDTH = 1440;
const HEIGHT = 900;

const LANGS: ReadonlyArray<{ readonly lang: Lang; readonly out: string; readonly tz: string; readonly query: string }> = [
  { lang: "zh", out: "docs/assets", tz: "Asia/Shanghai", query: DEMO.zh.commonWord },
  { lang: "en", out: "docs/assets/en", tz: "Asia/Singapore", query: DEMO.en.commonWord },
];

const shots = (query: string): Shot[] => [
  {
    name: "chat",
    path: `/chats/${DEMO.chats.launch}?m=${DEMO.threadRootId}&thread=${DEMO.threadId}`,
  },
  {
    name: "search",
    path: `/chats/${DEMO.chats.launch}`,
    setup: `(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
      const input = document.querySelector(".palette .search-field input");
      input.value = ${JSON.stringify(query)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`,
  },
  {
    name: "minutes",
    path: `/minutes/${DEMO.minutes.weekly}`,
    setup: `(async () => {
      const audio = document.querySelector("audio");
      audio.currentTime = 11;
      await new Promise((done) => audio.addEventListener("seeked", done, { once: true }));
      audio.dispatchEvent(new Event("timeupdate"));
    })()`,
  },
  { name: "docs", path: `/docs/${DEMO.docToken}`, dark: true },
];

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

// Starts `larkive open` on the archive and returns its sign-in URL.
async function startWorkbench(archive: string, lang: Lang, tz: string, cache: string): Promise<{ url: string; server: ChildProcess }> {
  const server = spawn(process.execPath, ["src/cli.ts", "open", "--archive", archive, "--lang", lang, "--port", "0", "--no-open", "--json"], {
    env: { ...process.env, TZ: tz, LARKIVE_CACHE: cache },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  const url = await new Promise<string>((resolve, reject) => {
    server.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const found = /"url":\s*"(http:\/\/127\.0\.0\.1:[^"]+)"/.exec(out);
      if (found?.[1] !== undefined) resolve(found[1]);
    });
    server.on("exit", (code) => reject(new Error(`larkive open exited with ${code}: ${out}`)));
  });
  return { url, server };
}

// A minimal Chrome DevTools Protocol client for one tab.
async function openBrowser(): Promise<{ page: (method: string, params?: object) => Promise<any>; go: (url: string) => Promise<void>; close: () => Promise<void> }> {
  const profile = await mkdtemp(join(tmpdir(), "larkive-shots-"));
  const chrome = spawn(process.env.CHROME ?? "chromium", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--hide-scrollbars", "--force-color-profile=srgb", "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  const wsUrl = await new Promise<string>((resolve, reject) => {
    chrome.stderr.on("data", (chunk: Buffer) => {
      log += chunk.toString();
      const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
      if (found?.[1] !== undefined) resolve(found[1]);
    });
    chrome.on("exit", () => reject(new Error(`chromium exited: ${log}`)));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((done) => ws.addEventListener("open", done, { once: true }));
  let next = 0;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const events: Array<(message: any) => void> = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const pending = message.id === undefined ? undefined : waiting.get(message.id);
    if (pending === undefined) {
      for (const listener of events) listener(message);
      return;
    }
    waiting.delete(message.id);
    if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
    else pending.resolve(message.result);
  });
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> =>
    new Promise((resolve, reject) => {
      next += 1;
      waiting.set(next, { resolve, reject });
      ws.send(JSON.stringify({ id: next, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method: string, params: object = {}): Promise<any> => send(method, params, sessionId);
  await page("Page.enable");
  const go = async (url: string): Promise<void> => {
    const loaded = new Promise<void>((done) => {
      const listener = (message: any): void => {
        if (message.sessionId !== sessionId || message.method !== "Page.loadEventFired") return;
        events.splice(events.indexOf(listener), 1);
        done();
      };
      events.push(listener);
    });
    await page("Page.navigate", { url });
    await loaded;
  };
  const close = async (): Promise<void> => {
    ws.close();
    const exited = new Promise((done) => chrome.once("exit", done));
    chrome.kill();
    await exited;
    await rm(profile, { recursive: true, force: true });
  };
  return { page, go, close };
}

const intro = readIntro(await readFile("README.md", "utf8"));
const work = await mkdtemp(join(tmpdir(), "larkive-shots-"));
const browser = await openBrowser();

async function captureArt(html: string, file: string, height: number, scale: number): Promise<void> {
  await browser.page("Emulation.setDeviceMetricsOverride", { width: 1280, height, deviceScaleFactor: scale, mobile: false });
  await browser.go(`data:text/html;base64,${Buffer.from(html).toString("base64")}`);
  const ready = await browser.page("Runtime.evaluate", {
    expression: "Promise.all([document.fonts.ready, document.images[0].decode()])",
    awaitPromise: true,
  });
  if (ready.exceptionDetails) throw new Error(`Could not load the screenshot for ${file}`);
  const { data } = await browser.page("Page.captureScreenshot", { format: "png" });
  await writeFile(file, Buffer.from(data, "base64"));
  console.log(`wrote ${file}`);
}

try {
  const captureLanguages = process.argv.includes("--art-only") ? [] : LANGS;
  for (const { lang, out, tz, query } of captureLanguages) {
    const archive = join(work, lang);
    await writeDemoArchive(archive, lang);
    const { url, server } = await startWorkbench(archive, lang, tz, join(work, `cache-${lang}`));
    try {
      await browser.go(url);
      const origin = new URL(url).origin;
      await mkdir(out, { recursive: true });
      for (const shot of shots(query)) {
        await browser.page("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
        await browser.page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: shot.dark === true ? "dark" : "light" }] });
        await browser.go(origin + shot.path);
        await sleep(400);
        if (shot.setup !== undefined) {
          await browser.page("Runtime.evaluate", { expression: shot.setup, awaitPromise: true });
          await sleep(800);
        }
        const { data } = await browser.page("Page.captureScreenshot", { format: "png" });
        await writeFile(join(out, `${shot.name}.png`), Buffer.from(data, "base64"));
        console.log(`wrote ${join(out, `${shot.name}.png`)}`);
      }
    } finally {
      server.kill();
    }
  }
  for (const { lang, out } of LANGS) {
    const chat = await readFile(join(out, "chat.png"), "base64");
    await captureArt(overview(lang, chat), join(out, "overview.png"), 550, 1.5);
    if (lang === "zh") await captureArt(overview(lang, chat, intro), join(out, "social-preview.png"), 640, 1);
  }
} finally {
  await browser.close();
  await rm(work, { recursive: true, force: true });
}
