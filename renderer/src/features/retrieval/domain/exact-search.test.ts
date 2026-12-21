import { describe, expect, it } from 'vite-plus/test';

import {
  exactSearchFileId,
  exactSearchNavigationIntent,
  exactSearchOccurrences,
  exactSearchSegments,
  type ExactSearchFile,
} from './exact-search';

describe('exact search domain', () => {
  const file: ExactSearchFile = {
    id: '/project/research\u0000notes/answer.md',
    matches: [
      {
        line: 7,
        ranges: [
          { end: 10, start: 4 },
          { end: 24, start: 18 },
        ],
        text: 'The answer keeps answer.',
      },
    ],
    source: { folderPath: '/project/research', path: 'notes/answer.md' },
    totalMatches: 1,
  };

  it('keeps source identity folder-qualified inside one Folder', () => {
    expect(exactSearchFileId(file.source)).toBe('/project/research\u0000notes/answer.md');
    const occurrences = exactSearchOccurrences(file);
    expect(occurrences).toHaveLength(2);
    const second = occurrences[1];
    if (!second) throw new Error('Expected a second occurrence.');
    expect(
      exactSearchNavigationIntent(second, {
        caseSensitive: false,
        folderPath: '/project/research',
        query: 'answer',
        wholeWord: false,
      }),
    ).toEqual({
      source: file.source,
      target: {
        caseSensitive: false,
        line: 7,
        occurrenceIndex: 1,
        query: 'answer',
        wholeWord: false,
      },
      type: 'open-search-source',
    });
  });

  it('tracks page-local occurrence indexes per PDF page alongside file-wide indexes', () => {
    const pdfFile: ExactSearchFile = {
      id: '/project/research\u0000papers/guide.pdf',
      matches: [
        { line: 4, ranges: [{ end: 13, start: 9 }], text: 'unpaged hit' },
        { line: 10, pdfPage: 1, ranges: [{ end: 17, start: 4 }], text: 'the complete viva bank' },
        {
          line: 25,
          pdfPage: 3,
          ranges: [
            { end: 13, start: 0 },
            { end: 30, start: 17 },
          ],
          text: 'complete viva and complete viva',
        },
        { line: 80, pdfPage: 22, ranges: [{ end: 13, start: 0 }], text: 'complete viva section' },
        { line: 92, pdfPage: 22, ranges: [{ end: 20, start: 7 }], text: 'second complete viva' },
      ],
      source: { folderPath: '/project/research', path: 'papers/guide.pdf' },
      totalMatches: 6,
    };

    const occurrences = exactSearchOccurrences(pdfFile);
    expect(occurrences).toHaveLength(6);

    const request = {
      caseSensitive: false,
      folderPath: '/project/research',
      query: 'complete viva',
      wholeWord: false,
    };
    const intents = occurrences.map((item) => exactSearchNavigationIntent(item, request).target);
    expect(intents.map((t) => [t.occurrenceIndex, t.pdfPage, t.pageOccurrenceIndex])).toEqual([
      [0, undefined, undefined],
      [1, 1, 0],
      [2, 3, 0],
      [3, 3, 1],
      [4, 22, 0],
      [5, 22, 1],
    ]);
  });

  it('builds safe highlighted evidence segments from overlapping ranges', () => {
    expect(
      exactSearchSegments('one answer here', [
        { start: 4, end: 10 },
        { start: 8, end: 13 },
      ]),
    ).toEqual([
      { highlighted: false, offset: 0, text: 'one ' },
      { highlighted: true, offset: 4, text: 'answer' },
      { highlighted: true, offset: 10, text: ' he' },
      { highlighted: false, offset: 13, text: 're' },
    ]);
  });

  it('propagates timestampMs on transcribed media navigation intents', () => {
    const mediaFile: ExactSearchFile = {
      id: '/project/research\u0000calls/meeting.wav',
      matches: [
        {
          line: 4,
          ranges: [{ end: 18, start: 8 }],
          text: '[01:15] Crucial needle quote',
          timestampMs: 75_000,
        },
      ],
      source: { folderPath: '/project/research', path: 'calls/meeting.wav' },
      totalMatches: 1,
    };
    const [first] = exactSearchOccurrences(mediaFile);
    if (!first) throw new Error('Expected exact search occurrence');
    expect(
      exactSearchNavigationIntent(first, {
        caseSensitive: false,
        folderPath: '/project/research',
        query: 'needle',
        wholeWord: false,
      }).target,
    ).toEqual({
      caseSensitive: false,
      line: 4,
      occurrenceIndex: 0,
      query: 'needle',
      timestampMs: 75_000,
      wholeWord: false,
    });
  });
});
