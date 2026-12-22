/**
 * Public surface of the onboarding feature for app composition.
 */
export type { OnboardingPort, OnboardingStateUpdate } from './application/ports';
export type { OnboardingStep, OnboardingStepEvent } from './domain/types';
export {
  ONBOARDING_PREFERENCES_QUERY_KEY,
  useOnboardingPreferences,
} from './hooks/use-onboarding-preferences';
export { createOnboardingAdapter } from './infrastructure/onboarding-api';
export { OnboardingDialog } from './ui/onboarding-dialog';
