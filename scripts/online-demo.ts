// Builds the online demo: the workbench over the demo archive, in English and
// in Chinese, saved as a static site for GitHub Pages. It opens the workbench
// the way `larkive open` does on each language's demo archive, follows every
// link from the home page, saves what it serves and rewrites the links to the files.
// Run from the repo root: node scripts/online-demo.ts <out-dir> [--base /larkive]
//
// The URL to file mapping. Pages serves a file by its path and ignores the
// query string, so a page keeps its query on the link, for static/demo.js to
// apply, and each workbench path becomes a file under <out>/<lang>/:
//   page                    /chats/oc_1                -> chats/oc_1/index.html, linked as <base>/<lang>/chats/oc_1/
//   chat with a thread open /chats/oc_1?m=…&thread=omt_1, or ?m=<a reply in it>
//                                                      -> chats/oc_1/threads/omt_1/index.html
//   fragment                /chats/oc_1/threads/omt_1  -> chats/oc_1/threads/omt_1.html
//   file                    /chats/oc_1/media/img_1    -> chats/oc_1/media/img_1.png, by the name it was served as
//   redirect                /                          -> index.html, a page that moves on to /chats
// A link to a redirect goes straight to where it leads, and /lang?to=zh&next=<url>
// to <url> under the other language. <out>/index.html and 404.html send the
// visitor to the language the browser prefers.
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { parseArgs } from "node:util";
import { writeDemoArchive } from "../src/demo.ts";
import { type Lang, parseLang } from "../src/lang.ts";
import { escapeHtml } from "../src/workbench/html.ts";
import { openWorkbench } from "../src/workbench/open.ts";

// The demo team works in UTC+8 (as scripts/screenshots.ts shoots it), and the pages render in it.
const LANGS: ReadonlyArray<{ readonly lang: Lang; readonly tz: string }> = [
  { lang: "en", tz: "Asia/Singapore" },
  { lang: "zh", tz: "Asia/Shanghai" },
];

// What static/demo.js searches; nothing links to it.
const SEARCH_INDEX = "/search/index.json";
const SEEDS = ["/", SEARCH_INDEX];

// What the workbench served for one URL (path and query).
type Served =
  | { readonly kind: "page" | "fragment"; readonly url: string; readonly text: string }
  | { readonly kind: "file"; readonly url: string; readonly name: string; readonly bytes: Buffer }
  | { readonly kind: "redirect"; readonly url: string; readonly location: string };

// Attributes that hold a URL. The html tag writes every attribute in double
// quotes and escapes the value.
const URL_ATTRIBUTE = /(?<=\s)(href|src|action|poster|data-thread)="([^"]*)"/g;
const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const unescapeHtml = (text: string): string => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name] ?? "");

const CHAT = /^\/chats\/[^/]+$/;
const THREAD_FRAGMENT = /^\/chats\/[^/]+\/threads\/([^/]+)$/;

// The file a workbench URL is saved as, before its kind is known: its path,
// and for a chat the thread open in the side panel. A link to a thread reply
// names only the reply, so its thread comes from the thread fragments.
function keyOf(url: URL, threadOf: ReadonlyMap<string, string>): string {
  if (!CHAT.test(url.pathname)) return url.pathname;
  const thread = url.searchParams.get("thread") || threadOf.get(url.searchParams.get("m") ?? "");
  return thread === undefined || thread === "" ? url.pathname : `${url.pathname}/threads/${thread}/`;
}

function fileOf(key: string, served: Served): string {
  const path = key.replace(/^\/|\/$/g, "");
  switch (served.kind) {
    case "page":
    case "redirect":
      return path === "" ? "index.html" : `${path}/index.html`;
    case "fragment":
      return `${path}.html`;
    case "file": {
      const ext = posix.extname(served.name);
      return posix.extname(path) === ext ? path : path + ext;
    }
  }
}

async function fetchOne(origin: string, cookie: string, url: string, from: string | undefined): Promise<Served> {
  const response = await fetch(origin + url, { headers: { cookie }, redirect: "manual" });
  if (response.status === 302) return { kind: "redirect", url, location: response.headers.get("location") ?? "/" };
  if (response.status !== 200) throw new Error(`${url} answered ${response.status}${from === undefined ? "" : `, linked from ${from}`}`);
  if ((response.headers.get("content-type") ?? "").startsWith("text/html")) {
    const text = await response.text();
    return { kind: text.startsWith("<!doctype html>") ? "page" : "fragment", url, text };
  }
  const named = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get("content-disposition") ?? "")?.[1];
  const name = named === undefined ? posix.basename(new URL(url, origin).pathname) : decodeURIComponent(named);
  return { kind: "file", url, name, bytes: Buffer.from(await response.arrayBuffer()) };
}

// The HTML a saved response carries: a page, a fragment, or the result items of the search index.
function markupOf(served: Served): string[] {
  if (served.kind === "page" || served.kind === "fragment") return [served.text];
  if (served.kind === "file" && served.url === SEARCH_INDEX) return (JSON.parse(served.bytes.toString("utf8")) as { hits: Array<{ html: string }> }).hits.map((hit) => hit.html);
  return [];
}

// The URL on this server an attribute value points at, page-relative ones
// resolved; undefined for another site or a link within the page.
function localUrl(value: string, page: URL): URL | undefined {
  const raw = unescapeHtml(value);
  const url = new URL(raw, page);
  return raw.startsWith("#") || url.origin !== page.origin ? undefined : url;
}

const linksIn = (markup: string, page: URL): URL[] => [...markup.matchAll(URL_ATTRIBUTE)].flatMap(([, , value = ""]) => localUrl(value, page) ?? []);

// Follows every link from the seeds and saves each response under its key.
async function crawl(origin: string, cookie: string): Promise<{ saved: Map<string, Served>; threadOf: Map<string, string> }> {
  const saved = new Map<string, Served>();
  const threadOf = new Map<string, string>();
  // Every linked URL, with the first URL that links to it.
  const linked = new Map<string, string | undefined>(SEEDS.map((url) => [url, undefined]));
  const local = (url: URL): string => url.pathname + url.search;
  // Keys depend on the thread fragments read so far, so go round until nothing new turns up.
  const unsaved = (): string[] => [...linked.keys()].filter((url) => new URL(url, origin).pathname !== "/lang" && !saved.has(keyOf(new URL(url, origin), threadOf)));
  for (let round = unsaved(); round.length > 0; round = unsaved()) {
    for (const link of round) {
      const key = keyOf(new URL(link, origin), threadOf);
      if (saved.has(key)) continue;
      // A page is saved as its path alone shows it, since the query is the
      // browser's to apply; a chat with a thread open keeps the query that opens it.
      const url = key === new URL(link, origin).pathname ? key : link;
      const served = await fetchOne(origin, cookie, url, linked.get(link));
      saved.set(key, served);
      const page = new URL(url, origin);
      const found = served.kind === "redirect" ? [new URL(served.location, page)] : markupOf(served).flatMap((markup) => linksIn(markup, page));
      for (const target of found) if (!linked.has(local(target))) linked.set(local(target), url);
      const thread = THREAD_FRAGMENT.exec(page.pathname)?.[1];
      if (thread !== undefined && served.kind === "fragment") for (const [, id = ""] of served.text.matchAll(/ id="m-([^"]+)"/g)) threadOf.set(id, thread);
    }
  }
  return { saved, threadOf };
}

// Writes one language's site under <out>/<lang>/, its links pointing at the files.
async function writeSite(out: string, site: string, lang: Lang, origin: string, saved: ReadonlyMap<string, Served>, threadOf: ReadonlyMap<string, string>): Promise<void> {
  const root = `${site}/${lang}/`;
  const staticUrl = (url: URL): string => {
    if (url.pathname === "/lang") {
      const to = parseLang(url.searchParams.get("to"));
      if (to === undefined) throw new Error(`language link to an unknown language: ${url.href}`);
      return `${site}/${to}/${staticUrl(new URL(url.searchParams.get("next") ?? "/", origin)).slice(root.length)}`;
    }
    // A chat whose thread has no page of its own opens without the side panel.
    const key = [keyOf(url, threadOf), url.pathname].find((candidate) => saved.has(candidate));
    const served = key === undefined ? undefined : saved.get(key);
    if (key === undefined || served === undefined) throw new Error(`nothing saved for ${url.pathname}${url.search}`);
    if (served.kind === "redirect") return staticUrl(new URL(served.location, url));
    const file = fileOf(key, served).replace(/(^|\/)index\.html$/, "$1");
    return `${root}${file}${served.kind === "page" ? url.search : ""}${url.hash}`;
  };
  const rewrite = (markup: string, page: URL): string =>
    markup.replace(URL_ATTRIBUTE, (attribute, name: string, value: string) => {
      const url = localUrl(value, page);
      return url === undefined ? attribute : `${name}="${escapeHtml(staticUrl(url))}"`;
    });
  const body = (served: Served, page: URL): string | Buffer => {
    switch (served.kind) {
      case "page":
      case "fragment":
        return rewrite(served.text, page);
      case "redirect":
        return movedPage(staticUrl(new URL(served.location, page)), staticUrl(new URL("/static/icon.svg", origin)));
      case "file": {
        if (served.url !== SEARCH_INDEX) return served.bytes;
        const index = JSON.parse(served.bytes.toString("utf8")) as { hits: Array<{ html: string }> };
        for (const hit of index.hits) hit.html = rewrite(hit.html, page);
        return JSON.stringify(index);
      }
    }
  };
  for (const [key, served] of saved) {
    const file = join(out, lang, fileOf(key, served));
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body(served, new URL(served.url, origin)));
  }
}

const movedPage = (to: string, icon: string): string =>
  `<!doctype html>\n<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${escapeHtml(to)}"><link rel="icon" href="${escapeHtml(icon)}" type="image/svg+xml"><title>larkive</title></head><body><a href="${escapeHtml(to)}">larkive</a></body></html>\n`;

// The site's front door, and its 404 page: the language the browser prefers,
// else Chinese. The 404 page (`keepPathLanguage`) first keeps the language the
// path names, so a link into /<base>/zh/ that no longer exists stays Chinese.
const chooserPage = (site: string, keepPathLanguage = false): string => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="${escapeHtml(site)}/en/static/icon.svg" type="image/svg+xml"><title>larkive</title>
<script>(function () {
const site = ${JSON.stringify(`${site}/`)};
const named = ${keepPathLanguage ? 'location.pathname.slice(site.length).split("/")[0]' : '""'};
const preferred = ((navigator.languages ?? [navigator.language]).find((tag) => /^(zh|en)\\b/i.test(tag)) ?? "zh").slice(0, 2).toLowerCase();
location.replace(site + (named === "zh" || named === "en" ? named : preferred) + "/");
})();</script>
</head><body><p><a href="${escapeHtml(site)}/zh/">简体中文</a> · <a href="${escapeHtml(site)}/en/">English</a></p></body></html>
`;

async function sizeOf(path: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  for (const entry of await readdir(path, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    files++;
    bytes += (await stat(join(entry.parentPath, entry.name))).size;
  }
  return { files, bytes };
}

async function build(out: string, site: string): Promise<void> {
  if ((await readdir(out).catch(() => [])).length > 0) throw new Error(`${out} is not empty; the online demo is written only into a new or empty directory`);
  await mkdir(out, { recursive: true });
  const work = await mkdtemp(join(tmpdir(), "larkive-online-demo-"));
  process.env.LARKIVE_CACHE = join(work, "cache");
  try {
    for (const { lang, tz } of LANGS) {
      process.env.TZ = tz;
      const archive = join(work, lang);
      await writeDemoArchive(archive, lang);
      const workbench = await openWorkbench({ root: archive, port: 0, say: () => {}, lang, staticSite: true });
      try {
        const signIn = await fetch(workbench.url, { redirect: "manual" });
        const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
        const origin = new URL(workbench.url).origin;
        const { saved, threadOf } = await crawl(origin, cookie);
        await writeSite(out, site, lang, origin, saved, threadOf);
      } finally {
        await workbench.close();
      }
    }
    await writeFile(join(out, "index.html"), chooserPage(site));
    await writeFile(join(out, "404.html"), chooserPage(site, true));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const { positionals, values } = parseArgs({ allowPositionals: true, options: { base: { type: "string", default: "/larkive" } } });
const out = positionals[0];
if (out === undefined) {
  process.stderr.write("usage: node scripts/online-demo.ts <out-dir> [--base /larkive]\n");
  process.exit(2);
}
await build(out, values.base.replace(/\/$/, ""));
const { files, bytes } = await sizeOf(out);
process.stdout.write(`wrote the online demo to ${out}: ${files} files, ${(bytes / 1e6).toFixed(1)} MB\n`);
