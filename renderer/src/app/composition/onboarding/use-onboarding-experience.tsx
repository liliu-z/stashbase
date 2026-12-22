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
  type OnboardingStep,
  type OnboardingStepEvent,
} from '@/features/onboarding/public';
import { useAccountView } from '@/features/settings/public';
import type { TemplateEntry, TemplateFocusOption } from '@/features/templates/public';
import {
  workspaceQueryKeys,
  type ProjectEntry,
  type ProjectOpenOutcome,
  type ProjectRegistrySnapshot,
} from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

const COPY_LOCATION_KEY = ['project', 'copy-location'] as const;

interface OnboardingTelemetrySession {
  readonly id: string;
  readonly entry: 'auto' | 'settings';
  step: OnboardingStep;
  stepShownAt: number;
  settled: boolean;
  setupInFlight: boolean;
  openExistingPending: boolean;
}

export interface OnboardingExperience {
  readonly modalSurface: ReactNode;
  readonly openSetupGuide: (() => void) | undefined;
  readonly onOpenExistingOutcome: (outcome: ProjectOpenOutcome) => void;
}

export function useOnboardingExperience({
  entry,
  focusOptions,
  templates,
  project,
  isRestoringSession,
  onCloseSettings,
  onProjectCreated,
}: {
  readonly entry: ProjectEntry;
  readonly focusOptions: readonly TemplateFocusOption[];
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
  const manualOpenRef = useRef(manualOpen);
  manualOpenRef.current = manualOpen;
  const sessionRef = useRef<OnboardingTelemetrySession | null>(null);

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

  const recordStepEvent = useCallback(
    (session: OnboardingTelemetrySession, event: OnboardingStepEvent) => {
      dependencies.recordUsage({
        event: 'onboarding_step',
        onboarding_id: session.id,
        entry: session.entry,
        step: event.step,
        action: event.action,
        ...(event.reason !== undefined ? { reason: event.reason } : {}),
        ...(event.focusCount !== undefined ? { focus_count: event.focusCount } : {}),
        ...(event.hasNote !== undefined ? { has_note: event.hasNote } : {}),
        ...(event.templateCount !== undefined ? { template_count: event.templateCount } : {}),
        ...(event.elapsedMs !== undefined ? { elapsed_ms: event.elapsedMs } : {}),
      });
    },
    [dependencies],
  );

  const handleStepEvent = useCallback(
    (event: OnboardingStepEvent) => {
      if (event.action === 'shown') {
        let session = sessionRef.current;
        if (!session || session.settled) {
          session = {
            id: crypto.randomUUID(),
            entry: manualOpenRef.current ? 'settings' : 'auto',
            step: event.step,
            stepShownAt: performance.now(),
            settled: false,
            setupInFlight: false,
            openExistingPending: false,
          };
          sessionRef.current = session;
        } else {
          session.step = event.step;
          session.stepShownAt = performance.now();
          session.openExistingPending = false;
        }
        recordStepEvent(session, event);
        return;
      }

      const session = sessionRef.current;
      if (!session || session.settled) return;
      session.step = event.step;
      if (event.step === 'start' && event.action === 'open_existing') {
        session.openExistingPending = true;
      } else if (
        event.step === 'setup' &&
        (event.action === 'submit' || event.action === 'open_existing')
      ) {
        session.setupInFlight = true;
      } else if (event.step === 'setup' && event.action === 'failed') {
        session.setupInFlight = false;
      }

      const isTerminal =
        event.action === 'completed' ||
        event.action === 'dismissed' ||
        (event.step === 'start' && event.action === 'skipped');
      if (isTerminal) {
        session.settled = true;
        session.setupInFlight = false;
        session.openExistingPending = false;
      }
      recordStepEvent(session, event);
    },
    [recordStepEvent],
  );

  const onOpenExistingOutcome = useCallback(
    (outcome: ProjectOpenOutcome) => {
      const session = sessionRef.current;
      if (!session || session.settled || !session.openExistingPending) return;
      if (outcome === 'warning_shown') return;
      session.openExistingPending = false;
      const elapsedMs = Math.round(Math.max(0, performance.now() - session.stepShownAt));
      if (outcome === 'completed') {
        session.settled = true;
        setManualOpen(false);
        setDismissedInSession(true);
        if (prefs && !prefs.completed) {
          persistState({ completed: true });
        }
        recordStepEvent(session, { step: 'start', action: 'completed', elapsedMs });
      } else if (outcome === 'picker_cancelled') {
        recordStepEvent(session, {
          step: 'start',
          action: 'cancelled',
          reason: 'folder_picker_cancelled',
          elapsedMs,
        });
      } else if (outcome === 'warning_cancelled') {
        recordStepEvent(session, {
          step: 'start',
          action: 'cancelled',
          reason: 'folder_warning_cancelled',
          elapsedMs,
        });
      } else {
        recordStepEvent(session, {
          step: 'start',
          action: 'failed',
          reason: 'open_existing_failed',
          elapsedMs,
        });
      }
    },
    [persistState, prefs, recordStepEvent],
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
      const session = sessionRef.current;
      if (session && !session.settled && !session.setupInFlight) {
        session.settled = true;
        session.openExistingPending = false;
        recordStepEvent(session, {
          step: session.step,
          action: 'completed',
          elapsedMs: Math.round(Math.max(0, performance.now() - session.stepShownAt)),
        });
      }
      setManualOpen(false);
      setDismissedInSession(true);
      if (prefs && !prefs.completed) {
        persistState({ completed: true });
      }
    }
  }, [activeFolderPath, persistState, prefs, recordStepEvent]);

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
    sessionRef.current = null;
    manualOpenRef.current = true;
    setDialogSession((count) => count + 1);
    setManualOpen(true);
  }, [onCloseSettings]);

  const modalSurface = onboardingPort ? (
    <OnboardingDialog
      key={dialogSession}
      availableTemplates={templates}
      creator={dependencies.workspace.adapters.createProject}
      focusOptions={focusOptions}
      folderPicker={dependencies.project.folderPicker}
      onComplete={handleComplete}
      onDismiss={handleDismiss}
      onEnterFolder={handleEnterFolder}
      onOpenExistingFolder={entry.open}
      onProjectCreated={handleProjectCreated}
      onStepEvent={handleStepEvent}
      open={dialogOpen}
      openFailure={entry.failure}
      openingExisting={entry.pendingRequest?.kind === 'open'}
    />
  ) : null;

  return {
    modalSurface,
    openSetupGuide: onboardingPort ? openSetupGuide : undefined,
    onOpenExistingOutcome,
  };
}
