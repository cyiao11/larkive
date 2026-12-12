// The local HTTP server. Bound to 127.0.0.1, guarded by a per-launch token
// that /auth exchanges for an HttpOnly SameSite=Strict cookie; every other
// request without that cookie gets 403. Pages are server-rendered; the JS
// layer fetches fragments from the same routes. A request renders in the
// language its browser picked with /lang, else in the launch's.
import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseLang } from "../lang.ts";
import { formatStamp } from "./format.ts";
import { html, join as joinHtml, type Html } from "./html.ts";
import { icon } from "./icons.ts";
import type { People } from "./people.ts";
import type { HitView, Plugin, Reply, RequestContext, Route, SearchRow } from "./plugin.ts";
import { queryTerms, search, snippet } from "./search.ts";
import { shell } from "./shell.ts";
import { T, withLanguage } from "./text.ts";

export interface Workbench {
  readonly root: string;
  readonly db: DatabaseSync;
  readonly people: People;
  readonly plugins: readonly Plugin[];
  readonly token: string;
  // When the latest backup run finished, shown in the top bar.
  readonly backedUpAt?: number | undefined;
  // Serving the online demo's build (scripts/online-demo.ts), which saves every page as a file.
  readonly staticSite?: boolean | undefined;
}

const COOKIE = "larkive";
// The browser's language. Unlike the token it outlives the launch: cookies ignore the port.
const LANG_COOKIE = "larkive-lang";
const YEAR_S = 365 * 24 * 3600;
const STATIC_DIR = fileURLToPath(new URL("./static/", import.meta.url));
const SEARCH_PAGE = 30;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".opus": "audio/ogg",
  ".ogg": "audio/ogg",
  ".aac": "audio/aac",
  ".amr": "audio/amr",
  ".md": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

// Types a browser shows inline; everything else downloads.
const INLINE = /^(image|audio|video|text\/plain|application\/pdf)/;

const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; " +
    "connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function cookie(header: string | undefined, wanted: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === wanted) return value.join("=");
  }
  return undefined;
}

// A redirect target on this server: a path, never another host ("//x" or "/\x").
const localPath = (next: string | null): string => (next !== null && /^\/(?![/\\])/.test(next) ? next : "/");

const sameToken = (a: string | undefined | null, b: string): boolean =>
  typeof a === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// "/chats/:chat" against "/chats/oc_1" -> { chat: "oc_1" }.
function match(route: Route, path: string): Record<string, string> | undefined {
  const want = route.path.split("/");
  const have = path.split("/");
  if (want.length !== have.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const segment = want[i] ?? "";
    const value = have[i] ?? "";
    if (segment.startsWith(":")) {
      if (value === "") return undefined;
      params[segment.slice(1)] = decodeURIComponent(value);
    } else if (segment !== value) return undefined;
  }
  return params;
}

function send(res: ServerResponse, status: number, type: string, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "content-type": type, "cache-control": "no-store", ...headers });
  res.end(body);
}

// A file inside the archive (or the static dir), with Range support so media
// can seek. Paths are resolved and confined to their base directory.
async function sendFile(req: IncomingMessage, res: ServerResponse, base: string, rel: string, download?: string, cache = "private, max-age=3600"): Promise<void> {
  const path = resolve(base, rel);
  if (path !== base && !path.startsWith(base.endsWith(sep) ? base : base + sep)) return send(res, 403, "text/plain", "forbidden");
  const info = await stat(path).catch(() => undefined);
  if (info?.isFile() !== true) return send(res, 404, "text/plain; charset=utf-8", T.notFound);
  const type = TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
  const name = download ?? path.split(sep).at(-1) ?? "file";
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "content-type": type,
    "accept-ranges": "bytes",
    "cache-control": cache,
    "content-disposition": `${download === undefined && INLINE.test(type) ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0;
  let end = info.size - 1;
  let status = 200;
  if (range !== null && info.size > 0) {
    start = range[1] === "" ? Math.max(0, info.size - Number(range[2])) : Number(range[1]);
    end = range[1] !== "" && range[2] !== "" ? Math.min(Number(range[2]), info.size - 1) : info.size - 1;
    if (start > end || start >= info.size) {
      res.writeHead(416, { ...headers, "content-range": `bytes */${info.size}` });
      return void res.end();
    }
    status = 206;
    headers["content-range"] = `bytes ${start}-${end}/${info.size}`;
  }
  headers["content-length"] = String(info.size === 0 ? 0 : end - start + 1);
  res.writeHead(status, headers);
  if (req.method === "HEAD" || info.size === 0) return void res.end();
  createReadStream(path, { start, end }).on("error", () => res.destroy()).pipe(res);
}

// How many hits each plugin shows in the "all" view before "more".
const SECTION_SIZE: Readonly<Record<string, number>> = { chats: 5 };
const DEFAULT_SECTION_SIZE = 3;

const hitItem = (owner: Plugin, view: HitView, excerpt: Html): Html =>
  html`<li><a class="hit" href="${view.href}"><span class="hit-icon">${view.icon ?? owner.nav ?? ""}</span><span class="hit-head"><b class="hit-title">${view.title}</b><span class="hit-meta">${view.meta}</span></span><time>${view.timeMs > 0 ? formatStamp(view.timeMs) : ""}</time><span class="hit-snippet">${excerpt}</span></a></li>`;

function hitItems(ctx: RequestContext, rows: readonly SearchRow[], terms: readonly string[]): Html[] {
  const owners = new Map(ctx.plugins.map((p) => [p.id, p]));
  const seen = new Set<string>();
  const items: Html[] = [];
  for (const row of rows) {
    const key = `${row.plugin}:${row.ref}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = owners.get(row.plugin);
    const view = owner?.hit?.(row, ctx);
    if (owner === undefined || view === undefined) continue;
    items.push(hitItem(owner, view, snippet(row.text, terms)));
  }
  return items;
}

// The online demo searches in the browser (static/demo.js): every search
// row newest first, each with its result item, whose snippet the browser
// fills in for the query, and what searchResults needs to group them.
function searchIndex(ctx: RequestContext): object {
  const owners = new Map(ctx.plugins.map((p) => [p.id, p]));
  const rows = ctx.db.prepare("SELECT h.id, h.plugin, h.ref, h.text, f.path FROM hits h JOIN files f ON f.id = h.file_id ORDER BY h.id DESC").all();
  return {
    sections: ctx.plugins.filter((p) => p.hit !== undefined).map((p) => ({ plugin: p.id, title: p.title, size: SECTION_SIZE[p.id] ?? DEFAULT_SECTION_SIZE })),
    page: SEARCH_PAGE,
    text: { empty: T.searchEmpty, section: T.searchSection, more: T.searchMore },
    hits: rows.flatMap((row) => {
      const hit = { id: Number(row.id), plugin: String(row.plugin), ref: String(row.ref), text: String(row.text) };
      const owner = owners.get(hit.plugin);
      const view = owner?.hit?.(hit, ctx);
      return owner === undefined || view === undefined ? [] : [{ ...hit, path: String(row.path), html: hitItem(owner, view, html``).text }];
    }),
  };
}

interface SearchParams {
  readonly text: string;
  readonly plugin: string;
  readonly within: string;
}

const searchParams = (url: URL): SearchParams => ({
  text: url.searchParams.get("q") ?? "",
  plugin: url.searchParams.get("plugin") ?? "",
  within: url.searchParams.get("within") ?? "",
});

const searchHref = (params: SearchParams, before?: number): string =>
  `/search?q=${encodeURIComponent(params.text)}&plugin=${encodeURIComponent(params.plugin)}${params.within === "" ? "" : `&within=${encodeURIComponent(params.within)}`}${before === undefined ? "" : `&before=${before}`}`;

// With no plugin chosen: a short section per plugin, in registry order.
// With one: its hits, newest first, a page at a time. within narrows either
// to one part of the archive, such as one chat.
function searchResults(ctx: RequestContext): Html {
  const params = searchParams(ctx.url);
  const { text } = params;
  const within = params.within || undefined;
  const beforeParam = Number(ctx.url.searchParams.get("before"));
  const before = Number.isSafeInteger(beforeParam) && beforeParam > 0 ? beforeParam : undefined;
  const terms = queryTerms(text);
  if (terms.length === 0) return html``;
  if (params.plugin === "") {
    const sections = ctx.plugins
      .filter((p) => p.hit !== undefined)
      .flatMap((p) => {
        const size = SECTION_SIZE[p.id] ?? DEFAULT_SECTION_SIZE;
        const rows = search(ctx.db, { text, plugin: p.id, within, limit: size + 1 });
        const items = hitItems(ctx, rows.slice(0, size), terms);
        if (items.length === 0) return [];
        const more = rows.length > size ? html`<a class="more" href="${searchHref({ ...params, plugin: p.id })}" data-plugin="${p.id}">${T.searchSection}</a>` : "";
        return [html`<section class="hit-group"><header class="group-head"><b>${p.title}</b>${more}</header><ol class="hits">${joinHtml(items)}</ol></section>`];
      });
    return sections.length === 0 ? html`<p class="empty">${T.searchEmpty}</p>` : joinHtml(sections);
  }
  const rows = search(ctx.db, { text, plugin: params.plugin, within, before, limit: SEARCH_PAGE });
  const items = hitItems(ctx, rows, terms);
  const last = rows.at(-1);
  const more = rows.length === SEARCH_PAGE && last !== undefined ? html`<a class="more" href="${searchHref(params, last.id)}" data-before="${last.id}">${T.searchMore}</a>` : "";
  if (items.length === 0 && before === undefined) return html`<p class="empty">${T.searchEmpty}</p>`;
  return html`<ol class="hits">${joinHtml(items)}</ol>${more}`;
}

// The no-JS search page: a search form, the results and plain tab links.
// Without a query it says what to do, as the palette does; data-title is the
// title pattern static/demo.js needs when it applies a ?q= of its own.
function searchPage(ctx: RequestContext): Html {
  const params = searchParams(ctx.url);
  const tabs = [{ id: "", title: T.searchAll }, ...ctx.plugins.filter((p) => p.hit !== undefined)].map(
    (tab) => html`<a class="tab${tab.id === params.plugin ? " active" : ""}" href="${searchHref({ ...params, plugin: tab.id })}"${tab.id === params.plugin ? html` aria-current="page"` : ""}>${tab.title}</a>`,
  );
  const body = queryTerms(params.text).length === 0 ? html`<p class="empty">${T.searchStart}</p>` : searchResults(ctx);
  return html`<section class="pane search-page" data-title="${T.searchTitle("{}")}"><div class="search-page-body"><form class="search-field" action="/search" role="search">${icon("search")}<input name="q" type="search" autocomplete="off" spellcheck="false" placeholder="${T.searchPlaceholder}" aria-label="${T.searchPlaceholder}" value="${params.text}"><input type="hidden" name="plugin" value="${params.plugin}">${params.within === "" ? "" : html`<input type="hidden" name="within" value="${params.within}">`}</form>${params.within === "" ? html`<nav class="tabs">${joinHtml(tabs)}</nav>` : ""}<div class="search-results">${body}</div></div></section>`;
}

const notFoundBody = (): Html => html`<section class="pane"><div class="empty-state">${icon("search")}<p>${T.notFound}</p><p class="empty-hint"><a href="/">${T.goHome}</a></p></div></section>`;

// Shown without the cookie, so it cannot load the stylesheet; it carries its
// own, with app.css's font stacks.
const forbiddenPage = (): string => html`<!doctype html>
<html lang="${T.htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${T.appName}</title>
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:light-dark(#F4F5F7,#0F1114);color:light-dark(#161A22,#E6E8EC);font:14px/24px "PingFang SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif}:lang(en) body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif}main{max-width:420px;padding:32px;border:1px solid light-dark(#E3E6EB,#262A31);border-radius:12px;background:light-dark(#FFF,#17191E)}h1{margin:0 0 8px;font-size:16px;line-height:24px;font-weight:600}p{margin:0;color:light-dark(#566070,#A3AAB6)}p+p{margin-top:8px;font-size:13px;line-height:20px;color:light-dark(#8C94A2,#6D7482)}</style></head>
<body><main><h1>${T.reopen}</h1><p>${T.forbidden}</p><p>${T.forbiddenHint}</p></main></body></html>`.text;

export function createWorkbenchServer(wb: Workbench): Server {
  const routes = wb.plugins.flatMap((plugin) => plugin.routes);
  const home = `/${wb.plugins.find((plugin) => plugin.nav !== undefined)?.id ?? ""}`;
  const staticDir = resolve(STATIC_DIR);
  const archiveDir = resolve(wb.root);

  const core: Route[] = [
    { path: "/", handle: () => ({ kind: "redirect", location: home }) },
    {
      path: "/search",
      handle: (ctx) => {
        const q = ctx.url.searchParams.get("q") ?? "";
        return { kind: "page", title: T.searchTitle(q), body: searchPage(ctx) };
      },
    },
    { path: "/search/results", handle: (ctx) => ({ kind: "fragment", body: searchResults(ctx) }) },
  ];

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!LOCAL_HOSTS.has(host)) return send(res, 403, "text/plain; charset=utf-8", "forbidden host");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain", "method not allowed");
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/auth") {
      if (!sameToken(url.searchParams.get("t"), wb.token)) return send(res, 403, "text/html; charset=utf-8", forbiddenPage());
      const location = localPath(url.searchParams.get("next"));
      res.writeHead(302, { ...SECURITY_HEADERS, location, "set-cookie": `${COOKIE}=${wb.token}; HttpOnly; SameSite=Strict; Path=/`, "cache-control": "no-store" });
      return void res.end();
    }
    if (!sameToken(cookie(req.headers.cookie, COOKIE), wb.token)) return send(res, 403, "text/html; charset=utf-8", forbiddenPage());

    // The top bar's language link: remember the choice, then show the same page again.
    if (url.pathname === "/lang") {
      const lang = parseLang(url.searchParams.get("to"));
      const remember = lang === undefined ? {} : { "set-cookie": `${LANG_COOKIE}=${lang}; SameSite=Strict; Path=/; Max-Age=${YEAR_S}` };
      res.writeHead(302, { ...SECURITY_HEADERS, location: localPath(url.searchParams.get("next")), "cache-control": "no-store", ...remember });
      return void res.end();
    }

    // Revalidated every load, so an upgraded larkive never runs yesterday's script.
    if (url.pathname.startsWith("/static/")) return sendFile(req, res, staticDir, url.pathname.slice("/static/".length), undefined, "no-cache");

    // A page the browser navigated to answers a 404 inside the shell; media and fragments get plain text.
    const notFoundPage = (): void =>
      /text\/html/.test(req.headers.accept ?? "")
        ? send(res, 404, "text/html; charset=utf-8", shell({ title: T.notFound, nav: undefined, body: notFoundBody(), plugins: wb.plugins, backedUpAt: wb.backedUpAt, path: url.pathname + url.search, staticSite: wb.staticSite }).text)
        : send(res, 404, "text/plain; charset=utf-8", T.notFound);
    const ctx: RequestContext = { root: wb.root, db: wb.db, url, people: wb.people, plugins: wb.plugins, staticSite: wb.staticSite };
    if (wb.staticSite === true && url.pathname === "/search/index.json") return send(res, 200, "application/json; charset=utf-8", JSON.stringify(searchIndex(ctx)));
    for (const route of [...core, ...routes]) {
      const params = match(route, url.pathname);
      if (params === undefined) continue;
      const reply: Reply = await route.handle(ctx, params);
      switch (reply.kind) {
        case "page":
          return send(
            res,
            200,
            "text/html; charset=utf-8",
            shell({ title: reply.title, nav: reply.nav, body: reply.body, plugins: wb.plugins, backedUpAt: wb.backedUpAt, path: url.pathname + url.search, staticSite: wb.staticSite }).text,
          );
        case "fragment":
          return send(res, 200, "text/html; charset=utf-8", reply.body.text);
        case "file":
          return sendFile(req, res, archiveDir, reply.path, reply.download);
        case "redirect":
          res.writeHead(302, { ...SECURITY_HEADERS, location: reply.location });
          return void res.end();
        case "status":
          return reply.status === 404 ? notFoundPage() : send(res, reply.status, "text/plain; charset=utf-8", reply.text);
      }
    }
    notFoundPage();
  };

  return createServer((req, res) => {
    const lang = parseLang(cookie(req.headers.cookie, LANG_COOKIE));
    (lang === undefined ? handle(req, res) : withLanguage(lang, () => handle(req, res))).catch((error: unknown) => {
      process.stderr.write(`larkive: ${req.url ?? ""}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", "internal error");
      else res.destroy();
    });
  });
}

