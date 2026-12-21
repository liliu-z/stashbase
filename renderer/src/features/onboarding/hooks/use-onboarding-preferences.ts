/**
 * Query hook for local onboarding completion/skip preferences.
 */
import { useQuery } from '@tanstack/react-query';

import type { OnboardingPort } from '@/features/onboarding/application/ports';

export const ONBOARDING_PREFERENCES_QUERY_KEY = ['onboarding', 'preferences'] as const;

export function useOnboardingPreferences(port: OnboardingPort | undefined) {
  return useQuery({
    queryKey: ONBOARDING_PREFERENCES_QUERY_KEY,
    queryFn: ({ signal }) => {
      if (!port) return Promise.reject(new Error('Onboarding unavailable.'));
      return port.load(signal);
    },
    enabled: Boolean(port),
    staleTime: Infinity,
    retry: false,
  });
}
