/**
 * Coordinates first-time and new-account onboarding visibility, Settings
 * personalization with inline template generation/selection, template preview,
 * and workspace registration cache invalidation.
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
import {
  ONBOARDING_PREFERENCES_QUERY_KEY,
  OnboardingFlow,
  OnboardingSettingsGroup,
  useOnboardingPreferences,
  type OnboardingPreviewContext,
  type OnboardingStepId,
} from '@/features/onboarding/public';
import { useAccountView } from '@/features/settings/public';
import { TemplateEntryPage, useTemplates, type TemplateEntry } from '@/features/templates/public';
import {
  ProjectWelcome,
  workspaceQueryKeys,
  type ProjectEntry,
  type ProjectRegistrySnapshot,
} from '@/features/workspace/public';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export interface OnboardingExperience {
  welcomeSurface: ReactNode;
  settingsSection: ReactNode;
  modalSurface: ReactNode;
}

export function useOnboardingExperience({
  entry,
  featuredTemplate = null,
  templatesBand,
  project,
  isRestoringSession,
  onCloseSettings,
}: {
  entry: ProjectEntry;
  featuredTemplate?: { readonly id: string; readonly name: string } | null | undefined;
  templatesBand: ReactNode;
  project: ProjectRegistrySnapshot | null;
  isRestoringSession: boolean;
  onCloseSettings(): void;
}): OnboardingExperience {
  const dependencies = useDependencies();
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<'prompted' | 'select'>();
  const onboardingPort = dependencies.onboarding;
  const prefsQuery = useOnboardingPreferences(onboardingPort);
  const templates = useTemplates(dependencies.templates);
  const { account, accessOpen } = useAccountView();
  const [relaunchOpen, setRelaunchOpen] = useState(false);
  const [relaunchStage, setRelaunchStage] = useState<OnboardingStepId>('interests');
  const [welcomeSessionActive, setWelcomeSessionActive] = useState(false);
  const [dismissedAccountModal, setDismissedAccountModal] = useState<string | null>(null);
  const [settingsPreviewId, setSettingsPreviewId] = useState<string | null>(null);

  const activeFolder = project?.activeFolder ?? null;
  const hasProjects = (project?.projects.length ?? 0) > 0;
  const prefs = prefsQuery.data ?? null;
  const rawAccountIdentity = account?.signedIn
    ? (account.email ?? account.displayName ?? account.generation ?? 'signed-in')
        .trim()
        .toLowerCase()
    : '';
  const accountId = rawAccountIdentity.length > 0 ? rawAccountIdentity : null;
  const accountNeedsOnboarding =
    accountId !== null && prefs !== null && !(prefs.promptedAccounts ?? []).includes(accountId);

  const checkingFirstRun =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolder === null &&
    !hasProjects &&
    prefsQuery.isPending;

  const firstRunEligible =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    prefs !== null &&
    !accessOpen &&
    (accountNeedsOnboarding || (!hasProjects && !prefs.completed && !prefs.skipped));

  if (firstRunEligible && activeFolder === null && !welcomeSessionActive) {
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
    !accessOpen &&
    (firstRunEligible || welcomeSessionActive);

  const autoAccountModalOpen =
    Boolean(onboardingPort) &&
    !isRestoringSession &&
    project !== null &&
    activeFolder !== null &&
    !accessOpen &&
    accountNeedsOnboarding &&
    dismissedAccountModal !== accountId;

  const modalOpen = relaunchOpen || autoAccountModalOpen;

  const markAccountPrompted = useCallback(
    async (id: string | null) => {
      if (!onboardingPort || !id || !prefs) return;
      const existing = prefs.promptedAccounts ?? [];
      if (existing.includes(id)) return;
      try {
        const updated = await onboardingPort.save(
          { promptedAccounts: [...existing, id] },
          signalFor('prompted'),
        );
        queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
      } catch {
        // Best-effort persistence when dismissing account modal.
      }
    },
    [onboardingPort, prefs, queryClient, signalFor],
  );

  const closeModal = useCallback(() => {
    setRelaunchOpen(false);
    if (autoAccountModalOpen && accountId) {
      setDismissedAccountModal(accountId);
      void markAccountPrompted(accountId);
    }
  }, [accountId, autoAccountModalOpen, markAccountPrompted]);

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
    (context: OnboardingPreviewContext) => {
      const templateEntry: TemplateEntry = templates.entries.find(
        (item) => item.id === context.template.id,
      ) ?? {
        id: context.template.id,
        name: context.template.name,
        category: context.template.category,
        description: context.template.description,
        about: context.template.about,
        dir: context.template.dir ?? context.template.id,
        screenshot: context.template.screenshot,
        author: null,
        authorUrl: null,
        sourceUrl: context.template.sourceUrl ?? null,
      };
      return (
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
            <TemplateEntryPage
              copying={false}
              entry={templateEntry}
              onBack={context.onClose}
              onCopy={() => {
                context.onToggleSelect();
                context.onClose();
              }}
            />
          </DialogContent>
        </Dialog>
      );
    },
    [templates.entries],
  );

  const settingsPreviewEntry = settingsPreviewId
    ? (templates.entries.find((item) => item.id === settingsPreviewId) ?? null)
    : null;

  const welcomeInitialStage: OnboardingStepId | undefined =
    accountNeedsOnboarding && (prefs?.completed || prefs?.skipped) ? 'welcome' : undefined;

  const welcomeSurface =
    showInWelcome && onboardingPort ? (
      <OnboardingFlow
        accountEmail={accountId}
        availableTemplates={templates.entries}
        folderPicker={dependencies.project.folderPicker}
        initialPreferences={prefs}
        initialStage={welcomeInitialStage}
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
        featuredTemplate={featuredTemplate}
        isRestoringSession={isRestoringSession || checkingFirstRun}
        onOpenFeaturedTemplate={
          featuredTemplate
            ? () => entry.createWithModules([featuredTemplate.id], featuredTemplate.name)
            : undefined
        }
        revealLabel={dependencies.workspace.revealLabel}
        templates={templatesBand}
      />
    );

  const settingsSection = onboardingPort ? (
    <OnboardingSettingsGroup
      availableTemplates={templates.entries}
      onCreateWorkspace={() => {
        onCloseSettings();
        setRelaunchStage('workspace');
        setRelaunchOpen(true);
      }}
      onPreviewTemplate={(template) => setSettingsPreviewId(template.id)}
      onStartSetupGuide={() => {
        onCloseSettings();
        setRelaunchStage('interests');
        setRelaunchOpen(true);
      }}
      port={onboardingPort}
    />
  ) : null;

  const modalSurface = (
    <>
      {modalOpen && onboardingPort && (
        <Dialog onOpenChange={(next) => !next && closeModal()} open={modalOpen}>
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
                accountEmail={accountId}
                availableTemplates={templates.entries}
                folderPicker={dependencies.project.folderPicker}
                initialPreferences={prefs}
                initialStage={autoAccountModalOpen ? 'welcome' : relaunchStage}
                onEnterWorkspace={enterWorkspace}
                onSkipComplete={closeModal}
                onWorkspaceRegistered={invalidateProject}
                port={onboardingPort}
                renderPreview={renderPreview}
              />
            </div>
          </DialogContent>
        </Dialog>
      )}
      {settingsPreviewEntry &&
        onboardingPort &&
        prefs &&
        renderPreview({
          template: settingsPreviewEntry,
          selected: prefs.selectedTemplateIds.includes(settingsPreviewEntry.id),
          onClose: () => setSettingsPreviewId(null),
          onToggleSelect: () => {
            const current = prefs.selectedTemplateIds;
            const nextSelected = current.includes(settingsPreviewEntry.id)
              ? current.filter((id) => id !== settingsPreviewEntry.id)
              : [...current, settingsPreviewEntry.id];
            void onboardingPort
              .save({ selectedTemplateIds: nextSelected }, signalFor('select'))
              .then((updated) => {
                queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
              })
              .catch(() => {});
          },
        })}
    </>
  );

  return {
    welcomeSurface,
    settingsSection,
    modalSurface,
  };
}
