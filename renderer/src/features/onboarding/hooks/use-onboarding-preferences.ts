/**
 * React Query hooks for reading and persisting local onboarding preferences.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type {
  OnboardingPort,
  OnboardingPreferencesUpdate,
} from '@/features/onboarding/application/ports';
import type { OnboardingPreferences } from '@/features/onboarding/domain/types';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export const ONBOARDING_PREFERENCES_QUERY_KEY = ['onboarding', 'preferences'] as const;

export function useOnboardingPreferences(port: OnboardingPort | undefined) {
  return useQuery({
    queryKey: ONBOARDING_PREFERENCES_QUERY_KEY,
    queryFn: ({ signal }) => (port ? port.load(signal) : Promise.resolve(null)),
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
      return port.save(update, signalFor('save'));
    },
    onSuccess: (updated: OnboardingPreferences | null) => {
      if (updated) {
        queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
      }
    },
  });
}
