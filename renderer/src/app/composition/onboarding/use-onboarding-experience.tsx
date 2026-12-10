/**
 * Coordinates first-time onboarding visibility, Settings relaunch, template
 * preview reuse, and workspace registration cache invalidation.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';

import { useDependencies } from '@/app/composition/dependency-context';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { GalleryEntryPage, useGallery } from '@/features/gallery/public';
import {
  OnboardingFlow,
  OnboardingSettingsGroup,
  useOnboardingPreferences,
  type OnboardingPreviewContext,
} from '@/features/onboarding/public';
import {
  ProjectWelcome,
  workspaceQueryKeys,
  type ProjectEntry,
  type ProjectRegistrySnapshot,
} from '@/features/workspace/public';

export interface OnboardingExperience {
  welcomeSurface: ReactNode;
  settingsSection: ReactNode;
  modalSurface: ReactNode;
}

export function useOnboardingExperience({
  entry,
  galleryBand,
  project,
  isRestoringSession,
  onCloseSettings,
}: {
  entry: ProjectEntry;
  galleryBand: ReactNode;
  project: ProjectRegistrySnapshot | null;
  isRestoringSession: boolean;
  onCloseSettings(): void;
}): OnboardingExperience {
  const dependencies = useDependencies();
  const queryClient = useQueryClient();
  const onboardingPort = dependencies.onboarding;
  const prefsQuery = useOnboardingPreferences(onboardingPort);
  const gallery = useGallery(dependencies.gallery);
  const [relaunchOpen, setRelaunchOpen] = useState(false);
  const [welcomeSessionActive, setWelcomeSessionActive] = useState(false);

  const activeFolder = project?.activeFolder ?? null;
  const hasProjects = (project?.projects.length ?? 0) > 0;
  const checkingFirstRun =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolder === null &&
    !hasProjects &&
    prefsQuery.isPending;

  const prefs = prefsQuery.data ?? null;
  const firstRunEligible =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolder === null &&
    !hasProjects &&
    prefs !== null &&
    !prefs.completed &&
    !prefs.skipped;

  if (firstRunEligible && !welcomeSessionActive) {
    setWelcomeSessionActive(true);
  }
  if (activeFolder !== null && welcomeSessionActive) {
    setWelcomeSessionActive(false);
  }

  const showInWelcome =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolder === null &&
    (firstRunEligible || welcomeSessionActive);

  const enterWorkspace = useCallback(
    async (folderPath: string, signal: AbortSignal) => {
      await dependencies.workspace.adapters.lifecycle.enterFolder(folderPath, signal);
      setRelaunchOpen(false);
    },
    [dependencies.workspace.adapters.lifecycle],
  );

  const invalidateProject = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.project });
  }, [queryClient]);

  const renderPreview = useCallback(
    (context: OnboardingPreviewContext) => (
      <Dialog onOpenChange={(next) => !next && context.onClose()} open>
        <DialogContent
          className="@container flex h-[min(86vh,46rem)] max-w-[min(94vw,80rem)] flex-col"
          width="wide"
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>Template preview</DialogTitle>
            <DialogDescription>
              Review what is included before adding it to your workspace.
            </DialogDescription>
          </DialogHeader>
          <GalleryEntryPage
            actionLabel={context.selected ? 'Remove selection' : 'Select template'}
            actionVariant={context.selected ? 'secondary' : 'primary'}
            backLabel="Back to recommendations"
            copying={false}
            entry={context.template}
            onBack={context.onClose}
            onCopy={() => {
              context.onToggleSelect();
              context.onClose();
            }}
          />
        </DialogContent>
      </Dialog>
    ),
    [],
  );

  const welcomeSurface =
    showInWelcome && onboardingPort ? (
      <OnboardingFlow
        availableTemplates={gallery.entries}
        folderPicker={dependencies.project.folderPicker}
        initialPreferences={prefs}
        onEnterWorkspace={enterWorkspace}
        onSkipComplete={() => setWelcomeSessionActive(false)}
        onWorkspaceRegistered={invalidateProject}
        port={onboardingPort}
        renderPreview={renderPreview}
      />
    ) : (
      <ProjectWelcome
        {...dependencies.project}
        entry={entry}
        gallery={galleryBand}
        isRestoringSession={isRestoringSession || checkingFirstRun}
        revealLabel={dependencies.workspace.revealLabel}
      />
    );

  const settingsSection = onboardingPort ? (
    <OnboardingSettingsGroup
      onStartSetupGuide={() => {
        onCloseSettings();
        setRelaunchOpen(true);
      }}
      port={onboardingPort}
    />
  ) : null;

  const modalSurface =
    relaunchOpen && onboardingPort ? (
      <Dialog onOpenChange={(next) => !next && setRelaunchOpen(false)} open={relaunchOpen}>
        <DialogContent
          aria-label="Workspace setup guide"
          className="flex h-[min(88vh,48rem)] max-w-[min(94vw,56rem)] flex-col overflow-hidden p-0"
          width="wide"
        >
          <DialogHeader className="sr-only">
            <DialogTitle>Workspace setup guide</DialogTitle>
            <DialogDescription>
              Personalize your interests, goals, and starter templates for a new workspace.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <OnboardingFlow
              availableTemplates={gallery.entries}
              folderPicker={dependencies.project.folderPicker}
              initialPreferences={prefs}
              initialStage="interests"
              onEnterWorkspace={enterWorkspace}
              onSkipComplete={() => setRelaunchOpen(false)}
              onWorkspaceRegistered={invalidateProject}
              port={onboardingPort}
              renderPreview={renderPreview}
            />
          </div>
        </DialogContent>
      </Dialog>
    ) : null;

  return {
    welcomeSurface,
    settingsSection,
    modalSurface,
  };
}
