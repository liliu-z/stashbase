import fs from "node:fs";
import path from "node:path";
import { filesystemPath } from "../filesystem-path.ts";
import { contentDigest } from "./digest.ts";
import {
  MAX_CLOUD_UPLOAD_FILE_BYTES,
  pathDisposition,
  type CloudUploadProfile,
} from "./policy.ts";
import {
  directoryId,
  entryIdentity,
  fileIdentity,
  fileObservationVersion,
  type RootIdentity,
} from "./root-identity.ts";

const MAX_DEPTH = 64;

export type DiscoveryEntry = {
  relative: string;
  kind: "file" | "directory" | "skipped" | "unavailable";
  identity?: string;
  reason?: "excluded" | "nonportable" | "placeholder" | "special";
};

export interface DiscoverOptions {
  profile?: CloudUploadProfile;
  permitted?: (relative: string) => boolean;
}

/** Yield one entry at a time, keeping only one bounded-depth directory stack.
 * A caller can suspend after a finite slice and continue on the next turn. */
export async function* discoverFiles(
  root: RootIdentity,
  options: DiscoverOptions = {},
): AsyncGenerator<DiscoveryEntry> {
  const profile = options.profile ?? "sync";
  const permitted = options.permitted ?? (() => true);

  async function* walk(relative: string, depth: number): AsyncGenerator<DiscoveryEntry> {
    if (depth > MAX_DEPTH) {
      yield { relative, kind: "unavailable" };
      return;
    }
    if (relative && !permitted(relative)) {
      yield { relative, kind: "skipped", reason: "excluded" };
      return;
    }
    const directory = relative ? filesystemPath.join(root.root, relative) : root.root;
    try {
      // Do not traverse a substituted directory or a mount beneath the root.
      const stat = relative
        ? await fs.promises.lstat(directory, { bigint: true })
        : await fs.promises.stat(directory, { bigint: true });
      const actual = await fs.promises.realpath(directory);
      const expected = relative ? filesystemPath.join(root.canonical, relative) : root.canonical;
      if (
        !stat.isDirectory() ||
        String(stat.dev) !== root.physical.split(":")[0] ||
        (await filesystemPath.identityAsync(actual)) !==
          (await filesystemPath.identityAsync(expected))
      ) {
        yield { relative, kind: "unavailable" };
        return;
      }
      if (relative && !permitted(relative)) {
        yield { relative, kind: "skipped", reason: "excluded" };
        return;
      }
      if (relative) yield { relative, kind: "directory", identity: directoryId(stat) };
      const entries = await fs.promises.opendir(directory);
      for await (const entry of entries) {
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        const disposition = pathDisposition(child, profile);
        if (disposition !== "eligible" || !permitted(child)) {
          yield {
            relative: child,
            kind: "skipped",
            reason: disposition === "eligible" ? "excluded" : disposition,
          };
          continue;
        }
        if (entry.isDirectory()) {
          yield* walk(child, depth + 1);
        } else if (entry.isFile()) yield { relative: child, kind: "file" };
        else yield { relative: child, kind: "skipped", reason: "special" };
      }
    } catch {
      yield { relative, kind: "unavailable" };
    }
  }
  yield* walk("", 0);
}

/** Verify each path component with lstat (including intermediate links) and
 * ensure it stays on the reserved device. Never open placeholders/links. */
async function verifiedEntry(
  root: RootIdentity,
  relative: string,
): Promise<{ absolute: string; stat: fs.BigIntStats } | null> {
  const parts = relative.split("/");
  if (
    !relative ||
    parts.some((part) => !part || part === "." || part === "..") ||
    relative.includes("\\") ||
    path.posix.isAbsolute(relative)
  )
    throw new Error("Invalid Sync path");
  const rootStat = await fs.promises.stat(root.root, { bigint: true });
  if (!rootStat.isDirectory() || directoryId(rootStat) !== root.physical)
    throw new Error("Unverified Sync root");
  let absolute = root.root;
  for (const [index, part] of parts.entries()) {
    absolute = filesystemPath.join(absolute, part);
    let stat: fs.BigIntStats;
    try {
      stat = await fs.promises.lstat(absolute, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && index === parts.length - 1)
        return null;
      throw error;
    }
    if (stat.isSymbolicLink() || String(stat.dev) !== root.physical.split(":")[0])
      throw new Error("Unverified Sync path");
    if (index === parts.length - 1) return { absolute, stat };
    if (!stat.isDirectory()) throw new Error("Unverified Sync parent");
  }
  throw new Error("Invalid Sync path");
}

/** Recheck a reviewed file without re-reading its contents, including parent and root identity. */
export async function matchesReviewedFile(root: RootIdentity, relative: string, version: string): Promise<boolean> {
  try {
    const entry = await verifiedEntry(root, relative);
    return !!entry && entry.stat.isFile() && entry.stat.nlink === 1n && fileObservationVersion(entry.stat) === version;
  } catch {
    return false;
  }
}

function sameVersion(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return fileObservationVersion(a) === fileObservationVersion(b);
}

export interface StableFile {
  bytes: Uint8Array;
  digest: string;
  identity: string;
  version: string;
}

export class CloudFileUnavailableError extends Error {
  constructor(readonly reason: "oversized" | "placeholder" | "special") {
    super("Sync file unavailable");
  }
}

export function isUnmaterializedPlaceholderStat(stat: Pick<fs.BigIntStats, "size" | "blocks">): boolean {
  // libuv leaves st_blocks at 0n on Windows for ordinary NTFS files.
  return process.platform !== "win32" && stat.size > 0n && stat.blocks === 0n;
}

export async function readStableFile(
  root: RootIdentity,
  relative: string,
  maxBytes = MAX_CLOUD_UPLOAD_FILE_BYTES,
): Promise<StableFile | null> {
  const entry = await verifiedEntry(root, relative);
  if (!entry) return null;
  const { absolute, stat } = entry;
  // Multiple links and unmaterialized/sparse entries are held for review.
  if (!stat.isFile() || stat.nlink !== 1n) throw new CloudFileUnavailableError("special");
  if (stat.size > BigInt(maxBytes)) throw new CloudFileUnavailableError("oversized");
  if (isUnmaterializedPlaceholderStat(stat)) throw new CloudFileUnavailableError("placeholder");
  const handle = await fs.promises.open(
    absolute,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!sameVersion(stat, await handle.stat({ bigint: true })))
      throw new Error("Sync source changed");
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        Math.min(bytes.length - offset, 64 * 1024),
        offset,
      );
      if (!bytesRead) throw new Error("Sync source changed");
      offset += bytesRead;
    }
    const after = await verifiedEntry(root, relative);
    if (
      !after ||
      !sameVersion(stat, await handle.stat({ bigint: true })) ||
      !sameVersion(stat, after.stat)
    )
      throw new Error("Sync source changed");
    return {
      bytes,
      digest: contentDigest(bytes),
      identity: fileIdentity(stat),
      version: fileObservationVersion(stat),
    };
  } finally {
    await handle.close();
  }
}

/** Owned by a single inventory scan. Keep only a bounded set of stable
 * directory listings, never the result of a file identity check. */
export class ScanDirectoryNames {
  private readonly entries = new Map<string, { version: string; names: Set<string> }>();
  private count = 0;

  async read(parent: string, part: string): Promise<ReadonlySet<string>> {
    const version = fileObservationVersion(await fs.promises.lstat(parent, { bigint: true }));
    const cached = this.entries.get(parent);
    if (cached?.version === version && cached.names.has(part)) return cached.names;
    if (cached) {
      this.entries.delete(parent);
      this.count -= cached.names.size;
    }
    const names = new Set(await fs.promises.readdir(parent));
    if (version !== fileObservationVersion(await fs.promises.lstat(parent, { bigint: true })))
      throw new Error("Sync directory changed");
    if (this.entries.size >= 32 || this.count + names.size > 100_000) {
      this.entries.clear();
      this.count = 0;
    }
    if (names.size <= 100_000) {
      this.entries.set(parent, { version, names });
      this.count += names.size;
    }
    return names;
  }
}

/** Readdir spelling is presentation authority. Case/Unicode folding only
 * identifies candidates; every chosen directory entry must match the inode
 * reached through the journal spelling. */
export async function verifiedSpelling(
  root: RootIdentity,
  relative: string,
  identity: string,
  directories?: ScanDirectoryNames,
): Promise<string> {
  const initial = await verifiedEntry(root, relative);
  if (!initial || entryIdentity(initial.stat) !== identity)
    throw new Error("Sync path identity changed");
  let parent = root.root;
  const actual: string[] = [];
  for (const part of relative.split("/")) {
    const wanted = await fs.promises.lstat(path.join(parent, part), {
      bigint: true,
    });
    const wantedId = entryIdentity(wanted);
    const names = directories
      ? await directories.read(parent, part)
      : new Set(await fs.promises.readdir(parent));
    // Native filesystems can equate aliases outside JS case mappings.
    let candidates: Iterable<string> = [part];
    if (!names.has(part)) {
      const native = path.basename(await fs.promises.realpath(path.join(parent, part)));
      candidates = names.has(native) ? [native] : names;
    }
    const matches: string[] = [];
    for (const candidate of candidates)
      try {
        const stat = await fs.promises.lstat(path.join(parent, candidate), {
          bigint: true,
        });
        if (entryIdentity(stat) === wantedId) matches.push(candidate);
      } catch {
        /* An alias must actually refer to the same regular entry. */
      }
    if (matches.length !== 1) throw new Error("Ambiguous Sync path spelling");
    actual.push(matches[0]!);
    parent = path.join(parent, matches[0]!);
  }
  const result = actual.join("/"),
    verified = await verifiedEntry(root, result);
  if (!verified || entryIdentity(verified.stat) !== identity)
    throw new Error("Sync path identity changed");
  return result;
}
