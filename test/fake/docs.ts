// Fake routes for the docs module: a Drive tree, wiki spaces (one listed
// pair whose names clash, plus the personal library the list never shows),
// comments, Base tables, fields, records and attachments, uploaded files and
// mind notes. Listings return at most 4 items a page whatever page_size asks.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { QueryParams, RawItem } from "../../src/types.ts";
import type { FakeExport, FakeRoutes } from "../fakeFeishu.ts";
import { notFound, ok, paginate, permissionDenied } from "./http.ts";

export interface FakeDocs {
  readonly rootToken: string;
  // Drive folder token -> its items in listing order. A folder missing here cannot be listed.
  readonly folders: ReadonlyMap<string, readonly RawItem[]>;
  readonly spaces: readonly RawItem[];
  readonly myLibrary?: RawItem;
  // space_id, or `${space_id}/${parent_node_token}`, -> nodes in listing order.
  readonly nodes: ReadonlyMap<string, readonly RawItem[]>;
  // Comments by file token; the file_type asked for must match. Missing tokens fail.
  readonly comments: ReadonlyMap<string, { readonly type: string; readonly items: readonly RawItem[] }>;
  // Uploaded files (drive/v1/files/<t>/download) and Base attachments (drive/v1/medias/<t>/download).
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly medias: ReadonlyMap<string, Uint8Array>;
  readonly tables: ReadonlyMap<string, readonly RawItem[]>;
  // `${app}/${table_id}` -> items.
  readonly fields: ReadonlyMap<string, readonly RawItem[]>;
  readonly records: ReadonlyMap<string, readonly RawItem[]>;
  readonly mindnotes: ReadonlyMap<string, readonly RawItem[]>;
}

const PAGE_CAP = 4;
const page = (items: readonly RawItem[], params: QueryParams, options: { readonly itemsKey?: string; readonly tokenKey?: string } = {}) =>
  ok(paginate(items, { ...params, page_size: String(Math.min(Number(params.page_size ?? PAGE_CAP), PAGE_CAP)) }, options));

const match = (path: string, pattern: RegExp): string[] | undefined => pattern.exec(path)?.slice(1);

export const docsRoutes: FakeRoutes = {
  getJson(account, path, params) {
    const docs = account.docs;
    if (docs === undefined) return undefined;
    if (path === "/open-apis/drive/explorer/v2/root_folder/meta") return ok({ token: docs.rootToken, id: "7000000000000000001", user_id: "ou_demo_me" });
    if (path === "/open-apis/drive/v1/files") {
      const items = docs.folders.get(String(params.folder_token));
      return items === undefined
        ? permissionDenied("no permission to list this folder", 1061004)
        : page(items, params, { itemsKey: "files", tokenKey: "next_page_token" });
    }
    if (path === "/open-apis/wiki/v2/spaces") return page(docs.spaces, params);
    if (path === "/open-apis/wiki/v2/spaces/my_library") {
      return docs.myLibrary === undefined ? notFound("space not found", 131005) : ok({ space: docs.myLibrary });
    }
    const nodes = match(path, /^\/open-apis\/wiki\/v2\/spaces\/([^/]+)\/nodes$/);
    if (nodes !== undefined) {
      const key = params.parent_node_token === undefined ? String(nodes[0]) : `${nodes[0]}/${params.parent_node_token}`;
      const items = docs.nodes.get(key);
      return items === undefined ? notFound("node not found", 131005) : page(items, params);
    }
    const comments = match(path, /^\/open-apis\/drive\/v1\/files\/([^/]+)\/comments$/);
    if (comments !== undefined) {
      const found = docs.comments.get(String(comments[0]));
      return found === undefined || found.type !== params.file_type ? notFound("comments not available", 1069301) : page(found.items, params);
    }
    const tables = match(path, /^\/open-apis\/bitable\/v1\/apps\/([^/]+)\/tables$/);
    if (tables !== undefined) {
      const items = docs.tables.get(String(tables[0]));
      return items === undefined ? notFound("app not found", 1254040) : page(items, params);
    }
    const table = match(path, /^\/open-apis\/bitable\/v1\/apps\/([^/]+)\/tables\/([^/]+)\/(fields|records)$/);
    if (table !== undefined) {
      const items = (table[2] === "fields" ? docs.fields : docs.records).get(`${table[0]}/${table[1]}`);
      return items === undefined ? notFound("table not found", 1254041) : page(items, params);
    }
    const mindnote = match(path, /^\/open-apis\/mindnote\/v1\/mindnotes\/([^/]+)\/nodes$/);
    if (mindnote !== undefined) {
      const items = docs.mindnotes.get(String(mindnote[0]));
      return items === undefined ? notFound("mind note not found", 1069302) : ok({ nodes: items });
    }
    return undefined;
  },
  async download(account, path, _params, dest) {
    const docs = account.docs;
    const found = match(path, /^\/open-apis\/drive\/v1\/(files|medias)\/([^/]+)\/download$/);
    if (docs === undefined || found === undefined) return undefined;
    const bytes = (found[0] === "files" ? docs.files : docs.medias).get(String(found[1]));
    if (bytes === undefined) return notFound("file not found", 1061003);
    await writeFile(join(dest.dir, dest.name), bytes);
    return { ok: true, value: { contentType: "application/octet-stream", sizeBytes: bytes.length } };
  },
};

const file = (token: string, type: string, name: string, extra: RawItem = {}): RawItem => ({
  token,
  name,
  type,
  parent_token: "fldcndemoroot",
  url: `https://demo.feishu.cn/${type}/${token}`,
  created_time: "1700000000",
  modified_time: "1700000100",
  owner_id: "ou_demo_me",
  ...extra,
});

const node = (space: string, nodeToken: string, objType: string, objToken: string, title: string, parent = "", hasChild = false): RawItem => ({
  space_id: space,
  node_token: nodeToken,
  obj_token: objToken,
  obj_type: objType,
  parent_node_token: parent,
  node_type: "origin",
  origin_node_token: nodeToken,
  origin_space_id: space,
  has_child: hasChild,
  title,
  obj_create_time: "1700000000",
  obj_edit_time: "1700000100",
  node_create_time: "1700000000",
  creator: "ou_demo_me",
  owner: "ou_demo_me",
});

export const DEMO_SPACE = "spacedemo1";
export const DEMO_SPACE_TWIN = "spacedemo2";
export const DEMO_LIBRARY = "spacedemolib";

const bytes = (text: string): Uint8Array => Buffer.from(text);

export function demoDocs(): FakeDocs {
  const comment = (id: string): RawItem => ({ comment_id: id, user_id: "ou_demo_me", create_time: 1700000200, is_solved: false, reply_list: { replies: [] } });
  const commented = (type: string, items: readonly RawItem[] = []) => ({ type, items });
  return {
    rootToken: "fldcndemoroot",
    folders: new Map([
      [
        "fldcndemoroot",
        [
          file("doxcndemoplanbb", "docx", "Demo plan"),
          file("doxcndemoplanaa", "docx", "Demo plan"),
          file("doxcndemoweekly1", "docx", "demo 周报"),
          file("doccndemoweekly2", "doc", "Demo 周报"),
          file("doxcndemountitled", "docx", ""),
          file("bmncndemoblank1", "mindnote", "  "),
          file("shtcndemoslash", "sheet", "demo a/b."),
          file("shtcndemosheet", "sheet", "Demo sheet"),
          file("bascndemobase", "bitable", "Demo base"),
          file("sldcndemoslides", "slides", "Demo slides"),
          file("boxcndemoreport", "file", "demo report.PDF"),
          file("bmncndemomind", "mindnote", "Demo mind"),
          file("shortcutdemo1", "shortcut", "Demo shortcut", { shortcut_info: { target_type: "docx", target_token: "doxcndemoplanaa" } }),
          file("fldcndemofolder", "folder", "Demo folder"),
          file("fldcndemolocked", "folder", "Demo locked"),
        ],
      ],
      ["fldcndemofolder", [file("fldcndemonested", "folder", "Demo nested")]],
      ["fldcndemonested", [file("shtcndemodeep", "sheet", "Demo deep sheet")]],
    ]),
    spaces: [
      { space_id: DEMO_SPACE, name: "Demo space", description: "", space_type: "team", visibility: "private" },
      { space_id: DEMO_SPACE_TWIN, name: "Demo space", description: "", space_type: "team", visibility: "private" },
    ],
    myLibrary: { space_id: DEMO_LIBRARY, name: "Demo library", description: "", space_type: "my_library", visibility: "private" },
    nodes: new Map([
      [
        DEMO_SPACE,
        [
          node(DEMO_SPACE, "wikcndemohome", "docx", "doxcndemowikihome", "Demo wiki home", "", true),
        ],
      ],
      [`${DEMO_SPACE}/wikcndemohome`, [node(DEMO_SPACE, "wikcndemosheet", "sheet", "shtcndemowikisheet", "Demo wiki sheet", "wikcndemohome")]],
      [DEMO_SPACE_TWIN, [node(DEMO_SPACE_TWIN, "wikcndemoother", "mindnote", "bmncndemoother", "Demo other mind")]],
      [DEMO_LIBRARY, [node(DEMO_LIBRARY, "wikcndemoprivate", "docx", "doxcndemoprivate", "Demo private")]],
    ]),
    // doccndemoweekly2 (a legacy doc) has no comments to read: a permanent failure.
    comments: new Map([
      ["doxcndemoplanaa", commented("docx", [comment("demo_c1"), comment("demo_c2")])],
      ...["doxcndemoplanbb", "doxcndemoweekly1", "doxcndemountitled", "doxcndemowikihome", "doxcndemoprivate"].map(
        (token) => [token, commented("docx")] as const,
      ),
      ...["shtcndemosheet", "shtcndemoslash", "shtcndemodeep", "shtcndemowikisheet"].map((token) => [token, commented("sheet")] as const),
      ["sldcndemoslides", commented("slides")],
      ["boxcndemoreport", commented("file")],
    ]),
    files: new Map([["boxcndemoreport", bytes("%PDF-1.4 demo report")]]),
    // boxcndemoatt3 is gone: a permanent failure.
    medias: new Map([
      ["boxcndemoatt1", bytes("demo png")],
      ["boxcndemoatt2", bytes("%PDF-1.4 demo scan")],
    ]),
    tables: new Map([["bascndemobase", [{ table_id: "tbldemo1", name: "Demo table", revision: 1 }]]]),
    fields: new Map([
      [
        "bascndemobase/tbldemo1",
        [
          { field_id: "flddemo1", field_name: "Name", type: 1 },
          { field_id: "flddemo2", field_name: "Files", type: 17 },
        ],
      ],
    ]),
    records: new Map([
      [
        "bascndemobase/tbldemo1",
        [
          { record_id: "recdemo1", fields: { Name: "demo row 1", Files: [{ file_token: "boxcndemoatt1", name: "demo pic.png", size: 8, type: "image/png" }] } },
          {
            record_id: "recdemo2",
            fields: {
              Name: "demo row 2",
              Files: [
                { file_token: "boxcndemoatt2", name: "demo/scan?.pdf", size: 18, type: "application/pdf" },
                { file_token: "boxcndemoatt3", name: "", size: 1, type: "text/plain" },
              ],
            },
          },
          { record_id: "recdemo3", fields: { Name: "demo row 3", Files: [{ file_token: "boxcndemoatt1", name: "demo pic.png", size: 8, type: "image/png" }] } },
        ],
      ],
    ]),
    mindnotes: new Map([
      ["bmncndemomind", [{ id: "demo_n1", text: "demo idea", children: ["demo_n2"] }, { id: "demo_n2", text: "demo detail" }]],
      ["bmncndemoblank1", [{ id: "demo_n4", text: "demo blank" }]],
      ["bmncndemoother", [{ id: "demo_n3", text: "demo other" }]],
    ]),
  };
}

// What `drive +export` serves for this module's demo data, merged into demoAccount().exports.
// sldcndemoslides is missing on purpose: its export fails for good.
export function demoDocsExports(): Array<[string, FakeExport]> {
  const docx = (token: string, name: string): [string, FakeExport] => [
    token,
    { type: "docx", name, files: { docx: `demo docx ${token}`, markdown: `# demo markdown ${token}\n` } },
  ];
  const one = (token: string, type: string, format: "docx" | "xlsx", name: string): [string, FakeExport] => [
    token,
    { type, name, files: { [format]: `demo ${format} ${token}` } },
  ];
  return [
    docx("doxcndemoplanaa", "Demo plan"),
    docx("doxcndemoplanbb", "Demo plan"),
    docx("doxcndemoweekly1", "demo 周报"),
    docx("doxcndemountitled", "Untitled"),
    docx("doxcndemowikihome", "Demo wiki home"),
    docx("doxcndemoprivate", "Demo private"),
    one("doccndemoweekly2", "doc", "docx", "Demo 周报"),
    one("shtcndemosheet", "sheet", "xlsx", "Demo sheet"),
    one("shtcndemoslash", "sheet", "xlsx", "demo a_b"),
    one("shtcndemodeep", "sheet", "xlsx", "Demo deep sheet"),
    one("shtcndemowikisheet", "sheet", "xlsx", "Demo wiki sheet"),
    one("bascndemobase", "bitable", "xlsx", "Demo base"),
  ];
}
