/**
 * React Query hooks for reading and persisting local onboarding preferences.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  OnboardingPort,
  OnboardingPreferencesUpdate,
} from '@/features/onboarding/application/ports';
import { filterValidOnboardingModuleIds } from '@/features/onboarding/domain/recommendations';
import type { OnboardingPreferences } from '@/features/onboarding/domain/types';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export const ONBOARDING_PREFERENCES_QUERY_KEY = ['onboarding', 'preferences'] as const;

function sanitizePreferences(prefs: OnboardingPreferences | null): OnboardingPreferences | null {
  if (!prefs) return null;
  return {
    ...prefs,
    selectedTemplateIds: filterValidOnboardingModuleIds(prefs.selectedTemplateIds),
  };
}

export function useOnboardingPreferences(port: OnboardingPort | undefined) {
  return useQuery({
    queryKey: ONBOARDING_PREFERENCES_QUERY_KEY,
    queryFn: async ({ signal }) => (port ? sanitizePreferences(await port.load(signal)) : null),
    enabled: Boolean(port),
    staleTime: Infinity,
    retry: false,
  });
}

export function useUpdateOnboardingPreferences(port: OnboardingPort | undefined) {
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<'save'>();
  return useMutation({
    mutationFn: async (update: OnboardingPreferencesUpdate) => {
      if (!port) return null;
      const sanitizedUpdate: OnboardingPreferencesUpdate = update.selectedTemplateIds
        ? {
            ...update,
            selectedTemplateIds: filterValidOnboardingModuleIds(update.selectedTemplateIds),
          }
        : update;
      return sanitizePreferences(await port.save(sanitizedUpdate, signalFor('save')));
    },
    onSuccess: (updated: OnboardingPreferences | null) => {
      if (updated) {
        queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
      }
    },
  });
}
