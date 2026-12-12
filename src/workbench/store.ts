// The index: a node:sqlite database derived from the archive. It lives in the
// user cache directory, keyed by the archive's real path, never inside the
// archive (it is derived and must never be synced or committed).
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Plugin } from "./plugin.ts";

// Bump when what any plugin derives from the archive changes; a mismatched
// index is deleted and rebuilt.
const INDEX_VERSION = 1;

// files: every archive path the index has read, with the version it read.
// hits: the search rows; id orders them newest first (timeMs * 1000 + n), so
// a search can walk the FTS index backwards and stop at the first page.
// New rows wait in pending and enter the FTS index in one sorted batch at the
// end of a run: FTS5 flushes its buffer whenever a rowid arrives out of
// order, which made row-by-row inserts five times slower.
const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, version TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS hits(id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, plugin TEXT NOT NULL, ref TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS hits_file ON hits(file_id);
CREATE INDEX IF NOT EXISTS hits_plugin ON hits(plugin, id);
CREATE TABLE IF NOT EXISTS pending(id INTEGER PRIMARY KEY);
CREATE VIRTUAL TABLE IF NOT EXISTS hits_fts USING fts5(text, content='hits', content_rowid='id', tokenize='trigram');
`;

type Env = Readonly<Record<string, string | undefined>>;

// LARKIVE_CACHE, then the platform's user cache directory.
export function cacheDir(env: Env, home: string, platform: NodeJS.Platform): string {
  if (env.LARKIVE_CACHE !== undefined && env.LARKIVE_CACHE !== "") return env.LARKIVE_CACHE;
  if (platform === "darwin") return join(home, "Library", "Caches", "larkive");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "larkive");
  return join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "larkive");
}

export async function indexFile(root: string, cache: string): Promise<string> {
  const key = createHash("sha256").update(await realpath(root)).digest("hex").slice(0, 16);
  return join(cache, `index-${key}.sqlite`);
}

const fingerprint = (plugins: readonly Plugin[]): string =>
  createHash("sha256")
    .update(JSON.stringify([INDEX_VERSION, CORE_SCHEMA, plugins.map((plugin) => [plugin.id, plugin.schema ?? ""])]))
    .digest("hex");

function connect(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  // A crash can only cost a rebuild: the index is derived.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -65536;");
  return db;
}

// Opens the index, or recreates it when it was built by another version.
export function openIndex(file: string, plugins: readonly Plugin[]): DatabaseSync {
  mkdirSync(join(file, ".."), { recursive: true });
  const want = fingerprint(plugins);
  let db = connect(file);
  const have = (() => {
    try {
      return db.prepare("SELECT value FROM meta WHERE key = 'fingerprint'").get()?.value;
    } catch {
      return undefined;
    }
  })();
  if (have !== want) {
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    db = connect(file);
    db.exec(CORE_SCHEMA);
    for (const plugin of plugins) if (plugin.schema !== undefined) db.exec(plugin.schema);
    db.prepare("INSERT INTO meta(key, value) VALUES ('fingerprint', ?)").run(want);
  }
  return db;
}
