/**
 * Feature ports owned by onboarding. Adapters live in infrastructure or are
 * wired by app composition from existing workspace ports.
 */
import type { OnboardingProjectSeed, OnboardingState } from '@/features/onboarding/domain/types';

export interface OnboardingStateUpdate {
  readonly completed?: boolean | undefined;
  readonly skipped?: boolean | undefined;
}

export interface OnboardingPort {
  load(signal: AbortSignal): Promise<OnboardingState>;
  save(update: OnboardingStateUpdate, signal: AbortSignal): Promise<OnboardingState>;
}

/** Structurally compatible with `CreateProjectPort` from Workspace so app
 *  composition passes the shared starter project transport without duplicating it. */
export interface OnboardingProjectCreatorPort {
  create(
    name: string,
    parentDirectory: string,
    signal: AbortSignal,
    moduleIds?: readonly string[],
    seed?: OnboardingProjectSeed,
  ): Promise<string>;
  folderNameIssue(candidate: string): string | null;
  location(signal: AbortSignal): Promise<string>;
}

type OnboardingFolderPickResult =
  | { readonly status: 'cancelled' }
  | { readonly status: 'failed'; readonly failure: { readonly message: string } }
  | { readonly status: 'selected'; readonly folderPath: string };

/** Structurally compatible with `ProjectFolderPickerPort`. */
export interface OnboardingFolderPickerPort {
  chooseFolder(options?: { defaultPath?: string }): Promise<OnboardingFolderPickResult>;
}

/** Structural shape of `ProjectImportError` for conflict / retained recovery
 *  without importing sibling feature classes. */
export interface OnboardingCreateFailureLike {
  readonly message: string;
  readonly outcome?: 'conflict' | 'retained' | 'unknown' | 'refused' | undefined;
  readonly destination?: { readonly path: string; readonly directory: boolean } | null | undefined;
  readonly retainedPath?: string | null | undefined;
}
