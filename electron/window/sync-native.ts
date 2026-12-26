import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";

const root = z.string().min(1).max(4096);
const relative = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.includes("\\") &&
      !value.includes("\0") &&
      value
        .split("/")
        .every((part) => part && part !== "." && part !== ".." && !part.includes(":")),
  );
const subject = z.object({ root, path: relative.nullable() });
const trash = z.object({
  root,
  path: relative,
  physical: z.string(),
  identity: z.string(),
  version: z.string(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const request = z.discriminatedUnion("kind", [
  subject.extend({ kind: z.literal("check") }),
  trash.extend({ kind: z.literal("trash") }),
]);
function physical(stat: fs.BigIntStats) {
  const birth =
    ["darwin", "win32"].includes(process.platform) && stat.birthtimeNs > 0n
      ? ":" + stat.birthtimeNs
      : "";
  return `${stat.dev}:${stat.ino}${birth}`;
}
function observation(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Private Node-to-main capability. Check every physical component again immediately before native Trash. */
export function createSyncNative(options: {
  cleanEditors: (root: string, relative: string | null) => Promise<boolean>;
  trashItem: (absolute: string) => Promise<void>;
}) {
  return async (input: unknown, signal: AbortSignal): Promise<boolean> => {
    const parsed = request.safeParse(input);
    if (!parsed.success || !path.isAbsolute(parsed.data.root)) return false;
    const data = parsed.data;
    if (!(await options.cleanEditors(data.root, data.path)) || signal.aborted) return false;
    if (data.kind === "check") return true;
    const verified = () => {
      const folder = fs.statSync(data.root, { bigint: true });
      if (!folder.isDirectory() || physical(folder) !== data.physical)
        throw new Error("Sync root changed");
      let absolute = data.root;
      for (const part of data.path.split("/")) {
        if (!fs.readdirSync(absolute).includes(part)) throw new Error("Sync path changed");
        absolute = path.join(absolute, part);
        const stat = fs.lstatSync(absolute, { bigint: true });
        if (stat.isSymbolicLink() || stat.dev !== folder.dev)
          throw new Error("Unverified Sync path");
      }
      const stat = fs.lstatSync(absolute, { bigint: true });
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        stat.size > 50_000_000n ||
        physical(stat) !== data.identity ||
        observation(stat) !== data.version
      )
        throw new Error("Sync file changed");
      return absolute;
    };
    try {
      const absolute = verified();
      const handle = await fs.promises.open(
        absolute,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat({ bigint: true });
        if (physical(stat) !== data.identity || observation(stat) !== data.version) return false;
        const bytes = await handle.readFile();
        if (crypto.createHash("sha256").update(bytes).digest("hex") !== data.digest) return false;
      } finally {
        await handle.close();
      }
      if (
        !(await options.cleanEditors(data.root, data.path)) ||
        signal.aborted ||
        verified() !== absolute
      )
        return false;
      await options.trashItem(absolute);
      return true;
    } catch {
      return false;
    }
  };
}
