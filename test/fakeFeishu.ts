// A scripted, in-memory Feishu account behind the Transport interface. It
// paginates, honours start_time, rejects merged sub-item ids with 234003, and
// returns failures as lark-cli error envelopes run through the real classifier.
// Chat routes live here; each other module's routes live in test/fake/<module>.ts.
import { realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { LOGIN_SCOPES } from "../src/scopes.ts";
import type { CallResult, Download, QueryParams, RawItem, Transport } from "../src/types.ts";
import { docsRoutes, type FakeDocs } from "./fake/docs.ts";
import { extrasRoutes, type FakeExtras } from "./fake/extras.ts";
import { envelopeFailure, flagsOf, notFound, ok, paginate } from "./fake/http.ts";
import { minutesRoutes, type FakeMinutes } from "./fake/minutes.ts";
import { peopleRoutes, type FakePeople } from "./fake/people.ts";

export { envelopeFailure } from "./fake/http.ts";

export interface FakeResource {
  readonly bytes: Uint8Array;
  readonly contentType?: string;
  // Message ids the download endpoint accepts for this key.
  readonly owners: readonly string[];
}

// A document `drive +export` can export: the files it produces per format,
// saved as `<name>.<ext>` (markdown as .md) like lark-cli names them.
export interface FakeExport {
  readonly type: string;
  readonly name: string;
  readonly files: Partial<Record<"docx" | "markdown" | "xlsx" | "pptx", string | Uint8Array>>;
  // The export task outlives the shortcut's polling (ready=false, timed_out=true).
  readonly timedOut?: boolean;
}

export interface FakeAccount {
  readonly chats: readonly RawItem[];
  readonly messages: ReadonlyMap<string, readonly RawItem[]>;
  readonly threads: ReadonlyMap<string, readonly RawItem[]>;
  readonly merged: ReadonlyMap<string, readonly RawItem[]>;
  readonly resources: ReadonlyMap<string, FakeResource>;
  // Docs and AI meeting notes `drive +export` serves, by token.
  readonly exports?: ReadonlyMap<string, FakeExport>;
  // Scopes the user granted; default every scope larkive requests.
  readonly scopes?: readonly string[];
  readonly people?: FakePeople;
  readonly minutes?: FakeMinutes;
  readonly docs?: FakeDocs;
  readonly extras?: FakeExtras;
}

export interface FakeCall {
  readonly kind: "get" | "download" | "shortcut";
  // The API path, or "<domain> +<name>" for a shortcut.
  readonly path: string;
  // Query params, or a shortcut's --flag values.
  readonly params: QueryParams;
}

export type Scripted = { readonly exit: number; readonly error: Record<string, unknown> } | "ok";

// One module's share of the fake. Each handler returns undefined for calls it
// does not serve. A shortcut that saves files writes them into cwd.
export interface FakeRoutes {
  getJson?(account: FakeAccount, path: string, params: QueryParams): CallResult<unknown> | undefined;
  download?(account: FakeAccount, path: string, params: QueryParams, dest: { readonly dir: string; readonly name: string }): Promise<CallResult<Download> | undefined>;
  shortcut?(account: FakeAccount, command: string, flags: Readonly<Record<string, string>>, cwd: string): Promise<CallResult<unknown> | undefined>;
}

const ids = (value: string | readonly string[] | undefined): readonly string[] => (value === undefined ? [] : typeof value === "string" ? [value] : value);

// Messages the account holds, by id, for mget.
function findMessage(account: FakeAccount, id: string): RawItem | undefined {
  for (const list of [...account.messages.values(), ...account.threads.values()]) {
    const found = list.find((item) => item.message_id === id);
    if (found !== undefined) return found;
  }
  return undefined;
}

const chatRoutes: FakeRoutes = {
  getJson(account, path, params) {
    if (path === "/open-apis/authen/v1/user_info") {
      return ok({ name: "Demo User", open_id: "ou_demo_me", union_id: "on_demo_me", tenant_key: "demo_tenant" });
    }
    if (path === "/open-apis/im/v1/chats") return ok(paginate(account.chats, params));
    if (path === "/open-apis/im/v1/messages") {
      const id = String(params.container_id ?? "");
      if (params.container_id_type === "thread") {
        const thread = account.threads.get(id);
        return thread === undefined ? notFound(`thread ${id} not found`) : ok(paginate(thread, params));
      }
      const startMs = params.start_time === undefined ? 0 : Number(params.start_time) * 1000;
      const listed = (account.messages.get(id) ?? []).filter((item) => Number(item.create_time) >= startMs);
      return ok(paginate(listed, params));
    }
    // mget: the stored items, with sender_name from people.senderNames when asked.
    if (path === "/open-apis/im/v1/messages/mget") {
      const names = account.people?.senderNames ?? new Map<string, string>();
      const items = ids(params.message_ids).flatMap((id) => {
        const item = findMessage(account, id);
        if (item === undefined) return [];
        const sender = item.sender as Record<string, unknown> | undefined;
        const name = typeof sender?.id === "string" ? names.get(sender.id) : undefined;
        return [params.with_sender_name === "true" && name !== undefined ? { ...item, sender: { ...sender, sender_name: name } } : item];
      });
      return ok({ items });
    }
    const single = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(path);
    if (single?.[1] !== undefined) {
      const items = account.merged.get(single[1]);
      return items === undefined ? notFound(`message ${single[1]} not found`) : ok({ items });
    }
    return undefined;
  },
  async download(account, path, _params, dest) {
    const match = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(path);
    if (match === null) return undefined;
    const resource = match[2] === undefined ? undefined : account.resources.get(match[2]);
    if (resource === undefined || match[1] === undefined || !resource.owners.includes(match[1])) {
      return notFound("File not in msg", 234003);
    }
    await writeFile(join(dest.dir, dest.name), resource.bytes);
    return { ok: true, value: { contentType: resource.contentType, sizeBytes: resource.bytes.length } };
  },
};

const EXTENSIONS = { docx: "docx", markdown: "md", xlsx: "xlsx", pptx: "pptx" } as const;

// `drive +export --token T --doc-type D --file-extension F --output-dir .`, shared by docs and minutes notes.
const exportRoutes: FakeRoutes = {
  async shortcut(account, command, flags, cwd) {
    if (command !== "drive +export") return undefined;
    const entry = flags.token === undefined ? undefined : account.exports?.get(flags.token);
    const format = flags["file-extension"] as keyof typeof EXTENSIONS | undefined;
    const content = format === undefined ? undefined : entry?.files[format];
    if (entry === undefined || entry.type !== flags["doc-type"] || format === undefined || content === undefined || flags["output-dir"] !== ".") {
      return envelopeFailure(1, { type: "api", subtype: "unknown", code: 1069914, message: "token invalid or token/type mismatch" });
    }
    if (entry.timedOut === true) return ok({ ticket: "demo_ticket", ready: false, timed_out: true });
    const file = `${entry.name}.${EXTENSIONS[format]}`;
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    await writeFile(join(cwd, file), bytes);
    return ok({ saved_path: join(await realpath(cwd), file), file_name: file, size_bytes: bytes.length });
  },
};

const ROUTES: readonly FakeRoutes[] = [chatRoutes, exportRoutes, peopleRoutes, minutesRoutes, docsRoutes, extrasRoutes];

export class SimulatedCrash extends Error {}

export class FakeFeishu implements Transport {
  readonly account: FakeAccount;
  readonly calls: FakeCall[] = [];
  crashAfter = Number.POSITIVE_INFINITY;
  private readonly scripts: Array<{ readonly match: (call: FakeCall) => boolean; readonly results: Scripted[] }> = [];

  constructor(account: FakeAccount) {
    this.account = account;
  }

  // The next calls matching `match` get `results` in order, then behave normally.
  script(match: (call: FakeCall) => boolean, ...results: Scripted[]): void {
    this.scripts.push({ match, results: [...results] });
  }

  private begin(call: FakeCall): CallResult<never> | undefined {
    this.calls.push(call);
    if (this.calls.length > this.crashAfter) throw new SimulatedCrash(`simulated crash at call ${this.calls.length}`);
    const script = this.scripts.find((candidate) => candidate.match(call) && candidate.results.length > 0);
    const next = script?.results.shift();
    return next === undefined || next === "ok" ? undefined : envelopeFailure(next.exit, next.error);
  }

  async getJson(path: string, params: QueryParams): Promise<CallResult<unknown>> {
    const scripted = this.begin({ kind: "get", path, params });
    if (scripted !== undefined) return scripted;
    for (const routes of ROUTES) {
      const result = routes.getJson?.(this.account, path, params);
      if (result !== undefined) return result;
    }
    return notFound(`no route for ${path}`, 404);
  }

  async download(path: string, params: QueryParams, dest: { readonly dir: string; readonly name: string }): Promise<CallResult<Download>> {
    const scripted = this.begin({ kind: "download", path, params });
    if (scripted !== undefined) return scripted;
    for (const routes of ROUTES) {
      const result = await routes.download?.(this.account, path, params, dest);
      if (result !== undefined) return result;
    }
    return notFound(`no route for ${path}`, 404);
  }

  async shortcut(args: readonly string[], cwd: string): Promise<CallResult<unknown>> {
    const command = args.slice(0, 2).join(" ");
    const flags = flagsOf(args.slice(2));
    const scripted = this.begin({ kind: "shortcut", path: command, params: flags });
    if (scripted !== undefined) return scripted;
    for (const routes of ROUTES) {
      const result = await routes.shortcut?.(this.account, command, flags, cwd);
      if (result !== undefined) return result;
    }
    return envelopeFailure(2, { type: "validation", subtype: "unknown_command", message: `no fake for shortcut ${command}` });
  }

  async grantedScopes(): Promise<ReadonlySet<string>> {
    return new Set(this.account.scopes ?? LOGIN_SCOPES);
  }

  async version(): Promise<string> {
    return "1.0.100";
  }
}
