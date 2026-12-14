/**
 * Shared pure filename and relative-path matching used by Quick Open, Chat `@`,
 * Project Search, and Agent `search_project`.
 *
 * Each entry keeps its own tie-breakers (e.g. open files first in `@`, fuzzy
 * subsequence matching in Quick Open) while sharing normalization, acronym
 * matching, and tier ordering from one place.
 */

export interface FilePathMatch {
  /** Coarse match tier (0 = exact basename, 1 = basename prefix, 2 = basename
   *  substring, 3 = word initials, 4 = path prefix, 5 = path substring,
   *  6 = fuzzy basename, 7 = fuzzy path). Lower is better. */
  readonly tier: number;
  /** Fine-grained score (higher is better) for ranking within or across tiers. */
  readonly score: number;
}

export interface FilePathMatchOptions {
  /** Allow ordered non-contiguous subsequence matching (used by Quick Open). */
  readonly allowFuzzy?: boolean;
}

/** Normalize text for punctuation/whitespace-insensitive matching
 *  (e.g. `QuarterlyFinancial` matches `Quarterly Financial Report.md`). */
export function normalizeCompactMatchText(value: string): string {
  return value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[\p{M}\p{P}\p{Z}]+/gu, '');
}

function basenameOf(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/');
  return slash === -1 ? relativePath : relativePath.slice(slash + 1);
}

function stemOf(basename: string): string {
  const dot = basename.lastIndexOf('.');
  return dot > 0 ? basename.slice(0, dot) : basename;
}

/** Leading characters of words in a filename (`Quarterly Financial Report.md`
 *  -> `qfr`, `myCamelCase.ts` -> `mcc`). */
function wordInitials(basename: string): string {
  const stem = stemOf(basename).normalize('NFKD').replace(/\p{M}+/gu, '');
  const tokens = stem
    .replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu, '$1 $2')
    .split(/[\p{P}\p{Z}_-]+/u)
    .filter(Boolean);
  let initials = '';
  for (const token of tokens) {
    const first = Array.from(token)[0];
    if (first) initials += first.toLowerCase();
  }
  return initials;
}

function fuzzySubsequenceScore(value: string, query: string): number | null {
  const candidate = value.toLowerCase();
  const expected = query.toLowerCase();
  let previous = -2;
  let cursor = 0;
  let score = 0;

  for (const character of expected) {
    const match = candidate.indexOf(character, cursor);
    if (match === -1) return null;
    score += match === previous + 1 ? 12 : 2;
    score += Math.max(0, 8 - match);
    previous = match;
    cursor = match + 1;
  }

  return score - candidate.length / 100;
}

/** Match a folder-relative path against a user or agent query. Returns null
 *  when the query is empty or does not match. */
export function matchFilePath(
  relativePath: string,
  query: string,
  options: FilePathMatchOptions = {},
): FilePathMatch | null {
  const trimmed = query.trim();
  if (!trimmed) return null;

  const basename = basenameOf(relativePath);
  const stem = stemOf(basename);
  const lowerBase = basename.toLowerCase();
  const lowerStem = stem.toLowerCase();
  const lowerPath = relativePath.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();

  const compactBase = normalizeCompactMatchText(basename);
  const compactStem = normalizeCompactMatchText(stem);
  const compactPath = normalizeCompactMatchText(relativePath);
  const compactQuery = normalizeCompactMatchText(trimmed);

  const basePenalty = basename.length / 1000;
  const pathPenalty = relativePath.length / 1000;

  // Tier 0: exact basename or stem match.
  if (
    lowerBase === lowerQuery ||
    lowerStem === lowerQuery ||
    (compactQuery !== '' && (compactBase === compactQuery || compactStem === compactQuery))
  ) {
    return { tier: 0, score: 1000 - basePenalty };
  }

  // Tier 1: basename prefix match.
  if (
    lowerBase.startsWith(lowerQuery) ||
    (compactQuery !== '' && compactBase.startsWith(compactQuery))
  ) {
    return { tier: 1, score: 800 - basePenalty };
  }

  // Tier 2: basename substring match.
  if (
    lowerBase.includes(lowerQuery) ||
    (compactQuery !== '' && compactBase.includes(compactQuery))
  ) {
    return { tier: 2, score: 600 - basePenalty };
  }

  // Tier 3: basename word-initials / acronym match (e.g. `qfr` -> Quarterly Financial Report.md).
  if (compactQuery.length >= 2) {
    const initials = wordInitials(basename);
    if (initials.length >= compactQuery.length) {
      if (initials.startsWith(compactQuery)) {
        return { tier: 3, score: 480 - basePenalty };
      }
      if (initials.includes(compactQuery)) {
        return { tier: 3, score: 450 - basePenalty };
      }
    }
  }

  // Tier 4: relative path prefix match.
  if (
    lowerPath.startsWith(lowerQuery) ||
    (compactQuery !== '' && compactPath.startsWith(compactQuery))
  ) {
    return { tier: 4, score: 350 - pathPenalty };
  }

  // Tier 5: relative path substring match.
  if (
    lowerPath.includes(lowerQuery) ||
    (compactQuery !== '' && compactPath.includes(compactQuery))
  ) {
    return { tier: 5, score: 300 - pathPenalty };
  }

  if (options.allowFuzzy) {
    const baseFuzzy = fuzzySubsequenceScore(basename, trimmed);
    if (baseFuzzy !== null) {
      return { tier: 6, score: 100 + baseFuzzy };
    }
    const pathFuzzy = fuzzySubsequenceScore(relativePath, trimmed);
    if (pathFuzzy !== null) {
      return { tier: 7, score: pathFuzzy };
    }
  }

  return null;
}

export function rankFilePaths<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  query: string,
  options: FilePathMatchOptions & { readonly limit?: number } = {},
): T[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const scored: Array<{ basename: string; item: T; match: FilePathMatch; path: string }> = [];
  for (const item of items) {
    const path = pathOf(item);
    const match = matchFilePath(path, trimmed, options);
    if (!match) continue;
    scored.push({ basename: basenameOf(path), item, match, path });
  }
  scored.sort(
    (left, right) =>
      left.match.tier - right.match.tier ||
      right.match.score - left.match.score ||
      left.basename.localeCompare(right.basename, undefined, { sensitivity: 'base' }) ||
      left.path.localeCompare(right.path, undefined, { sensitivity: 'base' }),
  );
  const limited = options.limit == null ? scored : scored.slice(0, options.limit);
  return limited.map((entry) => entry.item);
}
