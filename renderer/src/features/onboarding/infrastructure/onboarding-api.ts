/**
 * HTTP adapter for local onboarding completion/skip preferences.
 */
import type { OnboardingPort } from '@/features/onboarding/application/ports';
import type { HttpClient } from '@/platform/http/client';
import {
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
} from '@/protocols/http/onboarding';

export function createOnboardingAdapter(client: HttpClient): OnboardingPort {
  return {
    async load(signal) {
      const response = await client.request({ path: '/api/onboarding', signal });
      const parsed = onboardingPreferencesSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) {
        throw new Error('Could not load onboarding preferences.');
      }
      return parsed.data;
    },

    async save(update, signal) {
      const body = onboardingPreferencesRequestSchema.parse(update);
      const response = await client.request({
        body,
        method: 'PUT',
        path: '/api/onboarding',
        signal,
      });
      const parsed = onboardingPreferencesSchema.safeParse(response.body);
      if (response.status !== 200 || !parsed.success) {
        throw new Error('Could not save onboarding preferences.');
      }
      return parsed.data;
    },
  };
}
