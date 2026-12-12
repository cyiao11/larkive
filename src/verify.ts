// `larkive verify`: reads only the archive and reports, per module, what backup
// expected versus what is on disk. Each module derives its expectations with
// the same code its backup steps use, so "verify passes" means "backup is done".
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runsDir } from "./archive/layout.ts";
import { readManifest } from "./archive/manifest.ts";
import { MODULE_IDS, type ModuleId, type ModuleVerdict, type UnitCounts } from "./backup/module.ts";
import { MODULES } from "./modules/index.ts";
import { isObject } from "./json.ts";
import { type Detailed, larkive } from "./outcome.ts";

export class NotAnArchiveError extends Error {
  readonly root: string;
  constructor(root: string, message: string) {
    super(message);
    this.root = root;
  }
}

export interface VerifyResult {
  readonly modules: readonly ModuleVerdict[];
  readonly complete: boolean;
}

export async function verifyArchive(root: string, only: readonly ModuleId[] = MODULE_IDS): Promise<VerifyResult> {
  if ((await readManifest(root)) === undefined) throw new NotAnArchiveError(root, `${root} has no larkive.json; is it a larkive archive?`);
  const modules: ModuleVerdict[] = [];
  for (const module of MODULES) {
    if (only.includes(module.id)) modules.push(await module.verify(root));
  }
  return { modules, complete: modules.every((module) => module.complete) };
}

export const formatUnits = (label: string, c: UnitCounts): string =>
  `${label} ${c.present}/${c.expected}` + (c.failed > 0 ? ` (${c.failed} failed)` : "") + (c.missing > 0 ? ` [${c.missing} missing]` : "");

export function formatVerify(result: VerifyResult): string {
  const lines: string[] = [];
  for (const module of result.modules) {
    lines.push(`== ${module.id}`, ...module.lines);
    const summary = module.notBackedUp === true ? "not backed up yet" : module.units.map(([label, counts]) => formatUnits(label, counts)).join("  ");
    lines.push(`${module.id}: ${summary}  ${module.complete ? "complete" : "INCOMPLETE"}`, "");
  }
  lines.push(result.complete ? "archive complete" : "archive INCOMPLETE: rerun `larkive backup` to fetch what is missing");
  return lines.join("\n") + "\n";
}

// The steps the latest run skipped for scopes the user did not grant, when
// that run covered every selected module and chat and completed. Verify then
// still counts those steps' units as missing, but another backup would fetch
// nothing: only a new grant fills them.
async function notGranted(root: string, modules: readonly ModuleId[]): Promise<string[]> {
  const last = (await readdir(runsDir(root)).catch(() => [])).filter((name) => name.endsWith(".json")).sort().at(-1);
  if (last === undefined) return [];
  let report: unknown;
  try {
    report = JSON.parse(await readFile(join(runsDir(root), last), "utf8"));
  } catch {
    return [];
  }
  if (!isObject(report) || report.status !== "completed" || !isObject(report.options) || report.options.chats !== "all") return [];
  const covered = report.options.modules;
  if (!Array.isArray(covered) || !modules.every((id) => covered.includes(id)) || !Array.isArray(report.skipped)) return [];
  return report.skipped.filter(isObject).map((step) => `${String(step.module)}/${String(step.step)}`);
}

// --json: per module, its unit counts by label; the per-chat lines are left out.
export async function verifyOutcome(result: VerifyResult, root: string, modules: readonly ModuleId[], only: string | undefined): Promise<Detailed> {
  const selection = ["--archive", root, ...(only === undefined ? [] : ["--only", only])];
  const missing = result.modules.filter((module) => !module.complete).map((module) => module.id);
  const skipped = result.complete ? [] : await notGranted(root, modules);
  const open = larkive("open", "--archive", root, "--json");
  const [message, next] = result.complete
    ? ["The archive is complete.", open]
    : skipped.length > 0
      ? [`Backed up everything the granted scopes allow; not granted, so not backed up: ${skipped.join(", ")}.`, open]
      : [`Not complete yet: ${missing.join(", ")}. The next backup fetches what is missing.`, larkive("backup", ...selection, "--json")];
  return {
    status: result.complete ? "complete" : "incomplete",
    message,
    next,
    archive: root,
    modules: result.modules.map((module) => ({
      id: module.id,
      complete: module.complete,
      ...(module.notBackedUp === true ? { not_backed_up: true } : {}),
      units: Object.fromEntries(module.units),
    })),
  };
}
