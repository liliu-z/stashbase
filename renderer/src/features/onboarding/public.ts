/**
 * The Onboarding feature's public surface to `renderer/src/app`.
 */
export type { OnboardingPort } from './application/ports';
export type { OnboardingPreferences } from './domain/types';
export { useOnboardingPreferences } from './hooks/use-onboarding-preferences';
export { createOnboardingAdapter } from './infrastructure/onboarding-api';
export { OnboardingFlow, type OnboardingPreviewContext } from './ui/onboarding-flow';
export { OnboardingSettingsGroup } from './ui/onboarding-settings-group';
