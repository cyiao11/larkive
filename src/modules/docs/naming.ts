// How docs entries get their file names. The rule is the one the rescue
// scripts that wrote the first archives used, with Python's string semantics
// (code points, str.isspace, str.lower), so larkive finds the files they left.
// One change: a name, once given, sticks (placeChildren).

const UNSAFE = /[<>:"/\\|?*\x00-\x1f]/g;
// What Python's str.strip() removes. JavaScript's trim() differs on U+0085 and U+FEFF.
const SPACE = String.raw`[\t-\r\x1c-\x20\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`;
const OUTER_SPACE = new RegExp(`^${SPACE}+|${SPACE}+$`, "g");

const firstCodePoints = (text: string, max: number): string => {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
};

// A title as a file name: unsafe characters become "_", outer whitespace and
// trailing dots and spaces go, "untitled" if nothing is left, at most 120 code points.
export function safeName(title: string): string {
  const name = (title || "untitled").replace(UNSAFE, "_").replace(OUTER_SPACE, "").replace(/[. ]+$/, "");
  return firstCodePoints(name || "untitled", 120);
}

// A Base attachment's name, as the scripts wrote it: no stripping, only replacement.
export const attachmentName = (name: string): string => firstCodePoints((name || "file").replace(UNSAFE, "_"), 120);

// Python's posixpath.splitext(title)[1]: the last dot after the last "/",
// unless only dots precede it (".bashrc" has none).
export function extensionOf(title: string): string {
  const dot = title.lastIndexOf(".");
  const slash = title.lastIndexOf("/");
  for (let i = slash + 1; i < dot; i++) if (title[i] !== ".") return title.slice(dot);
  return "";
}

// An uploaded file keeps its extension: the base already ends with it, or gets it appended.
export function uploadedName(base: string, title: string): string {
  const extension = extensionOf(title).replace(UNSAFE, "_");
  return base.toLowerCase().endsWith(extension.toLowerCase()) ? base : base + extension;
}

// Python's string order: by code point, not UTF-16 unit.
export function compareCodePoints(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done === true || y.done === true) return (x.done === true ? 0 : 1) - (y.done === true ? 0 : 1);
    const delta = (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (delta !== 0) return delta;
  }
}

export interface Placeable {
  // Who the child is within its directory, across runs.
  readonly id: string;
  readonly title: string;
  readonly token: string;
  // The names the child would occupy in its directory under a base.
  readonly occupies: (base: string) => readonly string[];
}

// A base for each child of one directory, in input order, unique within the
// directory ignoring case. A child the previous index placed here (kept, by
// id) keeps its base, so an existing file never changes owner. The others, in
// (title, token) order, take safeName(title), else "<name> [<last 6 of
// token>]", else "<name> [<token>]". onDisk holds the lower-cased names
// already in the directory: a new child may not take a name whose files an
// entry that has since vanished left behind. With nothing kept and nothing on
// disk this is exactly the scripts' rule.
export function placeChildren(children: readonly Placeable[], kept: ReadonlyMap<string, string>, onDisk: ReadonlySet<string>): string[] {
  const taken = new Set<string>();
  const occupied = new Set<string>();
  const canTake = (child: Placeable, base: string): boolean =>
    !taken.has(base.toLowerCase()) && child.occupies(base).every((name) => !occupied.has(name.toLowerCase()));
  const claim = (child: Placeable, base: string): void => {
    taken.add(base.toLowerCase());
    for (const name of child.occupies(base)) occupied.add(name.toLowerCase());
  };
  const bases: Array<string | undefined> = Array.from({ length: children.length });
  const ordered = children
    .map((child, index) => ({ child, index }))
    .sort((a, b) => compareCodePoints(a.child.title, b.child.title) || compareCodePoints(a.child.token, b.child.token));
  for (const { child, index } of ordered) {
    const previous = kept.get(child.id);
    if (previous !== undefined && canTake(child, previous)) {
      claim(child, previous);
      bases[index] = previous;
    }
  }
  const isFree = (child: Placeable, base: string): boolean =>
    canTake(child, base) && child.occupies(base).every((name) => !onDisk.has(name.toLowerCase()));
  for (const { child, index } of ordered) {
    if (bases[index] !== undefined) continue;
    const name = safeName(child.title);
    const candidates = [name, `${name} [${child.token.slice(-6)}]`, `${name} [${child.token}]`];
    const base = candidates.find((candidate) => isFree(child, candidate)) ?? (candidates[2] as string);
    claim(child, base);
    bases[index] = base;
  }
  return bases as string[];
}
