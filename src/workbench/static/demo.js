// The online demo (scripts/online-demo.ts): the workbench's pages saved as
// files, with no server behind them. This script stands in for the server
// where a page would ask it something: it searches a prebuilt index, and it
// applies the query of a chat link (?m=, ?sub=, ?d=) to a page saved without
// one. It runs before app.js, and only on the demo.
"use strict";

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

// The stretch of text around the first matching term, with every term marked: snippet() in search.ts.
function snippet(text, terms, radius = 40) {
  const lower = text.toLowerCase();
  const needles = terms.map((term) => term.toLowerCase()).filter((term) => term !== "");
  const first = Math.min(...needles.map((term) => lower.indexOf(term)).filter((at) => at >= 0), text.length);
  const start = first === text.length ? 0 : Math.max(0, first - radius);
  const end = Math.min(text.length, (first === text.length ? 0 : first) + radius * 2);
  const window = text.slice(start, end).replace(/\s+/g, " ");
  const windowLower = window.toLowerCase();
  const marks = [];
  for (const term of needles) {
    for (let at = windowLower.indexOf(term); at >= 0; at = windowLower.indexOf(term, at + term.length)) marks.push([at, at + term.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  let out = start > 0 ? "…" : "";
  let cursor = 0;
  for (const [from, to] of marks) {
    if (from < cursor) continue;
    out += `${escapeHtml(window.slice(cursor, from))}<mark>${escapeHtml(window.slice(from, to))}</mark>`;
    cursor = to;
  }
  return out + escapeHtml(window.slice(cursor)) + (end < text.length ? "…" : "");
}

// searchResults() in server.ts over the index: every term a substring of the
// row, newest first; a section per plugin, or one plugin's hits a page at a time.
function searchResults(index, query, searchPath) {
  const terms = query.q.trim().split(/\s+/u).filter((term) => term !== "");
  if (terms.length === 0) return "";
  const needles = terms.map((term) => term.toLowerCase());
  const seen = new Set();
  const hits = index.hits.filter((hit) => {
    const key = `${hit.plugin}:${hit.ref}`;
    if (seen.has(key) || !hit.path.startsWith(query.within) || !needles.every((needle) => hit.text.toLowerCase().includes(needle))) return false;
    seen.add(key);
    return true;
  });
  const item = (hit) => hit.html.replace('<span class="hit-snippet"></span>', () => `<span class="hit-snippet">${snippet(hit.text, terms)}</span>`);
  const href = (plugin, before) => {
    const params = new URLSearchParams({ q: query.q, plugin });
    if (query.within) params.set("within", query.within);
    if (before) params.set("before", String(before));
    return escapeHtml(`${searchPath}?${params}`);
  };
  const empty = `<p class="empty">${escapeHtml(index.text.empty)}</p>`;
  if (query.plugin === "") {
    const sections = index.sections.flatMap((section) => {
      const mine = hits.filter((hit) => hit.plugin === section.plugin);
      if (mine.length === 0) return [];
      const more = mine.length > section.size ? `<a class="more" href="${href(section.plugin)}" data-plugin="${escapeHtml(section.plugin)}">${escapeHtml(index.text.section)}</a>` : "";
      return [`<section class="hit-group"><header class="group-head"><b>${escapeHtml(section.title)}</b>${more}</header><ol class="hits">${mine.slice(0, section.size).map(item).join("")}</ol></section>`];
    });
    return sections.length === 0 ? empty : sections.join("");
  }
  const mine = hits.filter((hit) => hit.plugin === query.plugin && !(query.before > 0 && hit.id >= query.before));
  const page = mine.slice(0, index.page);
  const last = page.at(-1);
  if (page.length === 0 && !(query.before > 0)) return empty;
  const more = mine.length > page.length && last !== undefined ? `<a class="more" href="${href(query.plugin, last.id)}" data-before="${last.id}">${escapeHtml(index.text.more)}</a>` : "";
  return `<ol class="hits">${page.map(item).join("")}</ol>${more}`;
}

const larkiveDemo = (globalThis.larkiveDemo = { searchResults });

if (typeof document !== "undefined") {
  const script = document.currentScript;
  // This language's root, e.g. /larkive/en/, and the site's, /larkive/.
  const base = new URL("../", script.src);
  const site = new URL("../", base);
  const searchPath = new URL("search/", base).pathname;
  let index;
  const loadIndex = () => (index ??= fetch(new URL("search/index.json", base)).then((response) => response.json()));
  const queryOf = (params) => ({ q: params.get("q") ?? "", plugin: params.get("plugin") ?? "", within: params.get("within") ?? "", before: Number(params.get("before")) || 0 });

  // app.js fetches its fragments through this. Search results come from the
  // index; everything else is a file.
  larkiveDemo.fetch = async (url, init) => {
    const target = new URL(url, location.href);
    if (target.pathname !== "/search/results") return fetch(url, init);
    const html = searchResults(await loadIndex(), queryOf(target.searchParams), searchPath);
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  };

  const params = new URLSearchParams(location.search);

  // The search page, saved without a query.
  const searchPage = document.querySelector(".search-page");
  if (searchPage) {
    const query = queryOf(params);
    searchPage.querySelector("input[name=q]").value = query.q;
    searchPage.querySelector("input[name=plugin]").value = query.plugin;
    for (const tab of searchPage.querySelectorAll(".tabs .tab")) {
      const url = new URL(tab.href);
      const active = (url.searchParams.get("plugin") ?? "") === query.plugin;
      url.searchParams.set("q", query.q);
      tab.href = url.href;
      tab.classList.toggle("active", active);
      if (active) tab.setAttribute("aria-current", "page");
      else tab.removeAttribute("aria-current");
    }
    const results = searchPage.querySelector(".search-results");
    if (query.q.trim()) {
      // The title the server would have sent for this query, keeping " · larkive".
      const pattern = searchPage.dataset.title;
      const suffix = / · .*$/.exec(document.title);
      if (pattern) document.title = pattern.replace("{}", query.q) + (suffix ? suffix[0] : "");
      loadIndex().then((loaded) => { results.innerHTML = searchResults(loaded, query, searchPath); });
    }
  }

  // A chat, saved whole and without a query: what the server would have
  // marked for app.js to scroll to. A thread reply is in the side panel,
  // which is open on the page saved for its thread, and the timeline
  // centers on the thread's root.
  const timeline = document.querySelector(".timeline[data-chat]");
  const target = params.has("m") ? document.getElementById(`m-${params.get("m")}`) : null;
  const day = params.has("m") ? null : /^(\d{4})-(\d{2})-(\d{2})$/.exec(params.get("d") ?? "");
  if (timeline && (target || day)) {
    for (const marked of document.querySelectorAll(".anchor")) marked.classList.remove("anchor");
    for (const key of ["anchor", "center", "day"]) delete timeline.dataset[key];
    if (target) {
      timeline.dataset.anchor = params.get("sub") ?? params.get("m");
      const root = timeline.contains(target) ? null : document.querySelector(".thread-link[aria-expanded=true]")?.closest("[data-id]");
      if (root) timeline.dataset.center = root.dataset.id;
    } else {
      // That day's midnight where the page was rendered, and its first message.
      const start = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3])) - Number(script.dataset.utcOffset) * 60_000;
      const first = [...timeline.querySelectorAll(":scope > .page > [data-t]")].find((message) => Number(message.dataset.t) >= start);
      if (first) timeline.dataset.day = first.dataset.id;
    }
  }

  // The language link goes to this page in the other language, query and all.
  document.addEventListener(
    "click",
    (event) => {
      const link = event.target.closest?.(".lang-toggle");
      if (!link) return;
      const other = new URL(link.href).pathname.slice(site.pathname.length).split("/")[0];
      link.href = new URL(`${other}/${location.pathname.slice(base.pathname.length)}${location.search}`, site).href;
    },
    true,
  );
}
