/**
 * Pure domain types and focus options for the first-run onboarding guide.
 */
export type OnboardingFocusId =
  | 'building-in-public'
  | 'personal-brand'
  | 'client-work'
  | 'reports-proposals'
  | 'research-analysis'
  | 'general-writing';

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

export type FocusIconKey =
  | 'megaphone'
  | 'sparkles'
  | 'briefcase'
  | 'file-text'
  | 'search'
  | 'pen-line';

export interface OnboardingFocusOption {
  readonly id: OnboardingFocusId;
  readonly label: string;
  readonly icon: FocusIconKey;
}

export const ONBOARDING_FOCUS_OPTIONS: readonly OnboardingFocusOption[] = [
  { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
  { id: 'personal-brand', label: 'Personal brand', icon: 'sparkles' },
  { id: 'client-work', label: 'Client work', icon: 'briefcase' },
  { id: 'reports-proposals', label: 'Reports & proposals', icon: 'file-text' },
  { id: 'research-analysis', label: 'Research & analysis', icon: 'search' },
  { id: 'general-writing', label: 'General writing', icon: 'pen-line' },
];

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
}

export interface OnboardingRecommendation {
  readonly template: OnboardingTemplate;
  readonly reason: string;
  readonly score: number;
}

export interface OnboardingProjectSeed {
  readonly focusAreas: readonly OnboardingFocusId[];
  readonly note: string;
}
