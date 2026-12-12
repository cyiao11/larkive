// Who is who: people/names.json ({ open_id: name }) and the archive owner.
import { join } from "node:path";
import { readIfExists } from "../archive/fs.ts";
import { readManifest } from "../archive/manifest.ts";
import { isObject } from "../json.ts";

export interface People {
  readonly ownerId: string | undefined;
  name(openId: string): string | undefined;
}

export async function loadPeople(root: string): Promise<People> {
  const text = await readIfExists(join(root, "people", "names.json"));
  const parsed: unknown = text === undefined ? {} : JSON.parse(text);
  const names = new Map<string, string>();
  if (isObject(parsed)) {
    for (const [id, name] of Object.entries(parsed)) if (typeof name === "string" && name !== "") names.set(id, name);
  }
  const manifest = await readManifest(root).catch(() => undefined);
  return { ownerId: manifest?.account.open_id, name: (openId) => names.get(openId) };
}
