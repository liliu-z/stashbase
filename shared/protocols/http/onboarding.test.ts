import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_ONBOARDING_PREFERENCES,
  normalizeOnboardingPreferences,
  onboardingPreferencesRequestSchema,
  onboardingWorkspaceCreateRequestSchema,
} from './onboarding.ts';

test('normalizeOnboardingPreferences recovers safely from missing or malformed data', () => {
  assert.deepEqual(normalizeOnboardingPreferences(undefined), DEFAULT_ONBOARDING_PREFERENCES);
  assert.deepEqual(normalizeOnboardingPreferences(null), DEFAULT_ONBOARDING_PREFERENCES);
  assert.deepEqual(
    normalizeOnboardingPreferences({
      completed: 'yes',
      skipped: 1,
      step: 'unknown-step',
      interests: ['developer', 'not-real', 'developer'],
      otherInterest: 123,
      goals: ['write-linkedin-posts', 'bogus'],
      selectedTemplateIds: ['software-architect', 'bad id!', 'software-architect'],
      workspaceName: '   ',
    }),
    {
      completed: false,
      skipped: false,
      step: 'welcome',
      interests: ['developer'],
      otherInterest: '',
      goals: ['write-linkedin-posts'],
      selectedTemplateIds: ['software-architect'],
      workspaceName: 'My Workspace',
      promptedAccounts: [],
      updatedAt: null,
    },
  );
});

test('onboardingPreferencesRequestSchema rejects unknown keys and empty bodies', () => {
  assert.equal(onboardingPreferencesRequestSchema.safeParse({}).success, false);
  assert.equal(
    onboardingPreferencesRequestSchema.safeParse({ completed: true, unexpected: 1 }).success,
    false,
  );
  assert.equal(
    onboardingPreferencesRequestSchema.safeParse({
      interests: ['building-in-public', 'developer'],
      completed: false,
    }).success,
    true,
  );
});

test('onboardingWorkspaceCreateRequestSchema validates template repositories and workspace names', () => {
  assert.equal(
    onboardingWorkspaceCreateRequestSchema.safeParse({
      workspaceName: 'My Workspace',
      templates: [
        {
          id: 'software-architect',
          name: 'Software Architect',
          dir: 'software-architect',
          sourceUrl: 'https://github.com/stashbase-org/template-software-architect',
        },
      ],
    }).success,
    true,
  );

  assert.equal(
    onboardingWorkspaceCreateRequestSchema.safeParse({
      workspaceName: 'My Workspace',
      templates: [],
      seed: {
        interests: ['building-in-public'],
        goals: ['write-linkedin-posts'],
        otherInterest: 'developer tools',
      },
    }).success,
    true,
  );

  assert.equal(
    onboardingWorkspaceCreateRequestSchema.safeParse({
      workspaceName: 'My Workspace',
      templates: [],
      seed: {
        interests: ['building-in-public'],
        goals: [],
        otherInterest: 'x'.repeat(301),
      },
    }).success,
    false,
  );

  assert.equal(
    onboardingWorkspaceCreateRequestSchema.safeParse({
      workspaceName: 'My Workspace',
      templates: [],
      seed: {
        interests: [],
        goals: [],
        otherInterest: '',
        extra: true,
      },
    }).success,
    false,
  );

  assert.equal(
    onboardingWorkspaceCreateRequestSchema.safeParse({
      workspaceName: 'My Workspace',
      templates: [
        {
          id: 'bad id!',
          name: 'Bad',
        },
      ],
    }).success,
    false,
  );
});
