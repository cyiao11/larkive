// One writer per archive. The lock file holds the writer's pid; a lock whose
// pid is gone was left by a crash and is taken over.
import { open, rm } from "node:fs/promises";
import { lockPath } from "./layout.ts";
import { readIfExists } from "./fs.ts";

export class ArchiveLockedError extends Error {}

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "EPERM";
  }
};

export async function acquireLock(root: string): Promise<{ release(): Promise<void> }> {
  const file = lockPath(root);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(file, "wx");
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return { release: () => rm(file, { force: true }) };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      const pid = Number((await readIfExists(file))?.trim());
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        throw new ArchiveLockedError(
          `archive is in use by process ${pid} (${file}). If no larkive backup is running, delete that file.`,
        );
      }
      await rm(file, { force: true });
    }
  }
  throw new ArchiveLockedError(`could not lock ${file}`);
}
