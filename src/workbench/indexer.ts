// Builds or refreshes the index. Incremental by file version: each plugin
// asks whether a path changed, and replace() swaps out every row derived from
// it. Paths that were not seen in this run are gone from the archive, and so
// are their rows.
import type { Stats } from "node:fs";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { IndexContext, Plugin } from "./plugin.ts";

export const fileVersion = (stat: Stats): string => `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
export const dirVersion = (stat: Stats): string => `d:${Math.trunc(stat.mtimeMs)}`;

export interface IndexStats {
  readonly replaced: number;
  readonly removed: number;
  readonly durationMs: number;
  // Wall time per plugin, plus "search" for the FTS batch.
  readonly phases: Readonly<Record<string, number>>;
}

const OPTIMIZE_AFTER = 10_000;

// New search rows enter the FTS index in sorted chunks of this many, while
// plugins are still reading: FTS5 flushes its buffer whenever a rowid arrives
// out of order, so row by row cost five times as much, and a chunk costs one
// flush. Inserting during the read phase overlaps the FTS work with file
// reads still in flight.
const FTS_CHUNK = 25_000;

// How many archive files plugins read at once. drvfs (WSL reading a Windows
// disk) answered 64 parallel reads about 30% faster than 16.
export const READ_CONCURRENCY = 64;

// Search row ids sort newest first: timeMs * 1000 plus a tie-breaker.
const hitBase = (timeMs: number): number => (Number.isSafeInteger(timeMs) && timeMs > 0 && timeMs < 9e12 ? timeMs : 0) * 1000;

export async function buildIndex(
  db: DatabaseSync,
  root: string,
  plugins: readonly Plugin[],
  log: { progress(message: string): void; warn(message: string): void } = { progress: () => {}, warn: () => {} },
  options: { readonly ftsChunk?: number } = {},
): Promise<IndexStats> {
  const started = performance.now();
  const files = new Map<string, { id: number; version: string }>();
  for (const row of db.prepare("SELECT id, path, version FROM files").all()) {
    files.set(String(row.path), { id: Number(row.id), version: String(row.version) });
  }
  const seen = new Set<number>();
  let replaced = 0;

  const derived = ["hits", ...plugins.flatMap((plugin) => plugin.tables ?? [])];
  // External-content FTS rows must be deleted with the text they were indexed with.
  const unindex = db.prepare(
    "INSERT INTO hits_fts(hits_fts, rowid, text) SELECT 'delete', id, text FROM hits WHERE file_id = ? AND id NOT IN (SELECT id FROM pending)",
  );
  const unpend = db.prepare("DELETE FROM pending WHERE id IN (SELECT id FROM hits WHERE file_id = ?)");
  const clear: StatementSync[] = [unindex, unpend, ...derived.map((table) => db.prepare(`DELETE FROM ${table} WHERE file_id = ?`))];
  const clearDerived = (fileId: number): void => {
    for (const statement of clear) statement.run(fileId);
  };
  const insertFile = db.prepare("INSERT INTO files(path, version) VALUES (?, ?) RETURNING id");
  const updateFile = db.prepare("UPDATE files SET version = ? WHERE id = ?");
  const keepRange = db.prepare("SELECT id FROM files WHERE path >= ? AND path < ?");
  const insertHit = db.prepare("INSERT OR IGNORE INTO hits(id, file_id, plugin, ref, text) VALUES (?, ?, ?, ?, ?)");
  const insertPending = db.prepare("INSERT INTO pending(id) VALUES (?)");
  const ftsChunk = options.ftsChunk ?? FTS_CHUNK;
  let unflushed = 0;
  let added = 0;
  const flushPending = (): void => {
    db.exec("INSERT INTO hits_fts(rowid, text) SELECT h.id, h.text FROM pending p JOIN hits h ON h.id = p.id ORDER BY p.id");
    db.exec("DELETE FROM pending");
    unflushed = 0;
  };

  const contextFor = (plugin: Plugin): IndexContext => ({
    root,
    db,
    changed(path, version) {
      const entry = files.get(path);
      if (entry === undefined || entry.version !== version) return true;
      seen.add(entry.id);
      return false;
    },
    replace(path, version, write) {
      db.exec("BEGIN");
      try {
        const entry = files.get(path);
        let id: number;
        if (entry === undefined) {
          id = Number(insertFile.get(path, version)?.id);
        } else {
          id = entry.id;
          clearDerived(id);
          updateFile.run(version, id);
        }
        write(id);
        db.exec("COMMIT");
        files.set(path, { id, version });
        seen.add(id);
        replaced++;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    keep(prefix) {
      // Every path that starts with prefix sorts in [prefix, prefix + U+FFFF).
      for (const row of keepRange.all(prefix, `${prefix}\uffff`)) seen.add(Number(row.id));
    },
    addHit(fileId, ref, timeMs, text) {
      if (text.trim() === "") return;
      const base = hitBase(timeMs);
      for (let n = 0; n < 1000; n++) {
        if (insertHit.run(base + n, fileId, plugin.id, ref, text).changes === 1) {
          insertPending.run(base + n);
          added++;
          // Inside the caller's replace() transaction, so it commits or rolls back with the file.
          if (++unflushed >= ftsChunk) flushPending();
          return;
        }
      }
    },
    progress: (message) => log.progress(`${plugin.id} ${message}`),
    warn: (message) => log.warn(message),
  });

  const phases: Record<string, number> = {};
  for (const plugin of plugins) {
    const start = performance.now();
    await plugin.index?.(contextFor(plugin));
    phases[plugin.id] = performance.now() - start;
  }

  const gone = [...files.values()].filter((entry) => !seen.has(entry.id));
  if (gone.length > 0) {
    const deleteFile = db.prepare("DELETE FROM files WHERE id = ?");
    db.exec("BEGIN");
    for (const entry of gone) {
      clearDerived(entry.id);
      deleteFile.run(entry.id);
    }
    db.exec("COMMIT");
  }
  // The last chunk, plus rows an interrupted run left pending.
  const searchStart = performance.now();
  if (db.prepare("SELECT 1 FROM pending LIMIT 1").get() !== undefined) {
    log.progress("search index");
    db.exec("BEGIN");
    flushPending();
    db.exec("COMMIT");
  }
  // After a big build, one merged FTS segment keeps queries fast.
  if (added > OPTIMIZE_AFTER) db.exec("INSERT INTO hits_fts(hits_fts) VALUES ('optimize')");
  if (replaced > 0 || gone.length > 0) db.exec("PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);");
  phases.search = performance.now() - searchStart;
  return { replaced, removed: gone.length, durationMs: performance.now() - started, phases };
}
