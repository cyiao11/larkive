// The recordings module: each indexed Minute's audio or video, saved as
// minutes/<token>/<name lark-cli chose>. A Minute has its recording when its
// folder holds a non-empty file other than the metadata files; --no-media skips
// the step. recordings.jsonl logs each download and is never read back.
import { mkdir, rename, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { appendFailureLines, failedKeys } from "../archive/failureLog.ts";
import { appendJsonl, listDir, repairJsonl } from "../archive/fs.ts";
import { MINUTE_METADATA_FILES, minuteDir, recordingsFailuresPath, recordingsLogPath } from "../archive/layout.ts";
import type { BackupModule, Counters, ModuleVerdict, RunContext } from "../backup/module.ts";
import { byKey, forEachItem, guarded, unitError, withStaging } from "../backup/units.ts";
import { ShapeError } from "../feishu/parse.ts";
import type { ErrorDetail, ReadOnlyShortcutArgs, UnitState } from "../types.ts";
import { countUnits } from "./chats.ts";
import { readIndexTokens, savedPathOf, stagedFile, statIfExists, type MinuteToken } from "./minutes.ts";

const downloadArgs = (token: MinuteToken): ReadOnlyShortcutArgs => ["minutes", "+download", "--minute-tokens", token, "--output-dir", ".", "--overwrite"];

// A name the recording may not take: hidden, a metadata file, or the note folder.
const reservedName = (name: string): boolean => name.startsWith(".") || MINUTE_METADATA_FILES.has(name) || name === "note";

async function hasRecording(dir: string): Promise<boolean> {
  for (const name of await listDir(dir)) {
    if (reservedName(name)) continue;
    const stats = await statIfExists(join(dir, name));
    if (stats?.isFile() === true && stats.size > 0) return true;
  }
  return false;
}

interface RecordingState {
  readonly token: MinuteToken;
  readonly state: UnitState;
}

// Every indexed Minute's recording state, from the archive alone.
export async function readRecordingStates(root: string): Promise<RecordingState[] | undefined> {
  const tokens = await readIndexTokens(root);
  if (tokens === undefined) return undefined;
  const failed = await failedKeys(recordingsFailuresPath(root), (line) => (typeof line.token === "string" ? line.token : undefined));
  const states: RecordingState[] = [];
  for (const token of tokens) {
    const state: UnitState = (await hasRecording(minuteDir(root, token))) ? "present" : failed.has(token) ? "failed" : "missing";
    states.push({ token, state });
  }
  return states;
}

// One line of recordings_failures.jsonl.
interface RecordingFailure {
  readonly token: MinuteToken;
  readonly error: ErrorDetail;
  readonly at: string;
}

// Downloads into staging, then waits for `turn` (the previous Minute's
// download settling) before moving the file in and logging it, so the log
// lists recordings in index order whatever order the downloads finish in. A
// run that is stopping moves nothing more in.
async function downloadRecording(
  ctx: RunContext,
  counters: Counters,
  token: MinuteToken,
  turn: Promise<void>,
  failures: RecordingFailure[],
): Promise<void> {
  await withStaging(ctx, async (staging) => {
    const result = await ctx.caller.shortcut(downloadArgs(token), staging);
    if (!result.ok) {
      if (result.error.kind === "permanent") failures.push({ token, error: result.error.detail, at: ctx.clock.now().toISOString() });
      else ctx.error(unitError("recordings", "recording", token, result.error));
      return;
    }
    const saved = await stagedFile(staging, savedPathOf(result.value, "minutes +download"));
    const dir = minuteDir(ctx.root, token);
    const name = basename(saved);
    if (reservedName(name)) throw new ShapeError(`minutes +download saved the recording as ${JSON.stringify(name)}`);
    const { size } = await stat(saved);
    if (size === 0) throw new ShapeError("minutes +download saved an empty file");
    await turn;
    if (ctx.signal.aborted) return;
    await mkdir(dir, { recursive: true });
    await rename(saved, join(dir, name));
    const log = recordingsLogPath(ctx.root);
    await repairJsonl(log);
    await appendJsonl(log, [{ token, file: name, size_bytes: size, at: ctx.clock.now().toISOString() }]);
    counters.downloaded = (counters.downloaded ?? 0) + 1;
    counters.recording_bytes = (counters.recording_bytes ?? 0) + size;
  });
}

async function runRecordings(ctx: RunContext, counters: Counters): Promise<void> {
  if (!ctx.media) return;
  const states = (await readRecordingStates(ctx.root)) ?? [];
  const missing = states.filter((recording) => recording.state === "missing").map((recording) => recording.token);
  counters.total = states.length;
  counters.done = states.length - missing.length;
  const failures: RecordingFailure[] = [];
  // settled[i] resolves once Minute i and every Minute before it settled.
  const settled = missing.map(() => {
    let resolve = (): void => {};
    const promise = new Promise<void>((done) => (resolve = done));
    return { promise, resolve };
  });
  await forEachItem(ctx, [...missing.entries()], async ([i, token]) => {
    const previous = settled[i - 1]?.promise ?? Promise.resolve();
    try {
      await guarded(ctx, (error) => unitError("recordings", "recording", token, error), () =>
        downloadRecording(ctx, counters, token, previous, failures),
      );
    } finally {
      await previous;
      settled[i]?.resolve();
      counters.done = (counters.done ?? 0) + 1;
    }
  });
  failures.sort(byKey((failure) => failure.token));
  await appendFailureLines(recordingsFailuresPath(ctx.root), failures);
  for (const failure of failures) {
    ctx.failed({ module: "recordings", unit: "recording", id: failure.token, error: failure.error, at: failure.at });
  }
}

async function verifyRecordings(root: string): Promise<ModuleVerdict> {
  const states = await readRecordingStates(root);
  if (states === undefined) return { id: "recordings", notBackedUp: true, units: [], lines: [], complete: false };
  const recordings = countUnits(states.map((recording) => recording.state));
  return { id: "recordings", units: [["recordings", recordings]], lines: [], complete: recordings.missing === 0 };
}

export const recordingsModule: BackupModule = {
  id: "recordings",
  counters: ["done", "total", "downloaded", "recording_bytes"],
  steps: [{ id: "recordings", scopes: ["minutes:minutes.media:export"], run: runRecordings }],
  verify: verifyRecordings,
};
