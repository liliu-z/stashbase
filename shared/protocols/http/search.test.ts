import assert from 'node:assert/strict';
import test from 'node:test';

import { exactSearchRequestSchema, exactSearchResponseSchema } from './search.ts';

test('exact search accepts folder-qualified source evidence', () => {
  assert.equal(
    exactSearchResponseSchema.parse({
      files: [
        {
          folder: '/project/research',
          matches: [
            {
              line: 7,
              ranges: [[4, 10]],
              text: 'The exact answer is here.',
            },
          ],
          path: 'notes/answer.md',
          totalMatches: 1,
        },
      ],
      totalMatches: 1,
      truncated: false,
    }).files[0]?.folder,
    '/project/research',
  );
});

test('exact search requires a complete bounded request and ordered match ranges', () => {
  assert.equal(
    exactSearchRequestSchema.safeParse({
      case_strict: false,
      folder: '/project/research',
      query: 'answer',
      whole_word: false,
    }).success,
    true,
  );
  assert.equal(
    exactSearchRequestSchema.safeParse({
      case_strict: false,
      query: 'answer',
      whole_word: false,
    }).success,
    false,
  );
  assert.equal(
    exactSearchResponseSchema.parse({
      files: [
        {
          folder: '/project/research',
          matches: [
            {
              line: 3,
              timestampMs: 42500,
              ranges: [[8, 14]],
              text: '[00:42] answer recorded',
            },
          ],
          path: 'recordings/interview.wav',
          totalMatches: 1,
        },
      ],
      totalMatches: 1,
      truncated: false,
    }).files[0]?.matches[0]?.timestampMs,
    42500,
  );
  assert.equal(
    exactSearchResponseSchema.safeParse({
      files: [
        {
          folder: '/project/research',
          matches: [{ line: 1, ranges: [[8, 2]], text: 'answer' }],
          path: 'answer.md',
          totalMatches: 1,
        },
      ],
      totalMatches: 1,
      truncated: false,
    }).success,
    false,
  );
});
