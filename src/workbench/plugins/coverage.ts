// Coverage: what is in the archive and what could not be fetched. Each
// plugin contributes its own section; this page adds the latest backup run
// and the reports backup wrote to reports/.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { listDir } from "../../archive/fs.ts";
import { readManifest } from "../../archive/manifest.ts";
import { formatDateTime, formatDuration } from "../format.ts";
import { html, join as joinHtml, type Html } from "../html.ts";
import { icon } from "../icons.ts";
import { notFound, type Plugin, type RequestContext } from "../plugin.ts";
import { T } from "../text.ts";
import { arr, obj, str } from "./chats/content.ts";

const ICON = icon("shield");

const REPORT_ROWS = 100;

// RFC 4180: quoted fields may hold commas, quotes ("") and newlines.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += char;
  }
  if (field !== "" || row.length > 0) rows.push([...row, field]);
  return rows.filter((r) => r.some((cell) => cell !== ""));
}

async function lastRun(root: string): Promise<Html> {
  const runs = (await listDir(join(root, "runs"))).filter((name) => name.endsWith(".json"));
  const latest = runs.at(-1);
  if (latest === undefined) return html``;
  try {
    const run = obj(JSON.parse(await readFile(join(root, "runs", latest), "utf8")));
    const finished = Date.parse(str(run.finished_at));
    const status = str(run.status);
    const skipped = arr(run.skipped).map((step) => T.skippedStep(`${str(obj(step).module)}/${str(obj(step).step)}`, arr(obj(step).missing_scopes).map(str)));
    return html`<div class="meta lede"><span>${T.lastRun(Number.isFinite(finished) ? formatDateTime(finished) : latest)}</span><span class="${status === "completed" ? "" : "bad"}">${T.runStatus(status)}</span><span>${T.took(formatDuration(Number(run.duration_ms) || 0))}</span></div>${skipped.length === 0 ? "" : html`<p class="lede bad">${T.skippedSteps(skipped.join(T.semicolon))}</p>`}`;
  } catch {
    return html``;
  }
}

async function reports(root: string): Promise<Html> {
  const names = (await listDir(join(root, "reports"))).filter((name) => name.endsWith(".csv"));
  const sections = await Promise.all(
    names.map(async (name) => {
      const rows = parseCsv(await readFile(join(root, "reports", name), "utf8"));
      const [head = [], ...body] = rows;
      return html`<details class="report"><summary>${icon("chevron", " chev")}<b>${name}</b><span>${T.rows(body.length)}</span></summary><p><a href="/coverage/reports/${encodeURIComponent(name)}">${T.downloadCsv}</a></p><div class="pane-body"><table class="table"><thead><tr>${joinHtml(head.map((cell) => html`<th>${cell}</th>`))}</tr></thead><tbody>${joinHtml(
        body.slice(0, REPORT_ROWS).map((row) => html`<tr>${joinHtml(row.map((cell) => html`<td>${cell}</td>`))}</tr>`),
      )}</tbody></table>${body.length > REPORT_ROWS ? html`<p class="lede">${T.moreRows(body.length - REPORT_ROWS)}</p>` : ""}</div></details>`;
    }),
  );
  return names.length === 0 ? html`` : html`<h2>${T.reports}</h2><p class="lede">${T.reportsLede}</p>${joinHtml(sections)}`;
}

// Built once per server: it reads runs/ and reports/ from the archive, which
// can take a second on a synced folder, and the index does not change while
// the server runs either.
const pages = new Map<string, Promise<Html>>();

async function build(ctx: RequestContext): Promise<Html> {
  const manifest = await readManifest(ctx.root).catch(() => undefined);
  const created = Date.parse(manifest?.created_at ?? "");
  const sections = ctx.plugins.flatMap((plugin) => (plugin.coverage === undefined ? [] : [plugin.coverage(ctx)]));
  return html`<div class="coverage"><header class="coverage-head"><h1>${T.coverage}</h1>${Number.isFinite(created) ? html`<p class="lede">${T.archiveSince(formatDateTime(created))}</p>` : ""}${await lastRun(ctx.root)}</header>${joinHtml(sections)}${await reports(ctx.root)}</div>`;
}

function page(ctx: RequestContext): Promise<Html> {
  const key = [ctx.root, ...ctx.plugins.map((plugin) => plugin.id)].join("\n");
  const cached = pages.get(key) ?? build(ctx);
  pages.set(key, cached);
  return cached;
}

export const coveragePlugin: Plugin = {
  id: "coverage",
  get title() {
    return T.coverageNav;
  },
  nav: ICON,
  routes: [
    { path: "/coverage", handle: async (ctx) => ({ kind: "page", title: T.coverage, nav: "coverage", body: html`<section class="pane"><div class="pane-body">${await page(ctx)}</div></section>` }) },
    {
      path: "/coverage/reports/:name",
      handle: async (ctx, params) => {
        const name = params.name ?? "";
        return (await listDir(join(ctx.root, "reports"))).includes(name) && name.endsWith(".csv") ? { kind: "file", path: `reports/${name}`, download: name } : notFound;
      },
    },
  ],
};
