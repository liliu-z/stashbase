/**
 * Coordinates the floating first-run onboarding modal (only on fresh installs
 * with no projects yet), the Settings -> General relaunch button, template
 * preview dialog, and project query invalidation.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { useDependencies } from '@/app/composition/dependency-context';
import {
  ONBOARDING_PREFERENCES_QUERY_KEY,
  OnboardingDialog,
  useOnboardingPreferences,
  type OnboardingStateUpdate,
} from '@/features/onboarding/public';
import { useAccountView } from '@/features/settings/public';
import type { TemplateEntry } from '@/features/templates/public';
import {
  workspaceQueryKeys,
  type ProjectEntry,
  type ProjectRegistrySnapshot,
} from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

const COPY_LOCATION_KEY = ['project', 'copy-location'] as const;

export interface OnboardingExperience {
  readonly modalSurface: ReactNode;
  readonly openSetupGuide: (() => void) | undefined;
}

export function useOnboardingExperience({
  entry,
  templates,
  project,
  isRestoringSession,
  onCloseSettings,
  onProjectCreated,
}: {
  readonly entry: ProjectEntry;
  readonly templates: readonly TemplateEntry[];
  readonly project: ProjectRegistrySnapshot | null;
  readonly isRestoringSession: boolean;
  onCloseSettings(): void;
  readonly onProjectCreated?:
    | ((folderPath: string, moduleIds: readonly string[]) => void)
    | undefined;
}): OnboardingExperience {
  const dependencies = useDependencies();
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<'save'>();
  const onboardingPort = dependencies.onboarding;
  const prefsQuery = useOnboardingPreferences(onboardingPort);
  const { accessOpen } = useAccountView();

  const [manualOpen, setManualOpen] = useState(false);
  const [dismissedInSession, setDismissedInSession] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);

  const activeFolderPath = project?.activeFolder?.path ?? null;
  const hasProjects = (project?.projects.length ?? 0) > 0;
  const prefs = prefsQuery.data ?? null;

  const persistState = useCallback(
    (update: OnboardingStateUpdate) => {
      if (!onboardingPort) return;
      void onboardingPort
        .save(update, signalFor('save'))
        .then((updated) => {
          queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
        })
        .catch(() => {
          // Best-effort persistence: never block entering or dismissing.
        });
    },
    [onboardingPort, queryClient, signalFor],
  );

  const autoEligible =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolderPath === null &&
    !hasProjects &&
    prefs !== null &&
    !prefs.completed &&
    !prefs.skipped &&
    !accessOpen &&
    !dismissedInSession &&
    !entry.createDialog.open;

  const dialogOpen = (manualOpen || autoEligible) && !entry.folderWarningDialog.open;

  // When a folder opens while the guide is active (e.g. via "Open an existing
  // folder" on Step 1), close the guide and record completion.
  const previousFolderRef = useRef<string | null>(activeFolderPath);
  useEffect(() => {
    const previous = previousFolderRef.current;
    previousFolderRef.current = activeFolderPath;
    if (activeFolderPath !== null && activeFolderPath !== previous) {
      setManualOpen(false);
      setDismissedInSession(true);
      if (prefs && !prefs.completed) {
        persistState({ completed: true });
      }
    }
  }, [activeFolderPath, persistState, prefs]);

  const handleComplete = useCallback(() => {
    setManualOpen(false);
    setDismissedInSession(true);
    if (!prefs?.completed) {
      persistState({ completed: true });
    }
  }, [persistState, prefs?.completed]);

  const handleDismiss = useCallback(() => {
    setManualOpen(false);
    setDismissedInSession(true);
    if (prefs && !prefs.completed && !prefs.skipped) {
      persistState({ skipped: true });
    }
  }, [persistState, prefs]);

  const handleEnterFolder = useCallback(
    async (folderPath: string, signal: AbortSignal) => {
      await dependencies.workspace.adapters.lifecycle.enterFolder(folderPath, signal);
      setManualOpen(false);
    },
    [dependencies.workspace.adapters.lifecycle],
  );

  const handleProjectCreated = useCallback(
    (folderPath: string, moduleIds: readonly string[]) => {
      void queryClient.invalidateQueries({ queryKey: COPY_LOCATION_KEY });
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.project });
      onProjectCreated?.(folderPath, moduleIds);
    },
    [onProjectCreated, queryClient],
  );

  const openSetupGuide = useCallback(() => {
    onCloseSettings();
    setDialogSession((count) => count + 1);
    setManualOpen(true);
  }, [onCloseSettings]);

  const modalSurface = onboardingPort ? (
    <OnboardingDialog
      key={dialogSession}
      availableTemplates={templates}
      creator={dependencies.workspace.adapters.createProject}
      folderPicker={dependencies.project.folderPicker}
      onComplete={handleComplete}
      onDismiss={handleDismiss}
      onEnterFolder={handleEnterFolder}
      onOpenExistingFolder={entry.open}
      onProjectCreated={handleProjectCreated}
      open={dialogOpen}
      openFailure={entry.failure}
      openingExisting={entry.pendingRequest?.kind === 'open'}
    />
  ) : null;

  return {
    modalSurface,
    openSetupGuide: onboardingPort ? openSetupGuide : undefined,
  };
}
