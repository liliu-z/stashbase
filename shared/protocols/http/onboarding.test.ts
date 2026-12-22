import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_ONBOARDING_PREFERENCES,
  normalizeOnboardingPreferences,
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
  projectCreateSeedSchema,
} from './onboarding.ts';
import { projectCreateRequestSchema } from './project.ts';

test('normalizeOnboardingPreferences recovers safely from missing or malformed data', () => {
  assert.deepEqual(normalizeOnboardingPreferences(undefined), DEFAULT_ONBOARDING_PREFERENCES);
  assert.deepEqual(normalizeOnboardingPreferences(null), DEFAULT_ONBOARDING_PREFERENCES);
  assert.deepEqual(
    normalizeOnboardingPreferences({
      completed: 'yes',
      skipped: 1,
      updatedAt: '   ',
      legacyField: ['ignored'],
    }),
    DEFAULT_ONBOARDING_PREFERENCES,
  );
  assert.deepEqual(
    normalizeOnboardingPreferences({
      completed: true,
      skipped: false,
      updatedAt: '2026-12-21T00:00:00.000Z',
    }),
    {
      completed: true,
      skipped: false,
      updatedAt: '2026-12-21T00:00:00.000Z',
    },
  );

  const parsed = onboardingPreferencesSchema.parse({
    completed: false,
    skipped: true,
    updatedAt: null,
    extra: 'stripped',
  });
  assert.deepEqual(parsed, { completed: false, skipped: true, updatedAt: null });
});

test('onboardingPreferencesRequestSchema rejects unknown keys and empty bodies', () => {
  assert.equal(onboardingPreferencesRequestSchema.safeParse({}).success, false);
  assert.equal(
    onboardingPreferencesRequestSchema.safeParse({ completed: true, unexpected: 1 }).success,
    false,
  );
  assert.equal(onboardingPreferencesRequestSchema.safeParse({ completed: true }).success, true);
  assert.equal(onboardingPreferencesRequestSchema.safeParse({ skipped: true }).success, true);
});

test('projectCreateSeedSchema and projectCreateRequestSchema validate optional onboarding seeds', () => {
  assert.equal(
    projectCreateSeedSchema.safeParse({
      focusAreas: ['Building in public', 'Reports & proposals'],
      note: 'Q3 product launch',
    }).success,
    true,
  );
  assert.equal(
    projectCreateSeedSchema.safeParse({
      focusAreas: ['Academic writing'],
      note: '',
    }).success,
    true,
  );
  assert.equal(
    projectCreateSeedSchema.safeParse({
      focusAreas: ['   '],
      note: '',
    }).success,
    false,
  );
  assert.equal(
    projectCreateSeedSchema.safeParse({
      focusAreas: ['x'.repeat(81)],
      note: '',
    }).success,
    false,
  );
  assert.equal(
    projectCreateSeedSchema.safeParse({
      focusAreas: [],
      note: 'x'.repeat(301),
    }).success,
    false,
  );
  assert.equal(
    projectCreateRequestSchema.safeParse({
      name: 'My Project',
      modules: ['linkedin-posts'],
      seed: {
        focusAreas: ['Building in public'],
        note: 'Weekly updates',
      },
    }).success,
    true,
  );
  assert.equal(
    projectCreateRequestSchema.safeParse({
      name: 'My Project',
      seed: {
        focusAreas: [],
        note: '',
        extra: true,
      },
    }).success,
    false,
  );
});
