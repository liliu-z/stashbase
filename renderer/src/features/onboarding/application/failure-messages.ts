import { OnboardingWorkspaceError } from '@/features/onboarding/application/ports';
import { isFeatureError, type FailureView } from '@/shared/domain/feature-error';

export function onboardingFailureView(error: unknown): FailureView {
  if (error instanceof OnboardingWorkspaceError) {
    return {
      tone: error.outcome === 'conflict' ? 'input' : 'capability',
      message: error.message,
    };
  }
  if (isFeatureError<'rejected'>(error)) {
    return {
      tone: error.kind === 'rejected' ? 'input' : 'capability',
      message:
        error.kind === 'unavailable'
          ? 'Could not save or create your workspace right now. Try again.'
          : 'Check your workspace details and try again.',
    };
  }
  return {
    tone: 'capability',
    message:
      'Could not create the workspace. Check your connection and folder permissions, then try again.',
  };
}
