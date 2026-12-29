import fs from "node:fs";
import path from "node:path";
import { filesystemPath } from "../filesystem-path.ts";

export interface RootIdentity {
  root: string;
  canonical: string;
  physical: string;
  ancestors: string[];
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

/** Version evidence from the stable read. */
export function fileObservationVersion(stat: fs.BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Native realpath resolves symlinks, junctions and Windows short names.
 * Record ancestor identities as well as spellings for physical aliases. */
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
