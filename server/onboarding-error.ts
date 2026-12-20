import type { OnboardingWorkspaceErrorCode } from '../shared/protocols/http/onboarding.ts';

export class OnboardingWorkspaceCreateError extends Error {
  readonly destination?: { directory: boolean; path: string };
  readonly retainedPath?: string;

  constructor(
    message: string,
    readonly code: Exclude<OnboardingWorkspaceErrorCode, 'OUTCOME_UNKNOWN'>,
    readonly status = 400,
    options?: ErrorOptions & {
      destination?: { directory: boolean; path: string };
      retainedPath?: string;
    },
  ) {
    super(message, options);
    this.name = 'OnboardingWorkspaceCreateError';
    if (options?.destination) this.destination = options.destination;
    if (options?.retainedPath) this.retainedPath = options.retainedPath;
  }
}
