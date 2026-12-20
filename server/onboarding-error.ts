import type { OnboardingWorkspaceErrorCode } from '../shared/protocols/http/onboarding.ts';

export type OnboardingStage =
  | 'staging'
  | 'download'
  | 'inspection'
  | 'composition'
  | 'publication'
  | 'registration';

export class OnboardingWorkspaceCreateError extends Error {
  retainedPath?: string;
  stage: OnboardingStage | undefined;

  constructor(
    message: string,
    readonly code: Exclude<OnboardingWorkspaceErrorCode, 'OUTCOME_UNKNOWN'>,
    readonly status = 400,
    options?: ErrorOptions & { stage?: OnboardingStage; retainedPath?: string },
  ) {
    super(message, options);
    this.name = 'OnboardingWorkspaceCreateError';
    this.stage = options?.stage;
    if (options?.retainedPath) this.retainedPath = options.retainedPath;
  }
}
