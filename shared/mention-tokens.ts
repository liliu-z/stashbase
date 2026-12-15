/**
 * Shared boundary rules for exact `@path` file mentions across server rename
 * cascades, scheduled task forms, and the composer editor.
 *
 * A mention may sit inside quotes, parentheses, or before sentence punctuation
 * (`@draft.md.`, `审阅 @draft.md。`, `(@draft.md)`), while rejecting email-like
 * prefixes (`user@draft.md`) and longer path continuations (`@draft.md.bak`,
 * `@draft.md-2`, `@docs/a.md` when checking `docs`).
 */

export interface MentionTokenRun {
  /** Inclusive start offset of `@` in the source text. */
  from: number;
  /** Exclusive end offset after the path in the source text. */
  to: number;
  /** The matched project-relative path (without the leading `@`). */
  path: string;
}

const INVALID_LEADING_CHAR = /[A-Za-z0-9._%+\-/\\@]/u;
const PATH_CONTINUATION_CHAR = /[\p{L}\p{N}_\-/\\]/u;
const TRAILING_DELIMITER_CHAR = /[,;:!?)}\]>\uFF09\u3011\u3009\u300B\u300D\u300F"'“”‘’、，。！？；：…—–]/u;

function hasMentionLeadingBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  return !INVALID_LEADING_CHAR.test(text[atIndex - 1]!);
}

function hasMentionTrailingBoundary(text: string, endIndex: number): boolean {
  if (endIndex >= text.length) return true;
  const next = text[endIndex]!;
  if (/\s/u.test(next)) return true;
  if (next === '.') {
    const afterDot = text[endIndex + 1];
    return afterDot === undefined || !PATH_CONTINUATION_CHAR.test(afterDot);
  }
  return TRAILING_DELIMITER_CHAR.test(next);
}

/** Locate every non-overlapping `@path` mention for `paths`, left to right,
 *  keeping the earliest and longest match when candidate paths overlap. */
export function findMentionTokenRuns(
  text: string,
  paths: readonly string[],
): MentionTokenRun[] {
  if (!text || paths.length === 0) return [];
  const uniquePaths = new Set<string>();
  const runs: MentionTokenRun[] = [];
  for (const candidate of paths) {
    if (!candidate || uniquePaths.has(candidate)) continue;
    uniquePaths.add(candidate);
    const needle = `@${candidate}`;
    let searchFrom = 0;
    while (searchFrom <= text.length - needle.length) {
      const from = text.indexOf(needle, searchFrom);
      if (from < 0) break;
      const to = from + needle.length;
      if (hasMentionLeadingBoundary(text, from) && hasMentionTrailingBoundary(text, to)) {
        runs.push({ from, path: candidate, to });
      }
      searchFrom = from + 1;
    }
  }
  runs.sort((a, b) => a.from - b.from || b.to - a.to);
  const kept: MentionTokenRun[] = [];
  let coveredTo = -1;
  for (const run of runs) {
    if (run.from < coveredTo) continue;
    kept.push(run);
    coveredTo = run.to;
  }
  return kept;
}

/** Whether `text` already contains an exact `@path` mention token. */
export function hasMentionToken(text: string, targetPath: string): boolean {
  return findMentionTokenRuns(text, [targetPath]).length > 0;
}

/** Rewrite every exact `@oldPath` mention in `text` using `renames`. */
export function replaceMentionTokens(
  text: string,
  renames: ReadonlyMap<string, string>,
): string {
  if (!text || renames.size === 0) return text;
  const runs = findMentionTokenRuns(text, [...renames.keys()]);
  if (runs.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const run of runs) {
    const nextPath = renames.get(run.path);
    if (!nextPath || nextPath === run.path) continue;
    out += text.slice(cursor, run.from);
    out += `@${nextPath}`;
    cursor = run.to;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

/** Remove every exact `@targetPath` mention from `text`, collapsing at most one
 *  adjacent space so surrounding prose stays tidy. */
export function removeMentionToken(text: string, targetPath: string): string {
  const runs = findMentionTokenRuns(text, [targetPath]);
  if (runs.length === 0) return text;
  let out = text;
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (out[run.to] === ' ') {
      out = out.slice(0, run.from) + out.slice(run.to + 1);
    } else if (run.from > 0 && /\s/u.test(out[run.from - 1]!)) {
      out = out.slice(0, run.from - 1) + out.slice(run.to);
    } else {
      out = out.slice(0, run.from) + out.slice(run.to);
    }
  }
  return out;
}
