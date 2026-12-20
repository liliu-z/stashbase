import { z } from 'zod';

const onboardingWorkspaceErrorCodeSchema = z.enum([
  'DESTINATION_EXISTS',
  'INVALID_FOLDER_NAME',
  'INVALID_LOCATION',
  'LOCAL_IMPORT_FAILED',
  'IMPORT_CANCELLED',
  'IMPORT_INCOMPLETE',
  'OUTCOME_UNKNOWN',
  'UNKNOWN_MODULE',
  'MODULE_DOWNLOAD_FAILED',
  'INVALID_ARCHIVE',
  'MODULE_CONFLICT',
]);

export type OnboardingWorkspaceErrorCode = z.infer<typeof onboardingWorkspaceErrorCodeSchema>;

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

export type OnboardingInterestId = (typeof ONBOARDING_INTEREST_IDS)[number];
export type OnboardingGoalId = (typeof ONBOARDING_GOAL_IDS)[number];

export const ONBOARDING_INTEREST_LABELS: Readonly<Record<OnboardingInterestId, string>> = {
  'building-in-public': 'Building in Public',
  'content-creator': 'Content Creator',
  'personal-brand': 'Building a Personal Brand',
  founder: 'Founder / Startup Builder',
  'seo-blog': 'SEO & Blog Writing',
  developer: 'Developer / Software Engineer',
  other: 'Other',
};

export const ONBOARDING_GOAL_LABELS: Readonly<Record<OnboardingGoalId, string>> = {
  'write-linkedin-posts': 'Write LinkedIn posts',
  'create-social-content': 'Create social media content',
  'plan-manage-content': 'Plan and manage content',
  'write-seo-articles': 'Write SEO articles',
  'document-software-architecture': 'Document software architecture',
  'organize-project-research': 'Organize project research',
  'manage-recurring-workflows': 'Manage recurring workflows',
  'create-professional-documents': 'Create professional documents',
  'track-startup-progress': 'Track startup/product progress',
};

const onboardingInterestIdSchema = z.enum(ONBOARDING_INTEREST_IDS);
const onboardingGoalIdSchema = z.enum(ONBOARDING_GOAL_IDS);
const onboardingStepIdSchema = z.enum(ONBOARDING_STEP_IDS);

export function isSafeModuleRelativePath(value: string): boolean {
  if (!value || value.includes('\0') || value.includes('\\')) return false;
  if (value.startsWith('/') || /^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split('/');
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

const moduleRelativePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .refine(isSafeModuleRelativePath, {
    message: 'Path must stay relative to the module folder.',
  });

const moduleManifestWorkflowSchema = z
  .object({
    when: z.string().trim().min(1).max(200),
    path: moduleRelativePathSchema,
  })
  .strict();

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
    promptedAccounts: z.array(z.string().trim().min(1).max(320)).max(50).default([]),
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
    promptedAccounts: z.array(z.string().trim().min(1).max(320)).max(50).optional(),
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
  promptedAccounts: [],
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
  const promptedAccounts = uniqueValid(
    Array.isArray(raw.promptedAccounts)
      ? raw.promptedAccounts.map((item) => (typeof item === 'string' ? item.trim().toLowerCase() : item))
      : [],
    z.string().trim().min(1).max(320),
  );

  return {
    completed: typeof raw.completed === 'boolean' ? raw.completed : false,
    skipped: typeof raw.skipped === 'boolean' ? raw.skipped : false,
    step: stepParsed.success ? stepParsed.data : DEFAULT_ONBOARDING_PREFERENCES.step,
    interests: uniqueValid(raw.interests, onboardingInterestIdSchema),
    otherInterest,
    goals: uniqueValid(raw.goals, onboardingGoalIdSchema),
    selectedTemplateIds: uniqueValid(raw.selectedTemplateIds, templateIdSchema),
    workspaceName,
    promptedAccounts,
    updatedAt,
  };
}

const onboardingTemplateSelectionSchema = z
  .object({
    id: templateIdSchema,
    name: z.string().trim().min(1).max(200),
    dir: z.string().trim().min(1).max(64).optional(),
    sourceUrl: z.string().trim().min(1).max(2_048).optional(),
  })
  .strict();

export const moduleManifestSchema = z
  .object({
    id: templateIdSchema.optional(),
    name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().min(1).max(500).optional(),
    guide: moduleRelativePathSchema.optional(),
    setupWorkflow: moduleRelativePathSchema.nullable().optional(),
    workflows: z.array(moduleManifestWorkflowSchema).max(50).optional(),
    dashboard: moduleRelativePathSchema.nullable().optional(),
  })
  .strict();

export type ModuleManifestWire = z.infer<typeof moduleManifestSchema>;

const stashbaseInstalledModuleSchema = z
  .object({
    id: templateIdSchema,
    name: z.string().trim().min(1).max(200),
    folder: z.string().trim().min(1).max(64),
    repo: z.string().trim().max(2_048),
    description: z.string().trim().max(500),
    guide: moduleRelativePathSchema.nullable(),
    setupWorkflow: moduleRelativePathSchema.nullable().optional(),
    workflows: z.array(moduleManifestWorkflowSchema).max(50).optional(),
    dashboard: moduleRelativePathSchema.nullable(),
  })
  .strict();

export const stashbaseModulesManifestSchema = z
  .object({
    version: z.literal(1),
    modules: z.array(stashbaseInstalledModuleSchema).max(50),
  })
  .strict();

export type StashbaseInstalledModuleWire = z.infer<typeof stashbaseInstalledModuleSchema>;

const onboardingWorkspaceSeedSchema = z
  .object({
    interests: z.array(onboardingInterestIdSchema).max(ONBOARDING_INTEREST_IDS.length).default([]),
    goals: z.array(onboardingGoalIdSchema).max(ONBOARDING_GOAL_IDS.length).default([]),
    otherInterest: z.string().max(300).default(''),
  })
  .strict();

export type OnboardingWorkspaceSeedWire = z.infer<typeof onboardingWorkspaceSeedSchema>;

export const onboardingWorkspaceCreateRequestSchema = z
  .object({
    operationId: z.string().uuid().optional(),
    workspaceName: z.string().trim().min(1).max(64),
    location: z.string().min(1).max(4_096).optional(),
    templates: z.array(onboardingTemplateSelectionSchema).max(20),
    seed: onboardingWorkspaceSeedSchema.optional(),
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
    rootFiles: z.array(z.string().min(1)),
  })
  .strip();

export const onboardingWorkspaceCreateFailureSchema = z
  .object({
    code: onboardingWorkspaceErrorCodeSchema.optional(),
    destination: z.object({ path: z.string().min(1), directory: z.boolean() }).optional(),
    retainedPath: z.string().min(1).optional(),
    error: z.string().trim().min(1).max(500),
  })
  .strip();

export type OnboardingTemplateSelectionWire = z.infer<typeof onboardingTemplateSelectionSchema>;
