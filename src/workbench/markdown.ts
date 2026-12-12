// Markdown reader for exported Feishu docs and Minutes summaries. One parse
// builds a block tree; renderMarkdown and markdownToText walk the same tree.
// Archive text only ever reaches the output through html``, so it is escaped,
// and nothing rendered here makes the browser fetch a remote URL.

import { html, join, type Fragment, type Html } from "./html.ts";
import { T } from "./text.ts";

export type MarkdownOptions = { readonly resolveImage?: (src: string) => string | undefined };

type Attrs = Readonly<Record<string, string>>;

const BLOCK_TAGS = ["readonly-block", "callout", "grid", "column", "figure", "cite", "title", "table", "colgroup", "col", "thead", "tbody", "tr", "th", "td"] as const;
type BlockTag = (typeof BLOCK_TAGS)[number];
// <title> becomes a heading, so it never survives as a tag block.
type ContainerTag = Exclude<BlockTag, "title">;

type Block =
  | { readonly kind: "heading"; readonly level: number; readonly text: string; readonly title: boolean }
  | { readonly kind: "paragraph"; readonly text: string }
  | { readonly kind: "code"; readonly lang: string; readonly text: string }
  | { readonly kind: "rule" }
  | { readonly kind: "quote"; readonly children: readonly Block[] }
  | { readonly kind: "list"; readonly ordered: boolean; readonly start: number; readonly items: readonly Item[] }
  | { readonly kind: "table"; readonly aligns: readonly Align[]; readonly head: readonly string[]; readonly rows: readonly string[][] }
  | { readonly kind: "tag"; readonly name: ContainerTag; readonly attrs: Attrs; readonly children: readonly Block[] };

type Item = { readonly task: "open" | "done" | undefined; readonly children: readonly Block[] };
type Align = "left" | "center" | "right" | undefined;

type Inline =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "strong" | "em" | "del"; readonly children: readonly Inline[] }
  // href is undefined when the URL was not allowed: the text stays, the link goes.
  | { readonly kind: "link"; readonly href: string | undefined; readonly children: readonly Inline[] }
  | { readonly kind: "image"; readonly src: string; readonly alt: string }
  | { readonly kind: "br" }
  | { readonly kind: "sheet" }
  | { readonly kind: "attachment"; readonly name: string; readonly size: string }
  | { readonly kind: "missingImage"; readonly alt: string };

// Deeper nesting renders as plain text, which keeps work linear and the stack shallow.
const MAX_DEPTH = 32;

export function renderMarkdown(md: string, options: MarkdownOptions = {}): Html {
  return renderBlocks(parse(md), { resolveImage: options.resolveImage, ids: { used: new Set(), next: new Map() } });
}

export function markdownToText(md: string): string {
  return blocksText(parse(md));
}

// ---------------------------------------------------------------- blocks

const parse = (md: string): Block[] =>
  parseBlocks(
    md.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/^\t+/, (tabs) => "    ".repeat(tabs.length))),
    0,
  );

const FENCE = /^( *)(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+)?\s*$/;
const QUOTE = /^ *> ?(.*)$/;
const RULE = /^ *([-*_])(?: *\1){2,} *$/;
const LIST = /^( *)([-*+]|(\d{1,9})[.)])(?: +(.*))?$/;
const TASK = /^\[([ xX])\](?: +|$)/;
const TABLE_DELIM = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const ATTRS_SRC = String.raw`((?:\s+[\w-]+(?:\s*=\s*(?:"[^"<>]*"|'[^'<>]*'|[^\s"'<>/=]+))?)*)\s*(\/?)>`;
const OPEN_TAG = new RegExp(String.raw`^\s*<(${BLOCK_TAGS.join("|")})(?=[\s/>])${ATTRS_SRC}`);
const CLOSE_SEARCH = new Map(
  BLOCK_TAGS.map((name) => [name, new RegExp(String.raw`<(\/?)${name}(?=[\s/>])(?:[^<>"']|"[^"<>]*"|'[^'<>]*')*>`, "g")]),
);

const indentOf = (line: string): number => line.length - line.trimStart().length;
const isBlank = (line: string | undefined): boolean => line === undefined || line.trim() === "";
const isTableStart = (lines: readonly string[], i: number): boolean =>
  (lines[i] ?? "").includes("|") && (lines[i + 1] ?? "").includes("|") && TABLE_DELIM.test(lines[i + 1] ?? "");

const MAY_START_BLOCK = /^\s*[-`~#>*_+\d<]/;
const startsBlock = (lines: readonly string[], i: number): boolean => {
  const line = lines[i] ?? "";
  if (!MAY_START_BLOCK.test(line)) return isTableStart(lines, i);
  return FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || RULE.test(line) || LIST.test(line) || OPEN_TAG.test(line) || isTableStart(lines, i);
};

// lines is owned by the parser: takeTag writes the text after a closing tag
// back into it so the rest of that line parses as the next block.
function parseBlocks(lines: string[], depth: number): Block[] {
  if (depth > MAX_DEPTH) return [{ kind: "paragraph", text: lines.join("\n").trim() }];
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (isBlank(line)) {
      i++;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const [, pad = "", marks = "", lang = ""] = fence;
      const close = new RegExp(String.raw`^ *${marks[0]}{${marks.length},} *$`);
      const body: string[] = [];
      i++;
      while (i < lines.length && !close.test(lines[i] ?? "")) body.push((lines[i++] ?? "").replace(new RegExp(`^ {0,${pad.length}}`), ""));
      i++;
      blocks.push({ kind: "code", lang, text: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "", title: false });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (let m; i < lines.length && (m = QUOTE.exec(lines[i] ?? "")); i++) body.push(m[1] ?? "");
      blocks.push({ kind: "quote", children: parseBlocks(body, depth + 1) });
      continue;
    }

    const tag = OPEN_TAG.exec(line);
    if (tag) {
      const name = tag[1] as BlockTag;
      const attrs = parseAttrs(tag[2] ?? "");
      const rest = line.slice(tag[0].length);
      let inner: string[] = [];
      if (tag[3] === "/" || name === "col") {
        if (rest.trim()) lines[i] = rest;
        else i++;
      } else ({ inner, next: i } = takeTag(lines, i, name, rest));
      blocks.push(
        name === "title"
          ? { kind: "heading", level: 1, text: inner.join(" ").trim(), title: true }
          : { kind: "tag", name, attrs, children: parseBlocks(inner, depth + 1) },
      );
      continue;
    }

    if (LIST.test(line)) {
      i = parseList(lines, i, depth, blocks);
      continue;
    }

    if (isTableStart(lines, i)) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1] ?? "").map((cell): Align =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : undefined,
      );
      const rows: string[][] = [];
      for (i += 2; i < lines.length && !isBlank(lines[i]) && (lines[i] ?? "").includes("|"); i++) {
        const cells = splitRow(lines[i] ?? "");
        rows.push(head.map((_, c) => cells[c] ?? ""));
      }
      blocks.push({ kind: "table", aligns, head, rows });
      continue;
    }

    const para = [line.trim()];
    for (i++; i < lines.length && !isBlank(lines[i]) && !startsBlock(lines, i); i++) para.push((lines[i] ?? "").trim());
    blocks.push({ kind: "paragraph", text: para.join("\n") });
  }
  return blocks;
}

// Collects the content of a container tag up to its matching close tag,
// counting nested tags of the same name. An unclosed tag runs to the end.
function takeTag(lines: string[], start: number, name: BlockTag, afterOpen: string): { inner: string[]; next: number } {
  const search = CLOSE_SEARCH.get(name);
  const inner: string[] = [];
  let depth = 1;
  for (let i = start, text = afterOpen; i < lines.length; text = lines[++i] ?? "") {
    if (search) {
      search.lastIndex = 0;
      for (let m; (m = search.exec(text)); ) {
        if (m[1]) depth--;
        else if (!m[0].endsWith("/>")) depth++;
        if (depth === 0) {
          inner.push(text.slice(0, m.index));
          const rest = text.slice(m.index + m[0].length);
          if (rest.trim()) {
            lines[i] = rest;
            return { inner, next: i };
          }
          return { inner, next: i + 1 };
        }
      }
    }
    inner.push(text);
  }
  return { inner, next: lines.length };
}

function parseList(lines: string[], i: number, depth: number, blocks: Block[]): number {
  const first = LIST.exec(lines[i] ?? "");
  const base = first?.[1]?.length ?? 0;
  const ordered = first?.[3] !== undefined;
  const items: Item[] = [];
  for (;;) {
    const m = LIST.exec(lines[i] ?? "") ?? [];
    let j = i + 1;
    const children: string[] = [];
    while (j < lines.length) {
      if (isBlank(lines[j])) {
        let k = j;
        while (k < lines.length && isBlank(lines[k])) k++;
        if (k === lines.length || indentOf(lines[k] ?? "") <= base) break;
        for (; j < k; j++) children.push("");
        continue;
      }
      if (indentOf(lines[j] ?? "") <= base) break;
      children.push(lines[j++] ?? "");
    }
    const dedent = children.reduce((min, c) => (c.trim() ? Math.min(min, indentOf(c)) : min), Infinity);
    let text = m[4] ?? "";
    const task = TASK.exec(text);
    if (task) text = text.slice(task[0].length);
    items.push({
      task: task ? (task[1] === " " ? "open" : "done") : undefined,
      children: parseBlocks([text, ...children.map((c) => c.slice(dedent))], depth + 1),
    });
    // Blank lines between two items of one list keep the list going.
    let k = j;
    while (k < lines.length && isBlank(lines[k])) k++;
    const next = LIST.exec(lines[k] ?? "");
    if (!next || (next[3] !== undefined) !== ordered) {
      blocks.push({ kind: "list", ordered, start: Number(first?.[3] ?? 1), items });
      return j;
    }
    i = k;
  }
}

const splitRow = (row: string): string[] =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replace(/\\\|/g, "|"));

function parseAttrs(source: string): Attrs {
  const attrs: Record<string, string> = {};
  for (const m of source.matchAll(/([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>/=]+)))?/g)) {
    attrs[(m[1] ?? "").toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return attrs;
}

// ---------------------------------------------------------------- inline

type Match = { readonly node: Inline; readonly end: number } | undefined;

// Per-call scan state. A closer search that failed from position p fails from
// every later position too, so remembering it keeps unmatched markers linear.
type Scan = { readonly failed: Map<string, number>; nextBracket: number };

const PUNCT = /[!-/:-@[-`{-~]/;
const CLOSERS: Readonly<Record<"**" | "*" | "~~", RegExp>> = {
  "**": /(?<=\S)\*\*(?!\*)/g,
  "*": /(?<=[^\s*])\*(?!\*)/g,
  "~~": /(?<=\S)~~/g,
};
const KIND = { "**": "strong", "*": "em", "~~": "del" } as const;
const DEST = /\(\s*(<[^<>\n]*>|(?:[^\s()]|\([^\s()]{0,512}\)){0,4096})(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/y;
const ANGLE_LINK = /<((?:https?:\/\/|mailto:)[^\s<>]+)>/y;
const INLINE_TAG = new RegExp(String.raw`<(br|img|sheet|source)(?=[\s/>])${ATTRS_SRC}`, "y");
const SPECIAL = /[\\\n`*~![<]/g;
const BARE_URL = /https?:\/\/[^\s<>"'\u3000-\u303f\uff01-\uff60]+/g;

function parseInline(s: string, links: boolean): Inline[] {
  const out: Inline[] = [];
  const scan: Scan = { failed: new Map(), nextBracket: -1 };
  let text = 0;
  for (let i = 0; ; ) {
    SPECIAL.lastIndex = i;
    const next = SPECIAL.exec(s);
    if (!next) break;
    i = next.index;
    const match = inlineAt(s, i, links, scan);
    if (match) {
      pushText(out, s.slice(text, i), links);
      out.push(match.node);
      i = text = match.end;
    } else i++;
  }
  pushText(out, s.slice(text), links);
  return out;
}

function inlineAt(s: string, i: number, links: boolean, scan: Scan): Match {
  switch (s[i]) {
    case "\\":
      return PUNCT.test(s[i + 1] ?? "") ? { node: { kind: "text", text: s[i + 1] ?? "" }, end: i + 2 } : undefined;
    case "\n":
      return { node: { kind: "br" }, end: i + 1 };
    case "`":
      return codeSpan(s, i, scan);
    case "*":
      return delimited(s, i, s[i + 1] === "*" ? "**" : "*", links, scan);
    case "~":
      return s[i + 1] === "~" ? delimited(s, i, "~~", links, scan) : undefined;
    case "!":
      return s[i + 1] === "[" ? bracketed(s, i + 1, true, scan) : undefined;
    case "[":
      return links ? bracketed(s, i, false, scan) : undefined;
    case "<":
      return angle(s, i, links);
    default:
      return undefined;
  }
}

function codeSpan(s: string, i: number, scan: Scan): Match {
  let n = 1;
  while (s[i + n] === "`") n++;
  const key = "`".repeat(n);
  const runs = /`+/g;
  runs.lastIndex = i + n;
  if (i < (scan.failed.get(key) ?? Infinity)) {
    for (let m; (m = runs.exec(s)); ) {
      if (m[0].length !== n) continue;
      let code = s.slice(i + n, m.index).replace(/\n/g, " ");
      if (/^ .*[^ ].* $/.test(code)) code = code.slice(1, -1);
      return { node: { kind: "code", text: code }, end: m.index + n };
    }
    scan.failed.set(key, i);
  }
  return { node: { kind: "text", text: key }, end: i + n };
}

function delimited(s: string, i: number, delim: "**" | "*" | "~~", links: boolean, scan: Scan): Match {
  const from = i + delim.length;
  if (!/\S/.test(s[from] ?? "") || i >= (scan.failed.get(delim) ?? Infinity)) return undefined;
  const closer = CLOSERS[delim];
  closer.lastIndex = from + 1;
  const m = closer.exec(s);
  if (!m) {
    scan.failed.set(delim, i);
    return undefined;
  }
  return { node: { kind: KIND[delim], children: parseInline(s.slice(from, m.index), links) }, end: m.index + delim.length };
}

// [text](url) or, when image is set, ![alt](src) with `open` at the "[".
// Link text cannot contain "]", which keeps the bracket search linear.
function bracketed(s: string, open: number, image: boolean, scan: Scan): Match {
  if (scan.nextBracket <= open) {
    const close = s.indexOf("]", open + 1);
    scan.nextBracket = close === -1 ? s.length : close;
  }
  const close = scan.nextBracket;
  if (s[close + 1] !== "(") return undefined;
  DEST.lastIndex = close + 1;
  const dest = DEST.exec(s);
  if (!dest) return undefined;
  const url = decodeEntities((dest[1] ?? "").replace(/^<|>$/g, ""));
  const label = s.slice(open + 1, close);
  const end = DEST.lastIndex;
  if (image) return { node: { kind: "image", src: url, alt: inlineText(parseInline(label, false)) }, end };
  const href = classifyUrl(url) === "unsafe" || !cleanUrl(url) ? undefined : cleanUrl(url);
  return { node: { kind: "link", href, children: parseInline(label || url, false) }, end };
}

function angle(s: string, i: number, links: boolean): Match {
  ANGLE_LINK.lastIndex = i;
  const auto = links ? ANGLE_LINK.exec(s) : null;
  if (auto) {
    const url = decodeEntities(auto[1] ?? "");
    return { node: { kind: "link", href: url, children: [{ kind: "text", text: url }] }, end: ANGLE_LINK.lastIndex };
  }
  INLINE_TAG.lastIndex = i;
  const tag = INLINE_TAG.exec(s);
  if (!tag) return undefined;
  const attrs = parseAttrs(tag[2] ?? "");
  const end = INLINE_TAG.lastIndex;
  switch (tag[1]) {
    case "br":
      return { node: { kind: "br" }, end };
    case "sheet":
      return { node: { kind: "sheet" }, end };
    case "source":
      return { node: { kind: "attachment", name: attrs.name ?? "", size: formatSize(attrs.size ?? "") }, end };
    default:
      return { node: { kind: "missingImage", alt: attrs.alt ?? attrs.name ?? "" }, end };
  }
}

function pushText(out: Inline[], source: string, links: boolean): void {
  if (!source) return;
  const text = decodeEntities(source);
  if (!links || !text.includes("http")) {
    out.push({ kind: "text", text });
    return;
  }
  let last = 0;
  for (const m of text.matchAll(BARE_URL)) {
    let url = m[0].replace(/[.,;:!?]+$/, "");
    if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    out.push({ kind: "link", href: url, children: [{ kind: "text", text: url }] });
    last = m.index + url.length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
}

const NAMED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

const decodeEntities = (text: string): string =>
  text.includes("&")
    ? text.replace(/&(#\d{1,7}|#x[\da-f]{1,6}|amp|lt|gt|quot|apos|nbsp);/gi, (whole, ref: string) => {
        if (ref[0] !== "#") return NAMED[ref.toLowerCase()] ?? whole;
        const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
      })
    : text;

function formatSize(size: string): string {
  if (!/^\d+$/.test(size)) return size;
  let n = Number(size);
  for (const unit of ["B", "KB", "MB", "GB"]) {
    if (n < 1024 || unit === "GB") return unit === "B" ? `${n} B` : `${n.toFixed(1)} ${unit}`;
    n /= 1024;
  }
  return size;
}

// ---------------------------------------------------------------- URLs

type UrlKind = "remote" | "mailto" | "relative" | "unsafe";

// Browsers drop tabs and newlines anywhere in a URL and leading control
// characters, so the scheme is judged on the string they will actually use.
const cleanUrl = (url: string): string => url.replace(/[\t\n\r]/g, "").replace(/^[\0-\x20]+|[\0-\x20]+$/g, "");

function classifyUrl(url: string): UrlKind {
  const clean = cleanUrl(url);
  if (/^[\\/]{2}/.test(clean)) return "remote";
  const scheme = /^([a-z][a-z\d+.-]*):/i.exec(clean)?.[1]?.toLowerCase();
  if (scheme === undefined) return "relative";
  if (scheme === "http" || scheme === "https") return "remote";
  return scheme === "mailto" ? "mailto" : "unsafe";
}

// ---------------------------------------------------------------- HTML

// used holds every id handed out; next is the suffix to try first per slug,
// so a heading repeated n times costs O(n), not O(n^2).
type Ids = { readonly used: Set<string>; readonly next: Map<string, number> };
type Ctx = { readonly resolveImage: MarkdownOptions["resolveImage"]; readonly ids: Ids };

const renderBlocks = (blocks: readonly Block[], ctx: Ctx): Html => join(blocks.map((block) => renderBlock(block, ctx)));

// List items and table cells show a leading paragraph without its <p>.
const renderTight = (blocks: readonly Block[], ctx: Ctx): Html => {
  const [first, ...rest] = blocks;
  return first?.kind === "paragraph" ? join([renderInline(first.text, ctx), renderBlocks(rest, ctx)]) : renderBlocks(blocks, ctx);
};

function renderBlock(block: Block, ctx: Ctx): Html {
  switch (block.kind) {
    case "heading": {
      const nodes = parseInline(block.text, true);
      const id = uniqueId(inlineText(nodes), ctx.ids);
      const body = renderNodes(nodes, ctx);
      return block.title ? html`<h1 class="md-title" id="${id}">${body}</h1>` : html`<h${block.level} id="${id}">${body}</h${block.level}>`;
    }
    case "paragraph":
      return html`<p>${renderInline(block.text, ctx)}</p>`;
    case "code":
      return html`<pre class="md-code"><code${block.lang && html` class="md-lang-${block.lang}"`}>${block.text}</code></pre>`;
    case "rule":
      return html`<hr>`;
    case "quote":
      return html`<blockquote>${renderBlocks(block.children, ctx)}</blockquote>`;
    case "list": {
      const items = block.items.map((item) => {
        const body = renderTight(item.children, ctx);
        return item.task
          ? html`<li class="md-task"><input type="checkbox" disabled${item.task === "done" && html` checked`}> ${body}</li>`
          : html`<li>${body}</li>`;
      });
      if (!block.ordered) return html`<ul>${items}</ul>`;
      return html`<ol${block.start !== 1 && html` start="${block.start}"`}>${items}</ol>`;
    }
    case "table": {
      const cell = (tag: "th" | "td", text: string, c: number): Html => {
        const align = block.aligns[c];
        const cls = align && html` class="md-align-${align}"`;
        return tag === "th" ? html`<th${cls}>${renderInline(text, ctx)}</th>` : html`<td${cls}>${renderInline(text, ctx)}</td>`;
      };
      return html`<table class="md-table"><thead><tr>${block.head.map((text, c) => cell("th", text, c))}</tr></thead><tbody>${block.rows.map(
        (row) => html`<tr>${row.map((text, c) => cell("td", text, c))}</tr>`,
      )}</tbody></table>`;
    }
    case "tag":
      return renderTag(block.name, block.attrs, block.children, ctx);
  }
}

function renderTag(name: ContainerTag, attrs: Attrs, children: readonly Block[], ctx: Ctx): Html {
  const body = name === "th" || name === "td" ? renderTight(children, ctx) : renderBlocks(children, ctx);
  const span = ["colspan", "rowspan"].map((key) => /^\d{1,3}$/.test(attrs[key] ?? "") && html` ${key}="${attrs[key]}"`);
  switch (name) {
    case "callout":
      return html`<div class="md-callout"${attrs.emoji && html` data-emoji="${attrs.emoji}"`}>${body}</div>`;
    case "grid":
      return html`<div class="md-grid">${body}</div>`;
    case "column": {
      const ratio = attrs["width-ratio"] ?? "";
      return html`<div class="md-column"${/^\d{1,4}(\.\d{1,4})?$/.test(ratio) && html` style="flex-grow:${ratio}"`}>${body}</div>`;
    }
    case "figure":
      return html`<figure class="md-figure"${attrs["view-type"] && html` data-view-type="${attrs["view-type"]}"`}>${body}</figure>`;
    case "cite":
      return html`<div class="md-cite">${body}</div>`;
    case "readonly-block":
      return html`<div class="md-readonly"${attrs.type && html` data-type="${attrs.type}"`}>${body}</div>`;
    case "table":
      return html`<table class="md-table">${body}</table>`;
    case "colgroup":
      return html`<colgroup>${body}</colgroup>`;
    case "col":
      return html`<col${span}>`;
    case "thead":
      return html`<thead>${body}</thead>`;
    case "tbody":
      return html`<tbody>${body}</tbody>`;
    case "tr":
      return html`<tr>${body}</tr>`;
    case "th":
      return html`<th${span}>${body}</th>`;
    case "td":
      return html`<td${span}>${body}</td>`;
  }
}

const renderInline = (text: string, ctx: Ctx): Html => join(renderNodes(parseInline(text, true), ctx));

const EXTERNAL = html` target="_blank" rel="noreferrer noopener"`;

const renderNodes = (nodes: readonly Inline[], ctx: Ctx): Fragment[] => nodes.map((node) => renderNode(node, ctx));

function renderNode(node: Inline, ctx: Ctx): Fragment {
  switch (node.kind) {
    case "text":
      return node.text;
    case "code":
      return html`<code>${node.text}</code>`;
    case "strong":
      return html`<strong>${renderNodes(node.children, ctx)}</strong>`;
    case "em":
      return html`<em>${renderNodes(node.children, ctx)}</em>`;
    case "del":
      return html`<del>${renderNodes(node.children, ctx)}</del>`;
    case "link":
      if (node.href === undefined) return renderNodes(node.children, ctx);
      return html`<a href="${node.href}"${classifyUrl(node.href) !== "relative" && EXTERNAL}>${renderNodes(node.children, ctx)}</a>`;
    case "image":
      return renderImage(node.src, node.alt, ctx);
    case "br":
      return html`<br>`;
    case "sheet":
      return html`<span class="md-sheet">${T.mdEmbeddedSheet}</span>`;
    case "attachment":
      return html`<span class="md-attachment">${T.mdAttachment} <span class="md-attachment-name">${node.name}</span>${
        node.size && html` <span class="md-attachment-size">${node.size}</span>`
      }</span>`;
    case "missingImage":
      return imagePlaceholder(node.alt, undefined);
  }
}

function renderImage(src: string, alt: string, ctx: Ctx): Html {
  const kind = classifyUrl(src);
  if (kind === "remote") return imagePlaceholder(alt, cleanUrl(src));
  const local = kind === "relative" ? ctx.resolveImage?.(src) : undefined;
  // Only a same-origin path from the resolver may become an <img>.
  if (local !== undefined && classifyUrl(local) === "relative") return html`<img class="md-img" src="${cleanUrl(local)}" alt="${alt}" loading="lazy">`;
  return imagePlaceholder(alt, undefined);
}

const imagePlaceholder = (alt: string, href: string | undefined): Html => {
  const body = html`<span class="md-img-label">${T.mdRemoteImage}</span>${alt && html` <span class="md-img-alt">${alt}</span>`}`;
  return href === undefined ? html`<span class="md-img-remote">${body}</span>` : html`<a class="md-img-remote" href="${href}"${EXTERNAL}>${body}</a>`;
};

function uniqueId(text: string, ids: Ids): string {
  const base =
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "") || "section";
  let n = ids.next.get(base) ?? 0;
  let id = n === 0 ? base : `${base}-${n}`;
  while (ids.used.has(id)) id = `${base}-${++n}`;
  ids.next.set(base, n + 1);
  ids.used.add(id);
  return id;
}

// ---------------------------------------------------------------- text

function blocksText(blocks: readonly Block[]): string {
  return blocks
    .map((block): string => {
      switch (block.kind) {
        case "heading":
        case "paragraph":
          return inlineText(parseInline(block.text, true));
        case "code":
          return block.text;
        case "rule":
          return "";
        case "quote":
        case "tag":
          return blocksText(block.children);
        case "list":
          return block.items.map((item) => blocksText(item.children)).join("\n");
        case "table":
          return [block.head, ...block.rows].map((row) => row.map((cell) => inlineText(parseInline(cell, true))).join(" ")).join("\n");
      }
    })
    .filter((text) => text.trim())
    .join("\n");
}

function inlineText(nodes: readonly Inline[]): string {
  return nodes
    .map((node): string => {
      switch (node.kind) {
        case "text":
        case "code":
          return node.text;
        case "strong":
        case "em":
        case "del":
        case "link":
          return inlineText(node.children);
        case "image":
        case "missingImage":
          return node.alt;
        case "br":
          return "\n";
        case "sheet":
          return "";
        case "attachment":
          return node.name;
      }
    })
    .join("");
}
