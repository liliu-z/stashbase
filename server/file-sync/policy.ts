import { wirePath } from "../cloud-upload/policy.ts";

export {
  MAX_CLOUD_UPLOAD_FILE_BYTES as MAX_SYNC_FILE_BYTES,
  pathDisposition,
  placeholderTarget,
  wirePath,
} from "../cloud-upload/policy.ts";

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
