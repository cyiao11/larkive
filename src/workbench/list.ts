// The list column beside a reading pane: a title with a count, a filter box
// (static/app.js filters rows by their data-name) and the rows.
import { html, type Html } from "./html.ts";
import { icon, type IconName } from "./icons.ts";
import { T } from "./text.ts";

// A reading pane with nothing picked yet: the plugin's icon, what to do, and the search key.
export const emptyPane = (name: IconName, text: string): Html =>
  html`<section class="pane"><div class="empty-state">${icon(name)}<p>${text}</p><p class="empty-hint">${T.orSearch}<kbd class="mod">Ctrl</kbd><kbd>K</kbd></p></div></section>`;

export const listColumn = (title: string, total: string, filter: string, rows: Html): Html =>
  html`<aside class="list" aria-label="${title}"><div class="list-head"><h2>${title}<span>${total}</span></h2><label class="filter">${icon("search")}<input class="list-filter" type="search" spellcheck="false" placeholder="${filter}" aria-label="${filter}"></label></div><nav class="list-body">${rows}</nav></aside>`;
