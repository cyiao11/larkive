// larkive.json: marks a folder as a larkive archive and binds it to one account.
import { isObject, parseJson } from "../json.ts";
import type { Account } from "../types.ts";
import { readIfExists, writeIfChanged } from "./fs.ts";
import { manifestPath } from "./layout.ts";

export const ARCHIVE_FORMAT = 1;

// The versions the latest backup ran with, rewritten whenever they change.
export interface Versions {
  readonly larkive_version: string;
  readonly lark_cli_version: string | undefined;
}

export interface Manifest extends Partial<Versions> {
  readonly format: typeof ARCHIVE_FORMAT;
  readonly account: Account;
  readonly created_at: string;
}

export class ManifestError extends Error {}

export async function readManifest(root: string): Promise<Manifest | undefined> {
  const text = await readIfExists(manifestPath(root));
  if (text === undefined) return undefined;
  const value = parseJson(text);
  if (!isObject(value) || !isObject(value.account) || typeof value.account.open_id !== "string") {
    throw new ManifestError(`${manifestPath(root)} is not a larkive manifest`);
  }
  if (value.format !== ARCHIVE_FORMAT) {
    throw new ManifestError(`${manifestPath(root)} has archive format ${String(value.format)}; this larkive reads format ${ARCHIVE_FORMAT}`);
  }
  const optional = (field: unknown): string | undefined => (typeof field === "string" ? field : undefined);
  return {
    format: ARCHIVE_FORMAT,
    account: {
      open_id: value.account.open_id,
      union_id: optional(value.account.union_id),
      tenant_key: optional(value.account.tenant_key),
    },
    created_at: typeof value.created_at === "string" ? value.created_at : "",
    ...(typeof value.larkive_version === "string" ? { larkive_version: value.larkive_version } : {}),
    ...(typeof value.lark_cli_version === "string" ? { lark_cli_version: value.lark_cli_version } : {}),
  };
}

const manifestText = (manifest: Manifest): string => JSON.stringify(manifest, null, 2) + "\n";

// Creates the manifest on first use (including over an archive another tool
// started), refuses an archive that belongs to a different account, and
// records the versions this run uses.
export async function ensureManifest(input: {
  readonly root: string;
  readonly tmpDir: string;
  readonly account: Account;
  readonly now: Date;
  readonly versions?: Versions;
}): Promise<Manifest> {
  const existing = await readManifest(input.root);
  if (existing !== undefined && existing.account.open_id !== input.account.open_id) {
    throw new ManifestError(
      `${manifestPath(input.root)} belongs to another account (${existing.account.open_id}); ` +
        `lark-cli is logged in as ${input.account.open_id}. Use a separate archive per account.`,
    );
  }
  const base: Manifest = existing ?? { format: ARCHIVE_FORMAT, account: input.account, created_at: input.now.toISOString() };
  const versions = input.versions;
  const manifest: Manifest =
    versions === undefined
      ? base
      : {
          format: base.format,
          account: base.account,
          created_at: base.created_at,
          larkive_version: versions.larkive_version,
          ...(versions.lark_cli_version === undefined ? {} : { lark_cli_version: versions.lark_cli_version }),
        };
  await writeIfChanged(manifestPath(input.root), manifestText(manifest), input.tmpDir);
  return manifest;
}
