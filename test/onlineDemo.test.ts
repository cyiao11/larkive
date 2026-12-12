// The online demo (scripts/online-demo.ts): in the built site, every link,
// src and fetch target on every page lands on a file in it without leaving
// the base path, and the search that runs in the browser (static/demo.js)
// finds the demo's terms in both languages.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { DEMO } from "../src/demo.ts";
import { type Lang, LANGS, parseLang } from "../src/lang.ts";
import { textFor } from "../src/workbench/text.ts";
import { tempDir } from "./helpers.ts";

const BASE = "/larkive";
const BUILD = fileURLToPath(new URL("../scripts/online-demo.ts", import.meta.url));
const DEMO_JS = fileURLToPath(new URL("../src/workbench/static/demo.js", import.meta.url));

interface SearchIndex {
  readonly hits: ReadonlyArray<{ readonly html: string }>;
}
interface Query {
  readonly q: string;
  readonly plugin: string;
  readonly within: string;
  readonly before: number;
}
type SearchResults = (index: SearchIndex, query: Query, searchPath: string) => string;

let site = "";
let files: string[] = [];
before(async () => {
  site = join(await tempDir(), "site");
  await promisify(execFile)(process.execPath, [BUILD, site, "--base", BASE]);
  files = (await readdir(site, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(site.length + 1).replaceAll("\\", "/"));
});

const readIndex = async (lang: string): Promise<SearchIndex> => JSON.parse(await readFile(join(site, lang, "search", "index.json"), "utf8")) as SearchIndex;

// Every URL in a piece of markup: the URL attributes, any attribute that
// holds a path, and a refresh's target.
function urlsIn(markup: string): string[] {
  const urls: string[] = [];
  for (const [, name = "", value = ""] of markup.matchAll(/\s([\w-]+)="([^"]*)"/g)) {
    const text = value.replaceAll("&amp;", "&");
    if (["href", "src", "action", "poster", "data-thread"].includes(name) || /^[/?]/.test(text)) urls.push(text);
    const refresh = /^\d+;\s*url=(.+)$/.exec(text)?.[1];
    if (refresh !== undefined) urls.push(refresh);
  }
  return urls;
}

// The file a URL on the site reads, or why it reads none.
async function target(url: string): Promise<string> {
  if (!url.startsWith(`${BASE}/`)) return `leaves ${BASE}/`;
  const path = decodeURIComponent(url.slice(BASE.length + 1).replace(/[?#].*$/, ""));
  const file = path === "" || path.endsWith("/") ? `${path}index.html` : path;
  return (await stat(join(site, file)).catch(() => undefined))?.isFile() === true ? file : "no such file";
}

test("every link, src and fetch target on every page resolves to a file under the base path", async () => {
  const markup: Array<{ from: string; text: string }> = [];
  for (const file of files.filter((name) => name.endsWith(".html"))) markup.push({ from: file, text: await readFile(join(site, file), "utf8") });
  for (const lang of LANGS) for (const hit of (await readIndex(lang)).hits) markup.push({ from: `${lang}/search/index.json`, text: hit.html });
  const broken: string[] = [];
  let checked = 0;
  for (const { from, text } of markup) {
    for (const url of urlsIn(text)) {
      if (url.startsWith("#") || /^https:\/\/(github\.com|example\.(com|invalid))\//.test(url)) continue;
      checked++;
      const file = await target(url);
      if (!files.includes(file)) broken.push(`${from}: ${url} ${file}`);
    }
  }
  assert.deepEqual(broken, []);
  assert.ok(checked > 1000, `checked ${checked} links`);

  for (const lang of LANGS) {
    // static/demo.js fetches the search index next to the search page.
    assert.ok(files.includes(`${lang}/search/index.json`));
    // app.js asks the server for more of a chat only when the page lacks it, so every chat page holds its whole chat.
    for (const chat of Object.values(DEMO.chats)) {
      for (const file of files.filter((name) => name.startsWith(`${lang}/chats/${chat}/`) && name.endsWith("/index.html"))) {
        const page = await readFile(join(site, file), "utf8");
        assert.match(page, /<div class="page"[^>]* data-older-done="1" data-newer-done="1">|<p class="empty">/, file);
      }
    }
  }
  // The front door and the 404 page send the visitor to the language the browser prefers, else Chinese.
  const chooser = async (page: string): Promise<(languages: string[], pathname?: string) => string> => {
    const script = /<script>([\s\S]+?)<\/script>/.exec(await readFile(join(site, page), "utf8"))?.[1] ?? "";
    assert.notEqual(script, "", `${page} carries its chooser`);
    return (languages, pathname = `${BASE}/`) => {
      let to = "";
      runInNewContext(script, { navigator: { languages }, location: { pathname, replace: (url: string) => (to = url) } });
      return to;
    };
  };
  for (const page of ["index.html", "404.html"]) {
    const goesTo = await chooser(page);
    assert.deepEqual([goesTo(["en-US", "zh-CN"]), goesTo(["zh-TW", "en"]), goesTo(["ja"]), goesTo([])], [`${BASE}/en/`, `${BASE}/zh/`, `${BASE}/zh/`, `${BASE}/zh/`], page);
  }

  // A link into one language that leads nowhere stays in that language, whatever the browser prefers.
  const missing = await chooser("404.html");
  assert.equal(missing(["en-US"], `${BASE}/zh/nope/`), `${BASE}/zh/`);
  assert.equal(missing(["zh-CN"], `${BASE}/en/chats/oc_nope/`), `${BASE}/en/`);
  assert.equal(missing(["en-US"], `${BASE}/nope/`), `${BASE}/en/`, "a path that names no language follows the browser");
  const front = await chooser("index.html");
  assert.equal(front(["en-US"], `${BASE}/zh/`), `${BASE}/en/`, "the front door follows the browser, not the path");

  // The search page is saved without a query: it says what to do, and carries
  // the title pattern static/demo.js needs when it applies a ?q= of its own.
  for (const lang of LANGS) {
    const search = await readFile(join(site, lang, "search", "index.html"), "utf8");
    assert.match(search, /class="pane search-page" data-title="[^"]*\{\}"/, lang);
    assert.match(search, /<div class="search-results"><p class="empty">[^<]+<\/p>/, lang);
  }
});

// What the workbench shows where something is not in the archive: the markup
// it hangs a gap on, and the words a visitor reads. A folder no API can
// download, a sticker and a recalled message are not gaps: Feishu itself works
// that way, and the backup report names the folder.
const GAP_MARKUP = ['class="missing"', 'class="md-img-remote"', 'class="unsupported"', 'class="video-missing"', 'class="doc-missing"'];

const gapTexts = (lang: Lang): string[] => {
  const t = textFor(lang);
  return [
    ...[t.image, t.video, t.file, t.voice, t.mergedForward].map((what) => t.notBackedUp(what)),
    t.mdRemoteImage,
    t.mdEmbeddedSheet,
    // The tag beside a document that was never exported, not the count of
    // them on the backup page, which reads 0 and is checked below.
    `<span class="tag">${t.notExported}</span>`,
    t.notExportedFormat("XLSX"),
    t.notExportedLong("bitable"),
    t.placeholder("demo_future_type"),
    t.unknownChat,
    t.unsynced(""),
    t.runStatus("completed_with_errors"),
  ];
};

test("no page of the demo, in either language, shows a gap in the backup", async () => {
  const found: string[] = [];
  for (const file of files.filter((name) => name.endsWith(".html"))) {
    const page = await readFile(join(site, file), "utf8");
    for (const markup of GAP_MARKUP) if (page.includes(markup)) found.push(`${file}: ${markup}`);
    const lang = parseLang(file.split("/")[0]);
    if (lang === undefined) continue;
    for (const text of gapTexts(lang)) if (page.includes(text)) found.push(`${file}: ${text}`);
  }
  assert.deepEqual(found, []);
  assert.ok(files.filter((name) => name.endsWith(".html")).length > 50, `${files.length} files`);
  for (const lang of LANGS) {
    const coverage = await readFile(join(site, lang, "coverage", "index.html"), "utf8");
    assert.match(coverage, new RegExp(`<b>0</b><span>${textFor(lang).docFailures}</span>`), lang);
  }
});

test("every page carries the demo notice", async () => {
  for (const file of files.filter((name) => /^(en|zh)\/.*index\.html$/.test(name))) {
    const page = await readFile(join(site, file), "utf8");
    if (page.includes('http-equiv="refresh"')) continue;
    assert.match(page, /<p class="demo-notice">.+<a href="https:\/\/github\.com\/cyiao11\/larkive">/, file);
  }
});

test("search in the browser finds the demo's terms in each language", async () => {
  const sandbox: { larkiveDemo?: { searchResults: SearchResults }; URLSearchParams: typeof URLSearchParams } = { URLSearchParams };
  runInNewContext(await readFile(DEMO_JS, "utf8"), sandbox);
  const searchResults = sandbox.larkiveDemo?.searchResults;
  assert.ok(searchResults !== undefined);
  for (const lang of LANGS) {
    const index = await readIndex(lang);
    const search = (q: string, plugin = ""): string => searchResults(index, { q, plugin, within: "", before: 0 }, `${BASE}/${lang}/search/`);
    const hrefs = (results: string): string[] => [...results.matchAll(/class="hit" href="([^"]*)"/g)].map((match) => (match[1] ?? "").replaceAll("&amp;", "&"));

    // The unique phrase is in one message, and its hit opens that message in its chat.
    const unique = hrefs(search(DEMO[lang].uniquePhrase));
    assert.equal(unique.length, 1, lang);
    assert.match(unique[0] ?? "", new RegExp(`^${BASE}/${lang}/chats/${DEMO.chats.launch}/\\?m=om_demo_`));
    assert.equal(files.includes(await target(unique[0] ?? "")), true);

    // The common word is in messages, Minutes and docs, and every hit marks it.
    const common = search(DEMO[lang].commonWord);
    assert.equal((common.match(/<section class="hit-group">/g) ?? []).length, 3, lang);
    assert.match(common, new RegExp(`<mark>${DEMO[lang].commonWord}</mark>`, "i"));
    const all = hrefs(search(DEMO[lang].commonWord, "chats"));
    assert.equal(all.length, 30, "a tab shows a page of 30");

    assert.match(search("no-such-demo-term"), /<p class="empty">/);
  }
  // Chinese substrings match, as the trigram index does; so do English words in the Chinese archive.
  const zh = await readIndex("zh");
  const find = (q: string): string => searchResults(zh, { q, plugin: "chats", within: "", before: 0 }, `${BASE}/zh/search/`);
  assert.match(find(DEMO.zh.uniquePhrase.slice(1, 4)), /om_demo_launch_offline/);
  assert.match(find(DEMO.zh.englishWord), /class="hit"/);
});
