import { z } from 'zod';

/** Lightweight focus areas collected during the new-project onboarding step
 *  to suggest starter templates and seed `context/me.md`. */
const ONBOARDING_FOCUS_IDS = [
  'building-in-public',
  'personal-brand',
  'client-work',
  'reports-proposals',
  'research-analysis',
  'general-writing',
] as const;

export type OnboardingFocusId = (typeof ONBOARDING_FOCUS_IDS)[number];

export const ONBOARDING_FOCUS_LABELS: Readonly<Record<OnboardingFocusId, string>> = {
  'building-in-public': 'Building in public',
  'personal-brand': 'Personal brand & writing',
  'client-work': 'Client work & agency',
  'reports-proposals': 'Reports & proposals',
  'research-analysis': 'Research & analysis',
  'general-writing': 'General writing & notes',
};

const onboardingFocusIdSchema = z.enum(ONBOARDING_FOCUS_IDS);

/** Optional onboarding facts written into `context/me.md` under `## Background`. */
export const projectCreateSeedSchema = z
  .object({
    focusAreas: z.array(onboardingFocusIdSchema).max(ONBOARDING_FOCUS_IDS.length).default([]),
    note: z.string().max(300).default(''),
  })
  .strict();

export type ProjectCreateSeedWire = z.infer<typeof projectCreateSeedSchema>;

/** Durable onboarding completion state persisted locally in `~/.stashbase/config.json`. */
export const onboardingPreferencesSchema = z
  .object({
    completed: z.boolean(),
    skipped: z.boolean(),
    updatedAt: z.string().nullable(),
  })
  .strip();

export type OnboardingPreferencesWire = z.infer<typeof onboardingPreferencesSchema>;

export const onboardingPreferencesRequestSchema = z
  .object({
    completed: z.boolean().optional(),
    skipped: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one onboarding field is required.',
  });

export type OnboardingPreferencesRequestWire = z.infer<typeof onboardingPreferencesRequestSchema>;

export const DEFAULT_ONBOARDING_PREFERENCES: OnboardingPreferencesWire = {
  completed: false,
  skipped: false,
  updatedAt: null,
};

export function normalizeOnboardingPreferences(value: unknown): OnboardingPreferencesWire {
  const raw =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Partial<OnboardingPreferencesWire>)
      : {};
  const updatedAt =
    typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt : null;

  return {
    completed: typeof raw.completed === 'boolean' ? raw.completed : false,
    skipped: typeof raw.skipped === 'boolean' ? raw.skipped : false,
    updatedAt,
  };
}
