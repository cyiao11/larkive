// The plugin contract. The core owns the server, the index connection, the
// shell and search; every data type (chats, minutes, docs, ...) is a plugin in
// the registry list (src/workbench/registry.ts). Adding a data type is adding
// a plugin, with no edits to the core.
import type { DatabaseSync } from "node:sqlite";
import type { Html } from "./html.ts";
import type { People } from "./people.ts";

export interface Plugin {
  // URL prefix (/chats/...) and the owner tag on the plugin's search rows.
  readonly id: string;
  // Read when a page renders, so a plugin defines it as a getter over T: the
  // language is set at launch, after the registry has loaded.
  readonly title: string;
  // Nav rail icon; a plugin without one has routes but no nav entry.
  readonly nav?: Html;
  // CREATE TABLE IF NOT EXISTS ... for the plugin's tables.
  readonly schema?: string;
  // Tables whose rows are derived from one archive file and carry its
  // file_id. The core clears them per file when the file changes or goes away,
  // so index() only ever inserts.
  readonly tables?: readonly string[];
  index?(ctx: IndexContext): Promise<void>;
  readonly routes: readonly Route[];
  // How one of this plugin's search rows shows up in the results.
  hit?(row: SearchRow, ctx: RequestContext): HitView | undefined;
  // This plugin's section of the coverage page.
  coverage?(ctx: RequestContext): Html;
}

export interface IndexContext {
  readonly root: string;
  readonly db: DatabaseSync;
  // Whether path (relative to the archive root) is new or its version (size
  // and mtime, or a directory's mtime) differs from the last index. Either way
  // the path stays in the index.
  changed(path: string, version: string): boolean;
  // Drops every row derived from path, then runs write in one transaction
  // with the file id to tag new rows with.
  replace(path: string, version: string, write: (fileId: number) => void): void;
  // Keeps every path under prefix as indexed, without visiting it.
  keep(prefix: string): void;
  // A search row owned by this plugin. text is what queries match; timeMs
  // orders results newest first; ref is the plugin's own pointer.
  addHit(fileId: number, ref: string, timeMs: number, text: string): void;
  progress(message: string): void;
  // A file the plugin could not read; the run goes on without it.
  warn(message: string): void;
}

export interface SearchRow {
  readonly id: number;
  readonly plugin: string;
  readonly ref: string;
  readonly text: string;
}

export interface HitView {
  readonly href: string;
  readonly title: string;
  readonly meta: string;
  readonly timeMs: number;
  // What leads the row, such as the sender's avatar; else the plugin's nav icon.
  readonly icon?: Html;
}

export interface RequestContext {
  readonly root: string;
  readonly db: DatabaseSync;
  readonly url: URL;
  readonly people: People;
  readonly plugins: readonly Plugin[];
  // Rendering for the online demo, saved as files with no server behind
  // them: a page must hold everything it would otherwise fetch later.
  readonly staticSite?: boolean | undefined;
}

export type Reply =
  // Wrapped in the shell; nav names the active plugin.
  | { readonly kind: "page"; readonly title: string; readonly nav?: string; readonly body: Html }
  // Bare HTML for the JS layer (infinite scroll, search-as-you-type).
  | { readonly kind: "fragment"; readonly body: Html }
  // A file inside the archive, streamed with Range support.
  | { readonly kind: "file"; readonly path: string; readonly download?: string }
  | { readonly kind: "redirect"; readonly location: string }
  | { readonly kind: "status"; readonly status: number; readonly text: string };

export interface Route {
  // Literal segments and ":name" captures, e.g. "/chats/:chat/window".
  readonly path: string;
  handle(ctx: RequestContext, params: Readonly<Record<string, string>>): Reply | Promise<Reply>;
}

export const notFound: Reply = { kind: "status", status: 404, text: "not found" };
