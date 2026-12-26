import { INDEX_EXCLUDED_DIRS } from "../indexable.ts";
import { isSensitiveAgentReadPath } from "../sensitive-path.ts";

export const MAX_SYNC_FILE_BYTES = 50_000_000;
const MAX_SYNC_PATH_BYTES = 2048;
const MAX_SEGMENT_BYTES = 255;
const excluded = new Set([...INDEX_EXCLUDED_DIRS].map((name) => name.toLowerCase()));
excluded.add("thumbs.db");
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i;

export type PathDisposition = "eligible" | "excluded" | "nonportable" | "placeholder";

/** Keep this lexical contract aligned with the API's path-v1 examples. Native
 * spelling remains the filesystem authority. Wire keys are always NFC. */
export function pathDisposition(relative: string): PathDisposition {
  const normalized = relative.normalize("NFC");
  const segments = normalized.split("/");
  if (
    !relative ||
    /[\\\x00-\x1f\x7f-\x9f]/.test(normalized) ||
    /[\uD800-\uDFFF]/u.test(normalized) ||
    Buffer.byteLength(normalized) > MAX_SYNC_PATH_BYTES ||
    segments.length > 64 ||
    segments.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        Buffer.byteLength(part) > MAX_SEGMENT_BYTES ||
        /[<>:"|?*]/.test(part) ||
        /[. ]$/.test(part) ||
        deviceName.test(part.split(".")[0]!.trimEnd()),
    )
  )
    return "nonportable";
  if (segments.some((part) => part.toLowerCase().endsWith(".icloud"))) return "placeholder";
  if (
    segments.some(
      (part) =>
        part.startsWith(".") ||
        part.toLowerCase().endsWith(".nosync") ||
        excluded.has(part.toLowerCase()),
    ) ||
    isSensitiveAgentReadPath(normalized)
  )
    return "excluded";
  return "eligible";
}

export function wirePath(relative: string): string {
  if (pathDisposition(relative) !== "eligible") throw new Error("Ineligible Sync path");
  return relative.normalize("NFC");
}

/** iCloud may evict a file or directory into either name. An unverified
 * placeholder spelling is only used as a conservative protection hint. */
export function placeholderTarget(relative: string): string | null {
  const parts = relative.split("/");
  const index = parts.findIndex((part) => /\.icloud$/i.test(part));
  if (index < 0) return null;
  const name = parts[index]!.slice(0, -7).replace(/^\./, "");
  const target = [...parts.slice(0, index), name].join("/");
  return pathDisposition(target) === "eligible" ? target : null;
}

function truncateUtf8(value: string, limit: number): string {
  let result = "",
    bytes = 0;
  for (const character of value) {
    const length = Buffer.byteLength(character);
    if (bytes + length > limit) break;
    result += character;
    bytes += length;
  }
  return result;
}
/** Keep a distinct copy portable even when the original leaf or path uses
 * the entire byte budget. Extremely deep paths fall back to the project root. */
export function copyPath(relative: string, suffix: string): string {
  const split = relative.lastIndexOf("/");
  let parent = split < 0 ? "" : relative.slice(0, split + 1);
  const leaf = relative.slice(split + 1);
  const dot = leaf.lastIndexOf(".");
  const rawExtension = dot > 0 ? leaf.slice(dot) : "";
  const extension = truncateUtf8(rawExtension, 48).replace(/[. ]+$/, "");
  const stem = dot > 0 ? leaf.slice(0, dot) : leaf;
  let remaining =
    Math.min(255, 2048 - Buffer.byteLength(parent)) - Buffer.byteLength(suffix + extension);
  if (remaining < 4) {
    parent = "";
    remaining = 255 - Buffer.byteLength(suffix + extension);
  }
  const result = parent + (truncateUtf8(stem, remaining) || "File") + suffix + extension;
  wirePath(result);
  return result;
}
