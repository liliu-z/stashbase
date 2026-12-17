import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  appearancePreferencesRequestSchema,
  appearancePreferencesSchema,
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
} from './appearance.ts';

test('a response drops a preference this renderer has no reader for', () => {
  assert.deepEqual(
    appearancePreferencesSchema.parse({ ...DEFAULT_APPEARANCE_PREFERENCES, accentColour: 'teal' }),
    DEFAULT_APPEARANCE_PREFERENCES,
  );
});

test('a response missing a preference is refused', () => {
  const { wordCount: _dropped, ...partial } = DEFAULT_APPEARANCE_PREFERENCES;
  assert.equal(appearancePreferencesSchema.safeParse(partial).success, false);
});

test('a write carries the one field a row changed and refuses unknown keys', () => {
  assert.deepEqual(appearancePreferencesRequestSchema.parse({ readingFont: 'sans' }), {
    readingFont: 'sans',
  });
  assert.equal(
    appearancePreferencesRequestSchema.safeParse({ readingFont: 'serif', rogue: 1 }).success,
    false,
  );
});

test('retired appearance preferences fall back cleanly without discarding valid settings', () => {
  assert.deepEqual(
    normalizeAppearancePreferences({
      readingFont: 'custom',
      readingTextSize: 6,
      theme: 'dark',
      writingFont: 'Inter',
      wordCount: true,
    }),
    {
      ...DEFAULT_APPEARANCE_PREFERENCES,
      readingTextSize: 6,
      wordCount: true,
    },
  );
});
