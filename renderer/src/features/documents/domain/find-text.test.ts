import { describe, expect, it } from 'vite-plus/test';

import { findTextMatches } from './find-text';

describe('Find text matching', () => {
  it('finds occurrences with case and whole-word options', () => {
    const malformed = '{"Alpha": 1, "alpha_beta": 2, "alpha":';
    expect(findTextMatches(malformed, 'alpha', { caseSensitive: false, wholeWord: false })).toEqual(
      [
        { from: 2, to: 7 },
        { from: 14, to: 19 },
        { from: 31, to: 36 },
      ],
    );
    expect(findTextMatches(malformed, 'alpha', { caseSensitive: false, wholeWord: true })).toEqual([
      { from: 2, to: 7 },
      { from: 31, to: 36 },
    ]);
    expect(
      findTextMatches('Plan planner PLAN', 'Plan', { caseSensitive: true, wholeWord: false }),
    ).toEqual([{ from: 0, to: 4 }]);
  });

  it('keeps offsets after a letter whose lowercase form is longer', () => {
    const text = 'İzmir, İstanbul, Ankara';
    for (const wholeWord of [false, true]) {
      expect(findTextMatches(text, 'ankara', { caseSensitive: false, wholeWord })).toEqual([
        { from: 17, to: 23 },
      ]);
      expect(findTextMatches(text, 'İstanbul', { caseSensitive: false, wholeWord })).toEqual([
        { from: 7, to: 15 },
      ]);
    }
  });

  it('reads regular expression syntax in a query as text', () => {
    expect(
      findTextMatches('a.b axb (A.B) c:\\d', 'a.b', { caseSensitive: false, wholeWord: false }),
    ).toEqual([
      { from: 0, to: 3 },
      { from: 9, to: 12 },
    ]);
    expect(
      findTextMatches('x[0] $1 {} c:\\d', 'c:\\d', { caseSensitive: true, wholeWord: false }),
    ).toEqual([{ from: 11, to: 15 }]);
  });

  it('finds nothing for an empty query', () => {
    expect(findTextMatches('text', '', { caseSensitive: false, wholeWord: false })).toEqual([]);
  });
});
