import { isShortcutsFilePath } from "../../shared/protocols/http/prompt-shortcuts.ts";
import { INDEX_EXCLUDED_DIRS } from "../indexable.ts";
import { isSensitiveAgentReadPath } from "../sensitive-path.ts";

export const MAX_CLOUD_UPLOAD_FILE_BYTES = 50_000_000;
const MAX_CLOUD_UPLOAD_PATH_BYTES = 2048;
const MAX_SEGMENT_BYTES = 255;
const excluded = new Set([...INDEX_EXCLUDED_DIRS].map((name) => name.toLowerCase()));
excluded.add("thumbs.db");
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i;

// Sync may carry generated recovery copies privately. Keep them out of public snapshots and Share.
const recoverySuffix = /(?: \(conflict \d{4}-\d{2}-\d{2} [A-Za-z0-9_-]+(?: \d+)?\)| \(restored [0-9a-f]{8}\)| \(mobile conflict [0-9a-f]{1,8}\))(?:\.[^/]*)?$/i;
const recoveredName = /^Recovered Sync file [0-9a-f]{32}(?:\.[^/]*)?$/i;
export function isRecoveryName(part: string): boolean {
  return recoverySuffix.test(part) || recoveredName.test(part);
}

export type CloudUploadProfile = "sync" | "publish";
export type PathDisposition = "eligible" | "excluded" | "nonportable" | "placeholder";

/** Keep this lexical contract aligned with the cloud API's path-v1 rules.
 * Native spelling remains the filesystem authority. Wire keys are always NFC. */
export function pathDisposition(
  relative: string,
  profile: CloudUploadProfile = "sync",
): PathDisposition {
  const normalized = relative.normalize("NFC");
  const segments = normalized.split("/");
  if (
    !relative ||
    /[\\\x00-\x1f\x7f-\x9f]/.test(normalized) ||
    /[\uD800-\uDFFF]/u.test(normalized) ||
    Buffer.byteLength(normalized) > MAX_CLOUD_UPLOAD_PATH_BYTES ||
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
  // Publish alone accepts exact `.shortcuts.json` at root or depth 1; Sync stays unchanged.
  const allowShortcutsFile = profile === "publish" && isShortcutsFilePath(normalized);
  if (
    segments.some(
      (part, index) =>
        (profile === "publish" && isRecoveryName(part)) ||
        (part.startsWith(".") && !(allowShortcutsFile && index === segments.length - 1)) ||
        part.toLowerCase().endsWith(".nosync") ||
        excluded.has(part.toLowerCase()),
    ) ||
    isSensitiveAgentReadPath(normalized)
  )
    return "excluded";
  return "eligible";
}

export function wirePath(relative: string, profile: CloudUploadProfile = "sync"): string {
  if (pathDisposition(relative, profile) !== "eligible") {
    throw new Error(profile === "publish" ? "Ineligible Publish path" : "Ineligible Sync path");
  }
  return relative.normalize("NFC");
}

/** iCloud may evict a file or directory into either name. An unverified
 * placeholder spelling is only used as a conservative protection hint. */
export function placeholderTarget(
  relative: string,
  profile: CloudUploadProfile = "sync",
): string | null {
  const parts = relative.split("/");
  const index = parts.findIndex((part) => /\.icloud$/i.test(part));
  if (index < 0) return null;
  const name = parts[index]!.slice(0, -7).replace(/^\./, "");
  const target = [...parts.slice(0, index), name].join("/");
  return pathDisposition(target, profile) === "eligible" ? target : null;
}
