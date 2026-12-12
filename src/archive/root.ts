// Where the archive lives, and the guard that keeps it out of every git work tree.
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export class ArchiveLocationError extends Error {}

// --archive, then LARKIVE_ARCHIVE, then ~/Larkive.
export function resolveArchiveRoot(input: {
  readonly flag: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly cwd: string;
}): string {
  const fromEnv = input.env.LARKIVE_ARCHIVE === "" ? undefined : input.env.LARKIVE_ARCHIVE;
  return resolve(input.cwd, input.flag ?? fromEnv ?? join(input.home, "Larkive"));
}

const exists = async (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

// The archive may not exist yet, so resolve symlinks on the nearest existing
// ancestor: that is where the files will physically land.
async function physicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  const parent = dirname(absolute);
  try {
    return await realpath(absolute);
  } catch {
    if (parent === absolute) return absolute;
    return join(await physicalPath(parent), basename(absolute));
  }
}

// The top of the git work tree that contains path, if any. `.git` may be a
// directory or, for worktrees and submodules, a file.
export async function findGitWorkTree(path: string): Promise<string | undefined> {
  let dir = await physicalPath(path);
  for (;;) {
    if (await exists(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function assertOutsideGitWorkTree(root: string): Promise<void> {
  const workTree = await findGitWorkTree(root);
  if (workTree === undefined) return;
  throw new ArchiveLocationError(
    `refusing to use ${root} as an archive: it is inside the git work tree at ${workTree}, ` +
      "and personal data must never enter a repository. Pass --archive with a path outside any git work tree.",
  );
}
