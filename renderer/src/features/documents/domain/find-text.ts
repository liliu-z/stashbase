/** The one Find match loop every text viewer searches with. */
import type { FindOptions } from './location';

export interface TextRange {
  from: number;
  to: number;
}

function isWordBoundary(text: string, index: number): boolean {
  const character = text[index];
  return character === undefined || !/[\p{L}\p{N}_]/u.test(character);
}

/** Non-overlapping occurrences of `query` in `text`, in order. A viewer that
 *  folds its text (PDF punctuation, for one) passes the folded pair in. */
export function findTextMatches(text: string, query: string, options: FindOptions): TextRange[] {
  if (!query) return [];
  // Case is folded by the pattern, never by lowercasing the text: `İ` lowercases
  // to two characters, which would shift every offset after it.
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(escaped, options.caseSensitive ? 'gu' : 'giu');
  const matches: TextRange[] = [];
  for (const match of text.matchAll(pattern)) {
    const from = match.index;
    const to = from + match[0].length;
    if (!options.wholeWord || (isWordBoundary(text, from - 1) && isWordBoundary(text, to))) {
      matches.push({ from, to });
    }
  }
  return matches;
}
