/**
 * Pure domain types for the first-run onboarding guide.
 * Focus options and template matching rules come from the published module
 * catalog (`modules.json`), with offline snapshots owned by Templates.
 */
export type OnboardingFocusId = string;

export type OnboardingStep = 'start' | 'focus' | 'setup';

type OnboardingStepAction =
  | 'shown'
  | 'create_new'
  | 'open_existing'
  | 'continue'
  | 'back'
  | 'submit'
  | 'completed'
  | 'skipped'
  | 'dismissed'
  | 'cancelled'
  | 'failed';

export type OnboardingStepReason =
  | 'folder_picker_cancelled'
  | 'folder_warning_cancelled'
  | 'folder_picker_failed'
  | 'open_existing_failed'
  | 'location_unavailable'
  | 'conflict'
  | 'retained'
  | 'refused'
  | 'create_failed'
  | 'enter_failed';

export interface OnboardingStepEvent {
  readonly step: OnboardingStep;
  readonly action: OnboardingStepAction;
  readonly reason?: OnboardingStepReason | undefined;
  readonly focusCount?: number | undefined;
  readonly hasNote?: boolean | undefined;
  readonly templateCount?: number | undefined;
  readonly elapsedMs?: number | undefined;
}

export interface OnboardingState {
  readonly completed: boolean;
  readonly skipped: boolean;
  readonly updatedAt: string | null;
}

export interface OnboardingFocusOption {
  readonly id: OnboardingFocusId;
  readonly label: string;
  readonly icon?: string | undefined;
}

/** Per-module onboarding recommendation rules declared in `module.json`. */
interface OnboardingTemplateRules {
  readonly primary?: readonly OnboardingFocusId[] | undefined;
  readonly secondary?: readonly OnboardingFocusId[] | undefined;
  readonly keywords?: readonly string[] | undefined;
}

/** Catalog module entry consumed by template recommendations and setup UI. */
export interface OnboardingTemplate {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly about: string | null;
  readonly dir?: string | undefined;
  readonly screenshot: string | null;
  readonly sourceUrl?: string | null | undefined;
  readonly onboarding?: OnboardingTemplateRules | undefined;
}

export interface OnboardingRecommendation {
  readonly template: OnboardingTemplate;
  readonly reason: string;
  readonly score: number;
}

export interface OnboardingProjectSeed {
  readonly focusAreas: readonly string[];
  readonly note: string;
}
