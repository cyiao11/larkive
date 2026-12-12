// The index step: list Drive from the root folder and every wiki space
// (the personal library included), give each entry its base, and write
// docs/index.jsonl, but only once the whole walk finished: a partial index
// would forget the names of what it missed. Directories are listed a level
// at a time and the index is assembled depth first, in listing order.
import { join } from "node:path";
import { listDir, writeIfChanged } from "../../archive/fs.ts";
import { docsIndexPath } from "../../archive/layout.ts";
import type { Counters, RunContext } from "../../backup/module.ts";
import { forEachItem, listAll } from "../../backup/units.ts";
import type { Request } from "../../feishu/endpoints.ts";
import { ShapeError } from "../../feishu/parse.ts";
import { isObject } from "../../json.ts";
import type { CallResult, QueryParams } from "../../types.ts";
import { childDirName, entryId, entryKey, failureSink, hasSavedOutput, indexLine, isToken, outputNames, readFailedPaths, readIndex, type DocEntry } from "./archive.ts";
import { placeChildren } from "./naming.ts";

export const withPage = (params: QueryParams, pageToken: string | undefined): QueryParams =>
  pageToken === undefined ? params : { ...params, page_token: pageToken };

const rootFolder = (): Request => ({ path: "/open-apis/drive/explorer/v2/root_folder/meta", params: {} });
const folderPage = (token: string) => (pageToken: string | undefined): Request => ({
  path: "/open-apis/drive/v1/files",
  params: withPage({ folder_token: token, page_size: "200" }, pageToken),
});
const spacesPage = (pageToken: string | undefined): Request => ({ path: "/open-apis/wiki/v2/spaces", params: withPage({ page_size: "50" }, pageToken) });
// The spaces list never includes the personal library.
const myLibrary = (): Request => ({ path: "/open-apis/wiki/v2/spaces/my_library", params: {} });
const nodesPage = (spaceId: string, parent: string | undefined) => (pageToken: string | undefined): Request => ({
  path: `/open-apis/wiki/v2/spaces/${spaceId}/nodes`,
  params: withPage({ page_size: "50", ...(parent === undefined ? {} : { parent_node_token: parent }) }, pageToken),
});

// What a directory's children are listed from.
type Listing =
  | { readonly kind: "drive" }
  | { readonly kind: "folder"; readonly token: string }
  | { readonly kind: "spaces" }
  | { readonly kind: "nodes"; readonly spaceId: string; readonly parent: string | undefined };

// What the failure line of an unlistable directory names.
const listingKey = (listing: Listing): { readonly token: string; readonly type: string } => {
  switch (listing.kind) {
    case "drive":
      return { token: "", type: "folder" };
    case "folder":
      return { token: listing.token, type: "folder" };
    case "spaces":
      return { token: "", type: "space" };
    case "nodes":
      return listing.parent === undefined ? { token: listing.spaceId, type: "space" } : { token: listing.parent, type: "wiki_node" };
  }
};

// A listed child, before it has a base. Wiki spaces are directories with no index line.
interface Child {
  // Who the child is within its directory: Drive token, wiki node_token or space_id.
  readonly id: string;
  readonly title: string;
  readonly token: string;
  readonly type: string;
  readonly entry: Omit<DocEntry, "base" | "dir"> | undefined;
  readonly listing: Listing | undefined;
}

const optionalTitle = (value: unknown): string => (typeof value === "string" ? value : "");

function driveChild(raw: unknown): Child {
  if (!isObject(raw) || !isToken(raw.token) || typeof raw.type !== "string") throw new ShapeError("drive file has no valid token or type");
  const { token, type } = raw;
  const title = optionalTitle(raw.name);
  return { id: token, title, token, type, entry: { source: "drive", type, token, title, raw }, listing: type === "folder" ? { kind: "folder", token } : undefined };
}

const wikiChild = (spaceId: string) => (raw: unknown): Child => {
  if (!isObject(raw) || !isToken(raw.obj_token) || !isToken(raw.node_token)) throw new ShapeError("wiki node has no valid obj_token or node_token");
  const token = raw.obj_token;
  const type = optionalTitle(raw.obj_type);
  const title = optionalTitle(raw.title);
  return {
    id: raw.node_token,
    title,
    token,
    type,
    entry: { source: "wiki", type, token, title, raw },
    listing: raw.has_child === true ? { kind: "nodes", spaceId, parent: raw.node_token } : undefined,
  };
};

function spaceChild(raw: unknown): Child {
  if (!isObject(raw) || !isToken(raw.space_id)) throw new ShapeError("wiki space has no valid space_id");
  const spaceId = raw.space_id;
  // A space without a name is named by its id.
  const title = "name" in raw ? optionalTitle(raw.name) : spaceId;
  return { id: spaceId, title, token: spaceId, type: "space", entry: undefined, listing: { kind: "nodes", spaceId, parent: undefined } };
}

async function listChildren(ctx: RunContext, listing: Listing): Promise<CallResult<Child[]>> {
  switch (listing.kind) {
    case "drive": {
      const meta = await ctx.caller.getJson(rootFolder());
      if (!meta.ok) return meta;
      if (!isObject(meta.value) || !isToken(meta.value.token)) throw new ShapeError("root folder meta has no valid token");
      return listChildren(ctx, { kind: "folder", token: meta.value.token });
    }
    case "folder":
      return listAll(ctx, folderPage(listing.token), { itemsKey: "files", parseItem: driveChild });
    case "nodes":
      return listAll(ctx, nodesPage(listing.spaceId, listing.parent), { parseItem: wikiChild(listing.spaceId) });
    case "spaces": {
      const listed = await listAll(ctx, spacesPage, { parseItem: spaceChild });
      if (!listed.ok) return listed;
      const library = await ctx.caller.getJson(myLibrary());
      // A permanent error means the account has no personal library.
      if (!library.ok && library.error.kind !== "permanent") return library;
      const spaces = library.ok ? [...listed.value, spaceChild(isObject(library.value) ? library.value.space : undefined)] : listed.value;
      return { ok: true, value: spaces.filter((space, index) => spaces.findIndex((other) => other.id === space.id) === index) };
    }
  }
}

// The bases the previous index gave, by directory and child id. A space's
// directory is the second segment of its entries' dirs.
function keptBases(previous: readonly DocEntry[]): Map<string, Map<string, string>> {
  const kept = new Map<string, Map<string, string>>();
  const keep = (dir: string, id: string, base: string): void => {
    const bases = kept.get(dir) ?? new Map<string, string>();
    kept.set(dir, bases);
    if (!bases.has(id)) bases.set(id, base);
  };
  for (const entry of previous) {
    keep(entry.dir, entryId(entry), entry.base);
    const space = entry.dir.split("/")[1];
    if (entry.source === "wiki" && space !== undefined && typeof entry.raw.space_id === "string") keep("wiki", entry.raw.space_id, space);
  }
  return kept;
}

interface Dir {
  readonly dir: string;
  readonly listing: Listing;
}

export async function runIndex(ctx: RunContext, counters: Counters): Promise<void> {
  const previous = await readIndex(ctx.root);
  const failed = await readFailedPaths(ctx.root);
  const kept = keptBases(previous ?? []);
  const sink = failureSink(ctx);
  const placed = new Map<string, Array<{ readonly child: Child; readonly base: string }>>();
  const seen = new Set<string>();
  let finished = true;

  // A new child may not take a name already on disk. Before the first index
  // there is nothing to protect, and the names on disk are the ones the
  // rule gives, so the check would only push existing files aside.
  const namesOnDisk = async (dir: string, children: readonly Child[], keptHere: ReadonlyMap<string, string>): Promise<ReadonlySet<string>> =>
    previous === undefined || children.every((child) => keptHere.has(child.id))
      ? new Set()
      : new Set((await listDir(join(ctx.root, "docs", dir))).map((name) => name.toLowerCase()));

  const listable = (dir: Dir): boolean => {
    const key = JSON.stringify(dir.listing);
    if (failed.has(`docs/${dir.dir}`) || seen.has(key)) return false;
    seen.add(key);
    return true;
  };

  const top: Dir[] = [
    { dir: "drive", listing: { kind: "drive" } },
    { dir: "wiki", listing: { kind: "spaces" } },
  ];
  let level = top.filter(listable);
  while (level.length > 0) {
    const listed = await forEachItem(ctx, level, async (dir) => {
      try {
        return { dir, result: await listChildren(ctx, dir.listing) };
      } catch (error) {
        if (error instanceof ShapeError) return { dir, result: error };
        throw error;
      }
    });
    const next: Dir[] = [];
    for (const { dir, result } of listed) {
      if (result instanceof ShapeError || !result.ok) {
        const error = result instanceof ShapeError ? result : result.error;
        sink.settle({ ...listingKey(dir.listing), format: "folder", path: `docs/${dir.dir}` }, error);
        if (error instanceof ShapeError || error.kind !== "permanent") finished = false;
        continue;
      }
      const keptHere = kept.get(dir.dir) ?? new Map<string, string>();
      const onDisk = await namesOnDisk(dir.dir, result.value, keptHere);
      const bases = placeChildren(
        result.value.map((child) => ({
          ...child,
          occupies: (base: string) => [
            ...Object.values(outputNames(child.type, child.title, base)).flatMap((names) => names.map(([, name]) => name)),
            ...(child.listing === undefined ? [] : [childDirName(child.type, child.title, base)]),
          ],
        })),
        keptHere,
        onDisk,
      );
      const children = result.value.map((child, index) => ({ child, base: bases[index] ?? "" }));
      placed.set(dir.dir, children);
      counters.entries = (counters.entries ?? 0) + children.filter(({ child }) => child.entry !== undefined).length;
      for (const { child, base } of children) {
        if (child.listing !== undefined) next.push({ dir: `${dir.dir}/${childDirName(child.type, child.title, base)}`, listing: child.listing });
      }
    }
    if (!finished) break;
    level = next.filter(listable);
  }

  if (finished) {
    const entries: DocEntry[] = [];
    const visit = (dir: string): void => {
      for (const { child, base } of placed.get(dir) ?? []) {
        if (child.entry !== undefined) entries.push({ ...child.entry, base, dir });
        if (child.listing !== undefined) visit(`${dir}/${childDirName(child.type, child.title, base)}`);
      }
    };
    visit("drive");
    visit("wiki");
    const liveKeys = new Set(entries.map(entryKey));
    for (const entry of previous ?? []) {
      const key = entryKey(entry);
      if (liveKeys.has(key)) continue;
      if (await hasSavedOutput(ctx.root, entry)) {
        entries.push(entry);
        liveKeys.add(key);
      }
    }
    await writeIfChanged(docsIndexPath(ctx.root), entries.map(indexLine).join(""), ctx.tmp);
  }
  await sink.record();
}

