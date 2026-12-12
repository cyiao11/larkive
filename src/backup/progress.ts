// Live progress on stderr: one rewritten line on a terminal, a timestamped
// line every 15 seconds otherwise (logs, nohup, CI).
import type { Counters, ModuleId } from "./module.ts";

export interface ModuleStats {
  readonly id: ModuleId;
  // Counter names in display order (BackupModule.counters).
  readonly keys: readonly string[];
  readonly counters: Counters;
}

// Filled in as the run goes.
export interface RunStats {
  // The modules this run will cover, in order.
  planned: readonly ModuleId[];
  current: ModuleId | undefined;
  readonly modules: ModuleStats[];
  failures: number;
  errors: number;
}

export const createRunStats = (): RunStats => ({ planned: [], current: undefined, modules: [], failures: 0, errors: 0 });

const megabytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

// "chats 2/3  messages +128  media +10 (1.2 MB)": done/total first, then the
// other counters; a *_bytes counter is shown as a size after the one before it.
export function formatCounters(stats: ModuleStats): string {
  const value = (key: string): number => stats.counters[key] ?? 0;
  const parts: string[] = [stats.keys.includes("total") ? `${stats.id} ${value("done")}/${value("total")}` : stats.id];
  for (const key of stats.keys) {
    if (key === "done" || key === "total") continue;
    if (key.endsWith("_bytes")) parts[parts.length - 1] += ` (${megabytes(value(key))})`;
    else parts.push(`${key} +${value(key)}`);
  }
  return parts.join("  ");
}

export function progressLine(stats: RunStats): string {
  const current = stats.modules.find((module) => module.id === stats.current);
  if (current === undefined) return "starting";
  const position = `[${stats.planned.indexOf(current.id) + 1}/${stats.planned.length}]`;
  return `${position} ${formatCounters(current)}  failures ${stats.failures}  errors ${stats.errors}`;
}

export function startProgress(stats: RunStats, stream: NodeJS.WriteStream): () => void {
  const tty = stream.isTTY === true;
  const timer = setInterval(
    () => stream.write(tty ? `\r\x1b[K${progressLine(stats)}` : `${new Date().toISOString()}  ${progressLine(stats)}\n`),
    tty ? 250 : 15_000,
  );
  timer.unref();
  return () => {
    clearInterval(timer);
    if (tty) stream.write("\r\x1b[K");
  };
}
