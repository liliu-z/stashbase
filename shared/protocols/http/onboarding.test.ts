import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DEFAULT_ONBOARDING_PREFERENCES,
  normalizeOnboardingPreferences,
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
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
      interests: ['developer', 'not-real', 'freelancer-agency', 'freelancer-agency'],
      otherInterest: 123,
      goals: ['write-linkedin-posts', 'bogus'],
      selectedTemplateIds: [
        'client-coordinator',
        'bad id!',
        'software-architect',
        'seo-article-writer',
        'client-coordinator',
      ],
      workspaceName: '   ',
    }),
    {
      completed: false,
      skipped: false,
      step: 'welcome',
      interests: ['freelancer-agency'],
      otherInterest: '',
      goals: ['write-linkedin-posts'],
      selectedTemplateIds: ['client-coordinator'],
      workspaceName: 'My Workspace',
      promptedAccounts: [],
      updatedAt: null,
    },
  );

  const parsed = onboardingPreferencesSchema.parse({
    ...DEFAULT_ONBOARDING_PREFERENCES,
    selectedTemplateIds: ['linkedin-posts', 'software-architect', 'seo-article-writer'],
  });
  assert.deepEqual(parsed.selectedTemplateIds, ['linkedin-posts']);
});

test('onboardingPreferencesRequestSchema rejects unknown keys and empty bodies', () => {
  assert.equal(onboardingPreferencesRequestSchema.safeParse({}).success, false);
  assert.equal(
    onboardingPreferencesRequestSchema.safeParse({ completed: true, unexpected: 1 }).success,
    false,
  );
  assert.equal(
    onboardingPreferencesRequestSchema.safeParse({
      interests: ['building-in-public', 'freelancer-agency'],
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
          id: 'client-coordinator',
          name: 'Client Coordinator',
          dir: 'client-ops',
          sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/client-coordinator',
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
