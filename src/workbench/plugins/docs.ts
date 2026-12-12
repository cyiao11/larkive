// Docs: exported Drive and Wiki documents by folder and title, the Markdown
// rendered inline and the original files one click away.
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { createLimiter } from "../../backup/pool.ts";
import { formatDateTime } from "../format.ts";
import { html, join as joinHtml, type Html } from "../html.ts";
import { fileVersion, READ_CONCURRENCY } from "../indexer.ts";
import { icon } from "../icons.ts";
import { emptyPane, listColumn } from "../list.ts";
import { markdownToText, renderMarkdown } from "../markdown.ts";
import { notFound, type HitView, type IndexContext, type Plugin, type Reply, type RequestContext, type SearchRow } from "../plugin.ts";
import { T } from "../text.ts";
import { arr, obj, str } from "./chats/content.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs(token TEXT PRIMARY KEY, source TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, dir TEXT NOT NULL, targets TEXT NOT NULL, time_ms INTEGER NOT NULL, file_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS docs_file ON docs(file_id);
CREATE TABLE IF NOT EXISTS doc_failures(path TEXT PRIMARY KEY, token TEXT NOT NULL, format TEXT NOT NULL, code INTEGER, message TEXT NOT NULL, file_id INTEGER NOT NULL);
`;

const ICON = icon("doc");

const INDEX = "docs/index.jsonl";
const FAILURES = "docs/failures.jsonl";

interface DocEntry {
  readonly token: string;
  readonly source: string;
  readonly type: string;
  readonly title: string;
  readonly dir: string;
  readonly targets: readonly string[];
  readonly timeMs: number;
}

// Seconds-as-string timestamps: Wiki obj_edit_time, Drive modified_time.
function entryOf(line: string): DocEntry | undefined {
  try {
    const item = obj(JSON.parse(line));
    const raw = obj(item.raw);
    const seconds = Number(raw.obj_edit_time ?? raw.modified_time ?? raw.obj_create_time ?? raw.created_time);
    const token = str(item.token);
    if (token === "") return undefined;
    return {
      token,
      source: str(item.source),
      type: str(item.type),
      title: str(item.title) || str(item.base) || token,
      dir: str(item.dir),
      targets: arr(item.targets).map(str).filter(Boolean),
      timeMs: Number.isFinite(seconds) ? seconds * 1000 : 0,
    };
  } catch {
    return undefined;
  }
}

async function index(ctx: IndexContext): Promise<void> {
  const { db, root } = ctx;
  const failures = await stat(join(root, FAILURES)).catch(() => undefined);
  if (failures !== undefined && ctx.changed(FAILURES, fileVersion(failures))) {
    const text = await readFile(join(root, FAILURES), "utf8");
    const insert = db.prepare("INSERT OR REPLACE INTO doc_failures(path, token, format, code, message, file_id) VALUES (?, ?, ?, ?, ?, ?)");
    ctx.replace(FAILURES, fileVersion(failures), (fileId) => {
      for (const line of text.split("\n")) {
        try {
          const item = obj(JSON.parse(line));
          const error = obj(item.error);
          if (str(item.path) !== "") insert.run(str(item.path), str(item.token), str(item.format), typeof error.code === "number" ? error.code : null, str(error.message), fileId);
        } catch {
          continue;
        }
      }
    });
  }
  const info = await stat(join(root, INDEX)).catch(() => undefined);
  if (info === undefined) return;
  const entries = (await readFile(join(root, INDEX), "utf8")).split("\n").flatMap((line) => entryOf(line) ?? []);
  if (ctx.changed(INDEX, fileVersion(info))) {
    const insert = db.prepare("INSERT OR REPLACE INTO docs(token, source, type, title, dir, targets, time_ms, file_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    ctx.replace(INDEX, fileVersion(info), (fileId) => {
      for (const entry of entries) insert.run(entry.token, entry.source, entry.type, entry.title, entry.dir, JSON.stringify(entry.targets), entry.timeMs, fileId);
    });
  }
  // Each exported Markdown file is searchable as one row.
  const limit = createLimiter(READ_CONCURRENCY);
  await Promise.all(
    entries.flatMap((entry) =>
      entry.targets
        .filter((target) => target.endsWith(".md"))
        .map((target) =>
          limit(async () => {
            const md = await stat(join(root, target)).catch(() => undefined);
            if (md === undefined || !md.isFile() || !ctx.changed(target, fileVersion(md))) return;
            try {
              const text = markdownToText(await readFile(join(root, target), "utf8"));
              ctx.replace(target, fileVersion(md), (fileId) => ctx.addHit(fileId, entry.token, entry.timeMs, `${entry.title}\n${text}`));
            } catch (error) {
              ctx.warn(`${target}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }),
        ),
    ),
  );
}

const rowOf = (row: Readonly<Record<string, unknown>>): DocEntry => ({
  token: str(row.token),
  source: str(row.source),
  type: str(row.type),
  title: str(row.title),
  dir: str(row.dir),
  targets: arr(JSON.parse(str(row.targets))).map(str),
  timeMs: Number(row.time_ms),
});

const allDocs = (ctx: RequestContext): DocEntry[] =>
  ctx.db.prepare("SELECT * FROM docs WHERE type != 'folder' ORDER BY dir, title").all().map(rowOf);

interface Folder {
  readonly name: string;
  readonly folders: Map<string, Folder>;
  readonly docs: DocEntry[];
}

const rootLabel = (part: string): string => ({ drive: T.drive, wiki: T.wiki })[part] ?? part;

// "drive/a/b" -> "我的空间 / a / b".
const dirLabel = (dir: string): string =>
  dir
    .split("/")
    .filter(Boolean)
    .map((part, i) => (i === 0 ? rootLabel(part) : part))
    .join(" / ");

// "drive/a/b" and "wiki/space/x" become a tree under 我的空间 and 知识库.
function tree(docs: readonly DocEntry[]): Folder {
  const root: Folder = { name: "", folders: new Map(), docs: [] };
  for (const doc of docs) {
    const parts = doc.dir.split("/").filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const name = i === 0 ? rootLabel(part) : part;
      const next = node.folders.get(name) ?? { name, folders: new Map(), docs: [] };
      node.folders.set(name, next);
      node = next;
    });
    node.docs.push(doc);
  }
  return root;
}

const hasDocs = (folder: Folder): boolean => folder.docs.length > 0 || [...folder.folders.values()].some(hasDocs);

function renderFolder(folder: Folder, active: string | undefined, depth: number): Html {
  const contains = (f: Folder): boolean => f.docs.some((d) => d.token === active) || [...f.folders.values()].some(contains);
  // Open the way down to the first document, so a visitor sees documents
  // without clicking. One path per branch, never every folder: an archive with
  // hundreds of them still opens as a list of folders.
  const toFirstDoc = folder.docs.length > 0 ? undefined : [...folder.folders.values()].find(hasDocs);
  const docs = folder.docs.map(
    (doc) =>
      html`<a class="doc-item${doc.token === active ? " active" : ""}" href="/docs/${doc.token}" data-name="${doc.title.toLowerCase()}"${doc.token === active ? html` aria-current="page"` : ""}>${icon("doc")}<span class="item-title">${doc.title}</span>${doc.targets.length === 0 ? html`<span class="tag">${T.notExported}</span>` : ""}</a>`,
  );
  const folders = [...folder.folders.values()].map(
    (child) =>
      html`<details class="folder"${depth < 1 || child === toFirstDoc || contains(child) ? " open" : ""}><summary>${icon("chevron", " chev")}<span>${child.name}</span></summary>${renderFolder(child, active, depth + 1)}</details>`,
  );
  return html`${joinHtml(folders)}${joinHtml(docs)}`;
}

function list(ctx: RequestContext, active: string | undefined): Html {
  const docs = allDocs(ctx);
  return listColumn(T.docs, T.docsTotal(docs.length), T.docsFilter, renderFolder(tree(docs), active, 0));
}

const PREVIEW: Readonly<Record<string, "frame" | "image" | "audio" | "video">> = {
  ".pdf": "frame",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".m4a": "audio",
  ".mp3": "audio",
  ".wav": "audio",
  ".mp4": "video",
  ".mov": "video",
};

async function page(ctx: RequestContext, token: string): Promise<Reply> {
  const row = ctx.db.prepare("SELECT * FROM docs WHERE token = ?").get(token);
  if (row === undefined) return notFound;
  const doc = rowOf(row);
  const fileUrl = (i: number): string => `/docs/${doc.token}/file/${i}`;
  // Exports are listed before they exist; only what is on disk opens.
  const present = await Promise.all(
    doc.targets.map(async (t) => {
      const info = await stat(join(ctx.root, t)).catch(() => undefined);
      return info?.isFile() === true && info.size > 0;
    }),
  );
  const failure = ctx.db.prepare("SELECT code, message FROM doc_failures WHERE path = ?");
  const label = (target: string): string => extname(target).slice(1).toUpperCase() || T.file;
  const actions = doc.targets.flatMap((target, i) => (present[i] === true ? [html`<a class="btn" href="${fileUrl(i)}" target="_blank">${icon("open")}${T.openOriginal(label(target))}</a>`] : []));
  const missing = doc.targets.flatMap((target, i) => {
    if (present[i] === true) return [];
    const why = failure.get(target);
    return [html`<span class="missing">${T.notExportedFormat(label(target))}${why === undefined ? "" : html`<small>${T.reason(why.code === null ? null : Number(why.code), str(why.message))}</small>`}</span>`];
  });
  const mdIndex = doc.targets.findIndex((t, i) => t.endsWith(".md") && present[i] === true);
  const previewIndex = doc.targets.findIndex((t, i) => PREVIEW[extname(t).toLowerCase()] !== undefined && present[i] === true);
  let body: Html;
  if (mdIndex >= 0) {
    const md = await readFile(join(ctx.root, doc.targets[mdIndex] ?? ""), "utf8").catch(() => undefined);
    body = md === undefined ? html`<p class="empty">${T.notFound}</p>` : html`<div class="pane-body"><article class="doc-body md">${renderMarkdown(md)}</article></div>`;
  } else if (previewIndex >= 0) {
    const kind = PREVIEW[extname(doc.targets[previewIndex] ?? "").toLowerCase()];
    const src = fileUrl(previewIndex);
    body =
      kind === "frame"
        ? html`<iframe class="doc-frame" src="${src}" title="${doc.title}"></iframe>`
        : kind === "image"
          ? html`<div class="pane-body"><div class="doc-body"><img src="${src}" alt="${doc.title}"></div></div>`
          : kind === "audio"
            ? html`<div class="pane-body"><div class="doc-body"><audio controls src="${src}"></audio></div></div>`
            : html`<div class="pane-body"><div class="doc-body"><video controls src="${src}"></video></div></div>`;
  } else {
    body = html`<div class="empty-state">${icon("doc")}<p>${!present.includes(true) ? T.notExportedLong(doc.type) : T.noPreview}</p></div>`;
  }
  const meta = [dirLabel(doc.dir), doc.timeMs > 0 ? T.editedAt(formatDateTime(doc.timeMs)) : ""].filter(Boolean);
  return {
    kind: "page",
    title: doc.title,
    nav: "docs",
    body: html`<div class="split">${list(ctx, doc.token)}<section class="pane"><header class="pane-head"><h1>${doc.title}</h1><div class="meta">${joinHtml(meta.map((m) => html`<span>${m}</span>`))}</div>${joinHtml(actions)}</header>${missing.length === 0 ? "" : html`<div class="doc-missing">${joinHtml(missing)}</div>`}${body}</section></div>`,
  };
}

function hit(row: SearchRow, ctx: RequestContext): HitView | undefined {
  const found = ctx.db.prepare("SELECT * FROM docs WHERE token = ?").get(row.ref);
  if (found === undefined) return undefined;
  const doc = rowOf(found);
  return { href: `/docs/${doc.token}`, title: doc.title, meta: dirLabel(doc.dir), timeMs: doc.timeMs };
}

function coverage(ctx: RequestContext): Html {
  const rows = ctx.db.prepare("SELECT type, targets FROM docs WHERE type != 'folder'").all();
  const markdown = rows.filter((r) => str(r.targets).includes('.md"')).length;
  const failures = ctx.db
    .prepare(
      "SELECT f.format, f.code, f.message, count(*) AS n, group_concat(coalesce(d.title, f.path), ?) AS titles FROM doc_failures f LEFT JOIN docs d ON d.token = f.token GROUP BY f.format, f.code, f.message ORDER BY n DESC",
    )
    .all(T.listSep);
  const table = failures.map(
    (f) =>
      html`<tr><td>${str(f.format)}</td><td>${T.reason(f.code === null ? null : Number(f.code), str(f.message))}<details><summary>${T.showItems}</summary><small>${str(f.titles)}</small></details></td><td class="num">${Number(f.n)}</td></tr>`,
  );
  return html`<h2>${T.docs}</h2>
<div class="stats"><div class="stat"><b>${rows.length}</b><span>${T.docs}</span></div><div class="stat"><b>${markdown}</b><span>${T.searchableDocs}</span></div><div class="stat"><b>${failures.reduce((n, f) => n + Number(f.n), 0)}</b><span>${T.docFailures}</span></div></div>
${table.length === 0 ? "" : html`<table class="table"><thead><tr><th>${T.format}</th><th>${T.reasonLabel}</th><th class="num">${T.count}</th></tr></thead><tbody>${joinHtml(table)}</tbody></table>`}`;
}

export const docsPlugin: Plugin = {
  id: "docs",
  get title() {
    return T.docs;
  },
  nav: ICON,
  schema: SCHEMA,
  tables: ["docs", "doc_failures"],
  index,
  hit,
  coverage,
  routes: [
    { path: "/docs", handle: (ctx) => ({ kind: "page", title: T.docs, nav: "docs", body: html`<div class="split home">${list(ctx, undefined)}${emptyPane("doc", T.docsPick)}</div>` }) },
    { path: "/docs/:token", handle: (ctx, params) => page(ctx, params.token ?? "") },
    {
      path: "/docs/:token/file/:n",
      handle: (ctx, params) => {
        const row = ctx.db.prepare("SELECT * FROM docs WHERE token = ?").get(params.token ?? "");
        const target = row === undefined ? undefined : rowOf(row).targets[Number(params.n)];
        return target === undefined ? notFound : { kind: "file", path: target };
      },
    },
  ],
};
