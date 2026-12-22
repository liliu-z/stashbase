import { z } from 'zod';

/** Optional onboarding facts written into `context/me.md` under `## Background`.
 *  Focus labels are supplied by the active catalog's `modules.json` onboarding
 *  options so new focus areas work without server-side allowlist updates. */
export const projectCreateSeedSchema = z
  .object({
    focusAreas: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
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
