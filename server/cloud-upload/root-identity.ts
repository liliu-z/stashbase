import fs from "node:fs";
import path from "node:path";
import { filesystemPath } from "../filesystem-path.ts";
import { placeholderTarget } from "./policy.ts";

export interface RootIdentity {
  root: string;
  canonical: string;
  physical: string;
  ancestors: string[];
}

/** The volume comparison rules are captured while the reserved root is present;
 * an offline policy must not inherit the mount point's current filesystem rules. */
export interface PathRules {
  caseInsensitive: boolean;
  unicodeEquivalent: boolean;
}
export function comparisonRules(root: string): PathRules {
  const key = (name: string) => filesystemPath.identity(filesystemPath.join(root, name));
  return {
    caseInsensitive: key(".SyncCaseAa") === key(".synccaseaa"),
    unicodeEquivalent: key(".Sync-é") === key(".Sync-e\u0301"),
  };
}
export function comparisonKey(relative: string, rules: PathRules | null): string {
  // Unknown rules can only conservatively hold potentially equivalent paths.
  // They are never evidence for coalescing filesystem identities.
  const unicode = rules?.unicodeEquivalent === false ? relative : relative.normalize("NFC");
  // Case expansion (ß/SS) and context-independent sigma are candidate hints.
  // Filesystem lookup and physical identity decide whether two live names alias.
  const folded = unicode.toLowerCase().toUpperCase().toLowerCase();
  return rules?.caseInsensitive === false
    ? unicode
    : rules?.unicodeEquivalent === false
      ? folded
      : folded.normalize("NFC");
}
/** A path spelling is never an identity proof. Inspect the actual entry under
 * the reserved root; distinguish missing entries from unsafe or offline probes. */
export function probeEntryIdentity(
  binding: RootIdentity,
  relative: string,
  includeVersion = false,
): { identity: string | null; absent: boolean; version?: string } {
  let absolute = binding.root;
  try {
    if (directoryId(fs.statSync(binding.root, { bigint: true })) !== binding.physical)
      return { identity: null, absent: false };
    const parts = relative.split("/");
    if (parts.some((part) => !part || part === "." || part === ".." || part.includes("\\")))
      return { identity: null, absent: false };
    for (const [index, part] of parts.entries()) {
      absolute = filesystemPath.join(absolute, part);
      const stat = fs.lstatSync(absolute, { bigint: true });
      if (
        stat.isSymbolicLink() ||
        String(stat.dev) !== binding.physical.split(":")[0] ||
        (index < parts.length - 1 && !stat.isDirectory())
      )
        return { identity: null, absent: false };
      if (index === parts.length - 1) return {
        identity: entryIdentity(stat), absent: false,
        ...(includeVersion ? { version: fileObservationVersion(stat) } : {}),
      };
    }
  } catch (error) {
    return {
      identity: null,
      absent: (error as NodeJS.ErrnoException).code === "ENOENT",
    };
  }
  return { identity: null, absent: false };
}
/** Probe sibling placeholders immediately before a deletion or inbound apply.
 * Volume case rules cannot establish which logical file an eviction represents. */
export function placeholderFor(binding: RootIdentity, relative: string): string | null {
  let parent = binding.root;
  const traversed: string[] = [];
  for (const part of relative.split("/")) {
    const key = comparisonKey(part, null);
    try {
      if (traversed.length) {
        const ancestor = probeEntryIdentity(binding, traversed.join("/"));
        if (!ancestor.identity) return null;
      }
      const sibling = fs.readdirSync(parent).find((name) => {
        const target = placeholderTarget(name);
        return target !== null && comparisonKey(target, null) === key;
      });
      if (sibling) return [...traversed, sibling].join("/");
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
      throw error;
    }
    traversed.push(part);
    parent = filesystemPath.join(parent, part);
  }
  return null;
}
/** Native lookup may resolve an old case spelling to its renamed successor.
 * Enumerate each component to prove which spelling is physically present. */
export function hasNativeSpelling(binding: RootIdentity, relative: string): boolean {
  let parent = binding.root;
  try {
    if (!probeEntryIdentity(binding, relative).identity) return false;
    for (const part of relative.split("/")) {
      if (!fs.readdirSync(parent).includes(part)) return false;
      parent = filesystemPath.join(parent, part);
    }
    return !!probeEntryIdentity(binding, relative).identity;
  } catch {
    return false;
  }
}
/** Scope comparison: when both names resolve, different physical entries
 * remain separate, even when Unicode folding produces the same key. An
 * unverified spelling match can only hold work, never merge node identities. */
export function sameRelativePath(
  binding: RootIdentity & { pathRules: PathRules | null },
  a: string,
  b: string,
  inspectDisk = true,
): boolean {
  if (a === b) return true;
  if (a.split("/").length !== b.split("/").length) return false;
  const hint = comparisonKey(a, binding.pathRules) === comparisonKey(b, binding.pathRules);
  if (
    !hint &&
    process.platform !== "win32" &&
    /^[\x00-\x7F]+$/.test(a) &&
    /^[\x00-\x7F]+$/.test(b) &&
    comparisonKey(a, null) !== comparisonKey(b, null)
  )
    return false;
  if (inspectDisk) {
    const left = probeEntryIdentity(binding, a).identity,
      right = probeEntryIdentity(binding, b).identity;
    if (left && right) return left === right;
  }
  return hint;
}
export function directoryId(stat: fs.BigIntStats): string {
  if (!stat.isDirectory() || stat.ino === 0n) throw new Error("Unverified cloud upload root");
  const birth =
    (process.platform === "darwin" || process.platform === "win32") && stat.birthtimeNs > 0n
      ? `:${stat.birthtimeNs}`
      : "";
  return `${stat.dev}:${stat.ino}${birth}`;
}

export function fileIdentity(stat: fs.BigIntStats): string {
  if (!stat.isFile() || stat.ino === 0n || stat.nlink !== 1n)
    throw new Error("Unverified cloud upload file");
  const birth =
    (process.platform === "darwin" || process.platform === "win32") && stat.birthtimeNs > 0n
      ? `:${stat.birthtimeNs}`
      : "";
  return `${stat.dev}:${stat.ino}${birth}`;
}

/** Version evidence from the stable read, rechecked at the journal commit. */
export function fileObservationVersion(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}
export function entryIdentity(stat: fs.BigIntStats): string {
  return stat.isDirectory() ? directoryId(stat) : fileIdentity(stat);
}
/** Native realpath resolves symlinks, junctions and Windows short names.
 * Record ancestor identities as well as spellings for physical aliases. */
export function identifyRoot(root: string): RootIdentity {
  const absolute = filesystemPath.absolute(root);
  const real = fs.realpathSync.native(absolute);
  const ancestors: string[] = [];
  let current = real;
  for (;;) {
    ancestors.push(directoryId(fs.statSync(current, { bigint: true })));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return {
    root: absolute,
    canonical: filesystemPath.identity(real),
    physical: ancestors[0]!,
    ancestors,
  };
}

export async function identifyRootAsync(root: string): Promise<RootIdentity> {
  const absolute = filesystemPath.absolute(root),
    real = await fs.promises.realpath(absolute),
    ancestors: string[] = [];
  let current = real;
  for (;;) {
    ancestors.push(directoryId(await fs.promises.stat(current, { bigint: true })));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return {
    root: absolute,
    canonical: await filesystemPath.identityAsync(real),
    physical: ancestors[0]!,
    ancestors,
  };
}

function contains(ancestor: string, child: string): boolean {
  return ancestor === child || child.startsWith(ancestor.endsWith("/") ? ancestor : `${ancestor}/`);
}

export function overlaps(left: RootIdentity, right: RootIdentity): boolean {
  return (
    contains(left.canonical, right.canonical) ||
    contains(right.canonical, left.canonical) ||
    left.ancestors.includes(right.physical) ||
    right.ancestors.includes(left.physical)
  );
}

export function verifyRoot(root: RootIdentity): boolean {
  try {
    const current = identifyRoot(root.root);
    return current.physical === root.physical && current.canonical === root.canonical;
  } catch {
    return false;
  }
}

/** Background probes use async I/O and a finite deadline so unavailable
 * volumes cannot hold the Node event loop or a source publication lock. */
export async function withinIoBudget<T>(work: Promise<T>, milliseconds = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Filesystem probe timed out")),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
