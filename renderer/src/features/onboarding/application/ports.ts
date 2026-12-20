/**
 * Ports owned by the Onboarding feature: local preferences persistence and
 * multi-template workspace creation.
 */
import type {
  CreatedOnboardingWorkspace,
  OnboardingGoalId,
  OnboardingInterestId,
  OnboardingPreferences,
  OnboardingStepId,
  OnboardingTemplate,
  OnboardingWorkspaceSeed,
} from '@/features/onboarding/domain/types';
import { featureErrorClass, type FeatureError } from '@/shared/domain/feature-error';

export type OnboardingPreferencesUpdate = Partial<{
  completed: boolean;
  skipped: boolean;
  step: OnboardingStepId;
  interests: OnboardingInterestId[];
  otherInterest: string;
  goals: OnboardingGoalId[];
  selectedTemplateIds: string[];
  workspaceName: string;
  promptedAccounts: string[];
}>;

interface OnboardingPreferencesPort {
  /** Returns null when the host does not serve onboarding state (e.g. an
   *  isolated smoke fixture), so callers fail open to the welcome screen. */
  load(signal: AbortSignal): Promise<OnboardingPreferences | null>;
  save(update: OnboardingPreferencesUpdate, signal: AbortSignal): Promise<OnboardingPreferences>;
}

interface OnboardingWorkspacePort {
  location(signal: AbortSignal): Promise<string>;
  folderNameIssue(name: string): string | null;
  createWorkspace(
    input: {
      workspaceName: string;
      location: string;
      templates: readonly Pick<OnboardingTemplate, 'id' | 'name' | 'dir' | 'sourceUrl'>[];
      seed?: OnboardingWorkspaceSeed;
    },
    signal: AbortSignal,
  ): Promise<CreatedOnboardingWorkspace>;
}

export type OnboardingPort = OnboardingPreferencesPort & OnboardingWorkspacePort;

export type OnboardingError = FeatureError<'rejected'>;
export const OnboardingError = featureErrorClass<'rejected'>('OnboardingError');

export class OnboardingWorkspaceError extends OnboardingError {
  readonly outcome: 'conflict' | 'retained' | 'unknown' | 'refused';

  constructor(message: string, outcome: 'conflict' | 'retained' | 'unknown' | 'refused') {
    super('rejected', message);
    this.outcome = outcome;
  }
}
