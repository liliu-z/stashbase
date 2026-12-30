import { fileCapabilitiesForPath } from "../../shared/file-formats.ts";
import { SHARE_CANDIDATE_SAMPLE_SIZE, SHARE_MAX_TEXT_BYTES, type ShareCandidates } from "../../shared/protocols/http/file-sync-share.ts";
import { pathDisposition, wirePath } from "../cloud-upload/policy.ts";

export {
  MAX_CLOUD_UPLOAD_FILE_BYTES as MAX_SYNC_FILE_BYTES,
  pathDisposition,
  placeholderTarget,
  wirePath,
} from "../cloud-upload/policy.ts";

// Scope v1 potential exposure for local review only. The cloud decides the
// exact included inventory. Keep name rules aligned with its share-policy.ts.
const shareInstruction = /^(?:agents(?:\.override)?|claude(?:\.local)?|context|gemini|skill)\.md$/i;
const shareRecovery = /(?: \(conflict \d{4}-\d{2}-\d{2} [A-Za-z0-9_-]+(?: \d+)?\)| \(restored [0-9a-f]{8}\)| \(mobile conflict [0-9a-f]{1,8}\))(?:\.[^/]*)?$/i;
const shareRecovered = /^Recovered Sync file [0-9a-f]{32}(?:\.[^/]*)?$/i;

export function addPotentialShareCandidate(view: ShareCandidates, path: string, size: number): boolean {
  const format = fileCapabilitiesForPath(path)?.id;
  if ((format !== "markdown" && format !== "plain-text") ||
    !Number.isSafeInteger(size) || size < 0 || size > SHARE_MAX_TEXT_BYTES ||
    pathDisposition(path) !== "eligible" ||
    path.split("/").some((part) => shareInstruction.test(part) || shareRecovery.test(part) || shareRecovered.test(part)))
    return false;
  view.count++;
  if (view.paths.length < SHARE_CANDIDATE_SAMPLE_SIZE) view.paths.push(path);
  return true;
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
