// The page frame every plugin page sits in: top bar with search, the nav
// rail built from the registry, and the search palette.
import { formatStamp } from "./format.ts";
import { html, join, type Html } from "./html.ts";
import { icon } from "./icons.ts";
import type { Plugin } from "./plugin.ts";
import { currentLang, T, textFor } from "./text.ts";

export interface ShellInput {
  readonly title: string;
  readonly nav: string | undefined;
  readonly body: Html;
  readonly plugins: readonly Plugin[];
  // When the latest backup run finished.
  readonly backedUpAt?: number | undefined;
  // This page's path and query, where the language link comes back to.
  readonly path: string;
  // A page of the online demo, served as a file (scripts/online-demo.ts).
  readonly staticSite?: boolean | undefined;
}

const REPOSITORY = "https://github.com/cyiao11/larkive";

export function shell(input: ShellInput): Html {
  const rail = input.plugins
    .filter((plugin) => plugin.nav !== undefined)
    .map((plugin) => {
      const active = plugin.id === input.nav;
      return html`<a class="rail-item${active ? " active" : ""}" href="/${plugin.id}"${active ? html` aria-current="page"` : ""}>${plugin.nav}<span>${plugin.title}</span></a>`;
    });
  const tabs = [{ id: "", title: T.searchAll }, ...input.plugins.filter((plugin) => plugin.hit !== undefined)].map(
    (tab, i) => html`<button type="button" class="tab" role="tab" data-plugin="${tab.id}" aria-selected="${i === 0 ? "true" : "false"}">${tab.title}</button>`,
  );
  // Named in the language it switches to, so a reader of that language finds it.
  const to = currentLang() === "zh" ? "en" : "zh";
  const other = textFor(to);
  const langLink = html`<a class="lang-toggle" href="/lang?to=${to}&amp;next=${encodeURIComponent(input.path)}" lang="${other.htmlLang}" hreflang="${other.htmlLang}" title="${other.switchHere}">${other.langName}</a>`;
  const status =
    input.backedUpAt === undefined ? "" : html`<a class="backup-status" href="/coverage"><i aria-hidden="true"></i>${T.backedUpAt(formatStamp(input.backedUpAt))}</a>`;
  // With no server behind the page, static/demo.js answers in its place; it
  // reads the day boundaries of ?d= in the time zone the page was rendered in.
  const demo = input.staticSite === true;
  const demoScript = demo ? html`<script src="/static/demo.js" data-utc-offset="${String(-new Date().getTimezoneOffset())}" defer></script>\n` : "";
  const notice = demo ? html`<p class="demo-notice">${T.demoNotice}<a href="${REPOSITORY}">${T.demoInstall}</a></p>\n` : "";
  return html`<!doctype html>
<html lang="${T.htmlLang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${input.title} · ${T.appName}</title>
<script src="/static/theme.js"></script>
<link rel="stylesheet" href="/static/app.css">
<link rel="icon" href="/static/icon.svg" type="image/svg+xml">
${demoScript}<script src="/static/app.js" defer></script>
</head>
<body>
${notice}<header class="top">
  <a class="brand" href="/"><span class="mark" aria-hidden="true"></span>${T.appName}<small>${T.brandNote}</small></a>
  <a class="search-trigger" href="/search">${icon("search")}<span>${T.searchPlaceholder}</span><kbd class="mod">Ctrl</kbd><kbd>K</kbd></a>
  <div class="top-end">${status}${langLink}<button type="button" class="iconbtn theme-toggle" aria-label="${T.toggleTheme}" title="${T.toggleTheme}">${icon("moon", " to-dark")}${icon("sun", " to-light")}</button></div>
</header>
<nav class="rail" aria-label="${T.appName}">${join(rail)}</nav>
<main class="main">${input.body}</main>
<div class="palette" hidden data-search-in="${T.searchIn("{}")}">
  <div class="palette-box" role="dialog" aria-modal="true" aria-label="${T.searchPlaceholder}">
    <form class="search-field" action="/search" role="search">${icon("search")}<input name="q" type="search" autocomplete="off" spellcheck="false" placeholder="${T.searchPlaceholder}" aria-label="${T.searchPlaceholder}"><kbd>Esc</kbd></form>
    <div class="palette-scope"><div class="tabs" role="tablist">${join(tabs)}</div><span class="scope-chip" hidden><em>${T.scopeChat}</em><span class="scope-name"></span><button type="button" class="scope-clear" aria-label="${T.searchEverywhere}" title="${T.searchEverywhere}">${icon("x")}</button></span></div>
    <div class="search-results" aria-live="polite" data-hint="${T.searchStart}"></div>
    <footer class="palette-keys"><span><kbd>↑</kbd><kbd>↓</kbd>${T.keySelect}</span><span><kbd>↵</kbd>${T.keyOpen}</span><span class="tab-key"><kbd>Tab</kbd>${T.keyTab}</span><span class="grow"></span><span><kbd>Esc</kbd>${T.keyClose}</span></footer>
  </div>
</div>
</body>
</html>`;
}
