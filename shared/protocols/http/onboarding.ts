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
  'personal-brand',
  'content-creator',
  'freelancer-agency',
  'reporting-proposals',
  'research-analysis',
  'other',
] as const;

const ONBOARDING_GOAL_IDS = [
  'write-linkedin-posts',
  'share-building-in-public',
  'manage-clients',
  'prep-client-calls',
  'write-reports',
  'draft-proposals-updates',
  'analyze-market-competitors',
  'distill-research-docs',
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
  'personal-brand': 'Building a Personal Brand',
  'content-creator': 'Content Creator',
  'freelancer-agency': 'Freelancer / Agency',
  'reporting-proposals': 'Writing Reports & Proposals',
  'research-analysis': 'Research & Competitor Analysis',
  other: 'Other',
};

export const ONBOARDING_GOAL_LABELS: Readonly<Record<OnboardingGoalId, string>> = {
  'write-linkedin-posts': 'Write LinkedIn posts',
  'share-building-in-public': 'Share building-in-public updates',
  'manage-clients': 'Manage client work and actions',
  'prep-client-calls': 'Prep client briefs & meeting notes',
  'write-reports': 'Write consistent reports',
  'draft-proposals-updates': 'Draft proposals & client updates',
  'analyze-market-competitors': 'Run market or competitor analysis',
  'distill-research-docs': 'Distill PDFs, spreadsheets & docs',
};

const onboardingInterestIdSchema = z.enum(ONBOARDING_INTEREST_IDS);
const onboardingGoalIdSchema = z.enum(ONBOARDING_GOAL_IDS);
const onboardingStepIdSchema = z.enum(ONBOARDING_STEP_IDS);

export const ONBOARDING_MODULE_IDS = [
  'linkedin-posts',
  'client-coordinator',
  'report-drafter',
  'research-analyst',
] as const;

const ONBOARDING_MODULE_ID_SET = new Set<string>(ONBOARDING_MODULE_IDS);

export function isValidOnboardingModuleId(id: string): boolean {
  return ONBOARDING_MODULE_ID_SET.has(id);
}

export function sanitizeOnboardingModuleIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (ONBOARDING_MODULE_ID_SET.has(id)) seen.add(id);
  }
  return [...seen];
}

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
    selectedTemplateIds: z
      .array(templateIdSchema)
      .max(50)
      .transform((ids) => sanitizeOnboardingModuleIds(ids)),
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
    selectedTemplateIds: z
      .array(templateIdSchema)
      .max(50)
      .transform((ids) => sanitizeOnboardingModuleIds(ids))
      .optional(),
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
    selectedTemplateIds: sanitizeOnboardingModuleIds(
      uniqueValid(raw.selectedTemplateIds, templateIdSchema),
    ),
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
