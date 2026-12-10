import { z } from 'zod';

import { parseGitHubRepositoryUrl } from '../../github-import';
import { githubImportErrorCodeSchema } from './github-import';

const ONBOARDING_INTEREST_IDS = [
  'building-in-public',
  'content-creator',
  'personal-brand',
  'founder',
  'seo-blog',
  'developer',
  'other',
] as const;

const ONBOARDING_GOAL_IDS = [
  'write-linkedin-posts',
  'create-social-content',
  'plan-manage-content',
  'write-seo-articles',
  'document-software-architecture',
  'organize-project-research',
  'manage-recurring-workflows',
  'create-professional-documents',
  'track-startup-progress',
] as const;

const ONBOARDING_STEP_IDS = [
  'welcome',
  'interests',
  'goals',
  'recommendations',
  'workspace',
] as const;

const onboardingInterestIdSchema = z.enum(ONBOARDING_INTEREST_IDS);
const onboardingGoalIdSchema = z.enum(ONBOARDING_GOAL_IDS);
const onboardingStepIdSchema = z.enum(ONBOARDING_STEP_IDS);

const templateIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9][a-z0-9-]*$/u);

/** Durable onboarding state persisted locally in `~/.stashbase/config.json`. */
export const onboardingPreferencesSchema = z
  .object({
    completed: z.boolean(),
    skipped: z.boolean(),
    step: onboardingStepIdSchema,
    interests: z.array(onboardingInterestIdSchema).max(ONBOARDING_INTEREST_IDS.length),
    otherInterest: z.string().max(300),
    goals: z.array(onboardingGoalIdSchema).max(ONBOARDING_GOAL_IDS.length),
    selectedTemplateIds: z.array(templateIdSchema).max(50),
    workspaceName: z.string().max(64),
    updatedAt: z.string().nullable(),
  })
  .strip();

export type OnboardingPreferencesWire = z.infer<typeof onboardingPreferencesSchema>;

export const onboardingPreferencesRequestSchema = z
  .object({
    completed: z.boolean().optional(),
    skipped: z.boolean().optional(),
    step: onboardingStepIdSchema.optional(),
    interests: z.array(onboardingInterestIdSchema).max(ONBOARDING_INTEREST_IDS.length).optional(),
    otherInterest: z.string().max(300).optional(),
    goals: z.array(onboardingGoalIdSchema).max(ONBOARDING_GOAL_IDS.length).optional(),
    selectedTemplateIds: z.array(templateIdSchema).max(50).optional(),
    workspaceName: z.string().max(64).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one onboarding field is required.',
  });

export type OnboardingPreferencesRequestWire = z.infer<typeof onboardingPreferencesRequestSchema>;

export const DEFAULT_ONBOARDING_PREFERENCES: OnboardingPreferencesWire = {
  completed: false,
  skipped: false,
  step: 'welcome',
  interests: [],
  otherInterest: '',
  goals: [],
  selectedTemplateIds: [],
  workspaceName: 'My Workspace',
  updatedAt: null,
};

function uniqueValid<T extends string>(
  values: unknown,
  schema: z.ZodType<T>,
): T[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<T>();
  for (const item of values) {
    const parsed = schema.safeParse(item);
    if (parsed.success) seen.add(parsed.data);
  }
  return [...seen];
}

export function normalizeOnboardingPreferences(value: unknown): OnboardingPreferencesWire {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Partial<OnboardingPreferencesWire>)
      : {};
  const stepParsed = onboardingStepIdSchema.safeParse(raw.step);
  const workspaceName =
    typeof raw.workspaceName === 'string' && raw.workspaceName.trim()
      ? raw.workspaceName.trim().slice(0, 64)
      : DEFAULT_ONBOARDING_PREFERENCES.workspaceName;
  const otherInterest =
    typeof raw.otherInterest === 'string'
      ? raw.otherInterest.slice(0, 300)
      : DEFAULT_ONBOARDING_PREFERENCES.otherInterest;
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim()
      ? raw.updatedAt
      : null;

  return {
    completed: typeof raw.completed === 'boolean' ? raw.completed : false,
    skipped: typeof raw.skipped === 'boolean' ? raw.skipped : false,
    step: stepParsed.success ? stepParsed.data : DEFAULT_ONBOARDING_PREFERENCES.step,
    interests: uniqueValid(raw.interests, onboardingInterestIdSchema),
    otherInterest,
    goals: uniqueValid(raw.goals, onboardingGoalIdSchema),
    selectedTemplateIds: uniqueValid(raw.selectedTemplateIds, templateIdSchema),
    workspaceName,
    updatedAt,
  };
}

const onboardingTemplateSelectionSchema = z
  .object({
    id: templateIdSchema,
    name: z.string().trim().min(1).max(200),
    repo: z
      .string()
      .trim()
      .min(1)
      .max(2_048)
      .refine((value) => parseGitHubRepositoryUrl(value).ok, {
        message: 'A public HTTPS GitHub repository URL is required.',
      }),
  })
  .strict();

export const onboardingWorkspaceCreateRequestSchema = z
  .object({
    operationId: z.string().uuid().optional(),
    workspaceName: z.string().trim().min(1).max(64),
    location: z.string().min(1).max(4_096).optional(),
    templates: z.array(onboardingTemplateSelectionSchema).max(20),
  })
  .strict();

const onboardingCopiedTemplateSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    relativePath: z.string(),
  })
  .strip();

export const onboardingWorkspaceCreateResultSchema = z
  .object({
    path: z.string().min(1),
    workspaceName: z.string().min(1),
    copiedTemplates: z.array(onboardingCopiedTemplateSchema),
  })
  .strip();

export const onboardingWorkspaceCreateFailureSchema = z
  .object({
    code: githubImportErrorCodeSchema.optional(),
    destination: z.object({ path: z.string().min(1), directory: z.boolean() }).optional(),
    retainedPath: z.string().min(1).optional(),
    error: z.string().trim().min(1).max(500),
  })
  .strip();

export type OnboardingTemplateSelectionWire = z.infer<typeof onboardingTemplateSelectionSchema>;
