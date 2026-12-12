// Interactive cards. The raw card JSON (cards.jsonl json_card) is a tree of
// { tag, property } nodes; the listing's simplified content is post-like
// paragraphs. Both render as a quiet card: header, text blocks, columns and
// buttons as labels. Unknown nodes render their children, so new card
// components degrade to their text.
import { html, join, type Html } from "../../html.ts";
import { T } from "../../text.ts";
import { arr, obj, str, type Obj } from "./content.ts";

const SAFE_URL = /^(https?:|mailto:)/i;

export const link = (href: string, body: Html | string): Html =>
  SAFE_URL.test(href) ? html`<a href="${href}" target="_blank" rel="noreferrer noopener">${body}</a>` : html`${body}`;

const textOf = (node: unknown): string => str(obj(obj(node).property).content);

function styled(text: string, property: Obj): Html {
  const attributes = arr(obj(property.textStyle).attributes).map(str);
  let out = html`${text}`;
  if (attributes.includes("bold")) out = html`<b>${out}</b>`;
  if (attributes.includes("italic")) out = html`<i>${out}</i>`;
  if (attributes.includes("strikethrough")) out = html`<s>${out}</s>`;
  return out;
}

function node(value: unknown): Html {
  const item = obj(value);
  const property = obj(item.property);
  const children = (list: unknown): Html => join(arr(list).map(node));
  switch (item.tag) {
    case "plain_text":
      return str(property.content) === "" ? html`` : html`<div class="card-text">${styled(str(property.content), property)}</div>`;
    case "markdown":
    case "markdown_v1":
      return html`<div class="card-text">${join(arr(property.elements).map(inline))}</div>`;
    case "div":
      return html`<div class="card-text">${textOf(property.text)}${join(arr(property.fields).map((f) => html` ${textOf(obj(f).text)}`))}</div>`;
    case "note":
      return html`<div class="card-note">${children(property.elements)}</div>`;
    case "hr":
      return html`<hr>`;
    case "button":
      return html`<span class="card-button">${textOf(property.text)}</span>`;
    case "img":
    case "img_combination":
      return html`<span class="card-img">${T.cardImage}</span>`;
    case "column_set":
      return html`<div class="card-columns">${join(arr(property.columns).map((c) => html`<div class="card-column">${children(obj(obj(c).property).elements)}</div>`))}</div>`;
    case "text_tag":
      return html`<span class="card-tag">${textOf(property.text)}</span>`;
    case "list":
      return html`<ul>${join(arr(property.items).map((i) => html`<li>${join(arr(obj(i).elements).map(inline))}</li>`))}</ul>`;
    case "heading":
      return html`<div class="card-text"><b>${join(arr(property.elements).map(inline))}</b></div>`;
    default:
      return join(
        Object.entries(property)
          .filter(([key]) => key === "elements" || key === "columns" || key === "actions")
          .map(([, list]) => children(list)),
      );
  }
}

// Inline pieces of a markdown node.
function inline(value: unknown): Html {
  const item = obj(value);
  const property = obj(item.property);
  if (item.tag === "link") return link(str(obj(property.url).url), str(property.content));
  if (typeof property.content === "string") return styled(property.content, property);
  if (item.tag === "br") return html`<br>`;
  if (property.text !== undefined) return html`${textOf(property.text)}`;
  return join(arr(property.elements).map(inline));
}

export function renderRawCard(card: unknown): Html {
  const root = obj(card);
  const header = obj(obj(root.header).property);
  const title = textOf(header.title);
  const body = obj(root.body);
  const elements = body.elements ?? obj(body.property).elements;
  return html`<div class="card">${title === "" ? "" : html`<div class="card-head">${title}</div>`}<div class="card-body">${join(arr(elements).map(node))}</div></div>`;
}

// Simplified listing content: { title, elements: [[{ tag, text, href }]] }.
export function renderSimpleCard(content: Obj, inlineElement: (element: Obj) => Html): Html {
  const title = str(content.title);
  const rows = arr(content.elements).map((row) => {
    const parts = (Array.isArray(row) ? row : [row]).map((e) => {
      const element = obj(e);
      if (element.tag === "button") return html`<span class="card-button">${str(element.text)}</span>`;
      if (element.tag === "hr") return html`<hr>`;
      if (element.tag === "note") return html`<div class="card-note">${join(arr(element.elements).map((n) => inlineElement(obj(n))))}</div>`;
      return inlineElement(element);
    });
    return html`<div class="card-text">${join(parts)}</div>`;
  });
  return html`<div class="card">${title === "" ? "" : html`<div class="card-head">${title}</div>`}<div class="card-body">${join(rows)}</div></div>`;
}
