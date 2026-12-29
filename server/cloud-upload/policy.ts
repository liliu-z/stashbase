import { INDEX_EXCLUDED_DIRS } from "../indexable.ts";
import { isSensitiveAgentReadPath } from "../sensitive-path.ts";

export const MAX_CLOUD_UPLOAD_FILE_BYTES = 50_000_000;
const MAX_CLOUD_UPLOAD_PATH_BYTES = 2048;
const MAX_SEGMENT_BYTES = 255;
const excluded = new Set([...INDEX_EXCLUDED_DIRS].map((name) => name.toLowerCase()));
excluded.add("thumbs.db");
/** Private workspace instructions that stay in private Cloud Sync but are
 * excluded by default from public Publications. */
const publishExcluded = new Set(["agents.md", "claude.md"]);
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i;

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
  if (
    segments.some(
      (part) =>
        part.startsWith(".") ||
        part.toLowerCase().endsWith(".nosync") ||
        excluded.has(part.toLowerCase()) ||
        (profile === "publish" && publishExcluded.has(part.toLowerCase())),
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
