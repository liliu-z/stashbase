/**
 * Multi-step onboarding flow state, recommendation computation, workspace
 * creation, and workspace entry coordination.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { onboardingFailureView } from '@/features/onboarding/application/failure-messages';
import type {
  OnboardingPort,
  OnboardingPreferencesUpdate,
} from '@/features/onboarding/application/ports';
import {
  filterValidOnboardingModuleIds,
  getRecommendedTemplates,
} from '@/features/onboarding/domain/recommendations';
import type {
  CreatedOnboardingWorkspace,
  OnboardingGoalId,
  OnboardingInterestId,
  OnboardingPreferences,
  OnboardingStepId,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import type { FailureView } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import { ONBOARDING_PREFERENCES_QUERY_KEY } from './use-onboarding-preferences';

export type OnboardingFlowStage = OnboardingStepId | 'completion';

export interface OnboardingFolderPicker {
  chooseFolder(options?: {
    defaultPath?: string;
  }): Promise<
    | { status: 'cancelled' }
    | { status: 'failed'; failure: { message: string } }
    | { status: 'selected'; folderPath: string }
  >;
}

export interface UseOnboardingFlowOptions {
  port: OnboardingPort;
  folderPicker: OnboardingFolderPicker;
  availableTemplates: readonly OnboardingTemplate[];
  initialPreferences: OnboardingPreferences | null;
  initialStage?: OnboardingStepId | undefined;
  accountEmail?: string | null | undefined;
  onEnterWorkspace(folderPath: string, signal: AbortSignal): Promise<void>;
  onSkipComplete?: (() => void) | undefined;
  onWorkspaceRegistered?: (() => void) | undefined;
}

function mergePromptedAccounts(
  existing: readonly string[] | undefined,
  accountEmail: string | null | undefined,
): string[] | undefined {
  const normalized = accountEmail?.trim().toLowerCase();
  if (!normalized) return undefined;
  const current = existing ?? [];
  return current.includes(normalized) ? [...current] : [...current, normalized];
}

export function useOnboardingFlow({
  port,
  folderPicker,
  availableTemplates,
  initialPreferences,
  initialStage,
  accountEmail,
  onEnterWorkspace,
  onSkipComplete,
  onWorkspaceRegistered,
}: UseOnboardingFlowOptions) {
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<'save' | 'location' | 'create' | 'open'>();
  const mounted = useRef(true);

  const [stage, setStage] = useState<OnboardingFlowStage>(
    initialStage ?? initialPreferences?.step ?? 'welcome',
  );
  const [interests, setInterests] = useState<OnboardingInterestId[]>(() => [
    ...(initialPreferences?.interests ?? []),
  ]);
  const [otherInterest, setOtherInterest] = useState(() => initialPreferences?.otherInterest ?? '');
  const [goals, setGoals] = useState<OnboardingGoalId[]>(() => [
    ...(initialPreferences?.goals ?? []),
  ]);
  const [rawSelectedTemplateIds, setRawSelectedTemplateIds] = useState<string[]>(() =>
    filterValidOnboardingModuleIds(initialPreferences?.selectedTemplateIds, availableTemplates),
  );
  const [selectionInitialized, setSelectionInitialized] = useState(
    () =>
      filterValidOnboardingModuleIds(initialPreferences?.selectedTemplateIds, availableTemplates)
        .length > 0,
  );
  const [workspaceName, setWorkspaceName] = useState(
    () => initialPreferences?.workspaceName || 'My Workspace',
  );
  const [location, setLocation] = useState<string | null>(null);
  const [locationLoaded, setLocationLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [opening, setOpening] = useState(false);
  const [failure, setFailure] = useState<FailureView | null>(null);
  const [createdWorkspace, setCreatedWorkspace] = useState<CreatedOnboardingWorkspace | null>(null);

  useEffect(() => {
    mounted.current = true;
    let active = true;
    const signal = signalFor('location');
    void port
      .location(signal)
      .then((resolved) => {
        if (active && mounted.current) {
          setLocation((current) => current ?? resolved);
          setLocationLoaded(true);
        }
      })
      .catch(() => {
        if (active && mounted.current) {
          setLocationLoaded(true);
        }
      });
    return () => {
      active = false;
      mounted.current = false;
    };
  }, [port, signalFor]);

  const recommendations = useMemo(
    () => getRecommendedTemplates(interests, goals, availableTemplates, otherInterest),
    [availableTemplates, goals, interests, otherInterest],
  );

  const selectedTemplateIds = useMemo(
    () => filterValidOnboardingModuleIds(rawSelectedTemplateIds, availableTemplates),
    [availableTemplates, rawSelectedTemplateIds],
  );

  const selectedTemplates = useMemo(
    () => availableTemplates.filter((template) => selectedTemplateIds.includes(template.id)),
    [availableTemplates, selectedTemplateIds],
  );

  const persist = useCallback(
    async (update: OnboardingPreferencesUpdate) => {
      try {
        const updated = await port.save(update, signalFor('save'));
        if (mounted.current) {
          queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
        }
        return updated;
      } catch {
        // Best-effort draft save on navigation; explicit skip/completion handles failure.
        return null;
      }
    },
    [port, queryClient, signalFor],
  );

  const goToStage = useCallback(
    (next: OnboardingFlowStage) => {
      setFailure(null);
      setStage(next);
      if (next !== 'completion') {
        void persist({
          step: next,
          interests,
          otherInterest,
          goals,
          selectedTemplateIds,
          workspaceName,
        });
      }
    },
    [goals, interests, otherInterest, persist, selectedTemplateIds, workspaceName],
  );

  const toggleInterest = useCallback((id: OnboardingInterestId) => {
    setInterests((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }, []);

  const toggleGoal = useCallback((id: OnboardingGoalId) => {
    setGoals((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }, []);

  const enterRecommendations = useCallback(() => {
    if (!selectionInitialized) {
      const nextSelected = filterValidOnboardingModuleIds(
        recommendations.map((item) => item.template.id),
        availableTemplates,
      );
      setRawSelectedTemplateIds(nextSelected);
      setFailure(null);
      setStage('recommendations');
      void persist({
        step: 'recommendations',
        interests,
        otherInterest,
        goals,
        selectedTemplateIds: nextSelected,
        workspaceName,
      });
      return;
    }
    goToStage('recommendations');
  }, [
    availableTemplates,
    goals,
    goToStage,
    interests,
    otherInterest,
    persist,
    recommendations,
    selectionInitialized,
    workspaceName,
  ]);

  const toggleTemplate = useCallback(
    (templateId: string) => {
      setSelectionInitialized(true);
      setRawSelectedTemplateIds((current) => {
        const validCurrent = filterValidOnboardingModuleIds(current, availableTemplates);
        const next = validCurrent.includes(templateId)
          ? validCurrent.filter((id) => id !== templateId)
          : [...validCurrent, templateId];
        return filterValidOnboardingModuleIds(next, availableTemplates);
      });
    },
    [availableTemplates],
  );

  const skipOnboarding = useCallback(async () => {
    setFailure(null);
    try {
      const nextPrompted = mergePromptedAccounts(
        initialPreferences?.promptedAccounts,
        accountEmail,
      );
      const updated = await port.save(
        {
          completed: true,
          skipped: true,
          interests,
          otherInterest,
          goals,
          selectedTemplateIds,
          workspaceName,
          ...(nextPrompted ? { promptedAccounts: nextPrompted } : {}),
        },
        signalFor('save'),
      );
      if (mounted.current) {
        queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
        onSkipComplete?.();
      }
    } catch (error) {
      if (mounted.current) setFailure(onboardingFailureView(error));
    }
  }, [
    accountEmail,
    goals,
    initialPreferences,
    interests,
    onSkipComplete,
    otherInterest,
    port,
    queryClient,
    selectedTemplateIds,
    signalFor,
    workspaceName,
  ]);

  const chooseLocation = useCallback(async () => {
    if (creating) return;
    setFailure(null);
    const chosen = await folderPicker.chooseFolder(
      location ? { defaultPath: location } : undefined,
    );
    if (!mounted.current) return;
    if (chosen.status === 'selected') {
      setLocation(chosen.folderPath);
      return;
    }
    if (chosen.status === 'failed') {
      setFailure({
        tone: 'capability',
        message: 'The folder picker is unavailable, so the location was not changed.',
      });
    }
  }, [creating, folderPicker, location]);

  const workspaceNameIssue = useMemo(() => {
    const trimmed = workspaceName.trim();
    if (!trimmed) return 'Enter a workspace name.';
    return port.folderNameIssue(trimmed);
  }, [port, workspaceName]);

  const createWorkspace = useCallback(async () => {
    if (creating || workspaceNameIssue || !location) return;
    setFailure(null);
    setCreating(true);
    const signal = signalFor('create');
    try {
      const result = await port.createWorkspace(
        {
          workspaceName: workspaceName.trim(),
          location,
          templates: selectedTemplates.map((template) => ({
            id: template.id,
            name: template.name,
            ...(template.dir ? { dir: template.dir } : {}),
            ...(template.sourceUrl ? { sourceUrl: template.sourceUrl } : {}),
          })),
          seed: {
            interests,
            goals,
            otherInterest,
          },
        },
        signal,
      );
      onWorkspaceRegistered?.();
      const nextPrompted = mergePromptedAccounts(
        initialPreferences?.promptedAccounts,
        accountEmail,
      );
      const updated = await port.save(
        {
          completed: true,
          skipped: false,
          interests,
          otherInterest,
          goals,
          selectedTemplateIds,
          workspaceName: result.workspaceName,
          ...(nextPrompted ? { promptedAccounts: nextPrompted } : {}),
        },
        signalFor('save'),
      );
      if (mounted.current) {
        queryClient.setQueryData(ONBOARDING_PREFERENCES_QUERY_KEY, updated);
        setCreatedWorkspace(result);
        setStage('completion');
      }
    } catch (error) {
      if (mounted.current && !signal.aborted) {
        setFailure(onboardingFailureView(error));
      }
    } finally {
      if (mounted.current) {
        setCreating(false);
      }
    }
  }, [
    accountEmail,
    creating,
    goals,
    initialPreferences,
    interests,
    location,
    onWorkspaceRegistered,
    otherInterest,
    port,
    queryClient,
    selectedTemplateIds,
    selectedTemplates,
    signalFor,
    workspaceName,
    workspaceNameIssue,
  ]);

  const openCreatedWorkspace = useCallback(async () => {
    if (!createdWorkspace || opening) return;
    setFailure(null);
    setOpening(true);
    const signal = signalFor('open');
    try {
      await onEnterWorkspace(createdWorkspace.path, signal);
    } catch (error) {
      if (mounted.current && !signal.aborted) {
        setFailure(onboardingFailureView(error));
      }
    } finally {
      if (mounted.current) {
        setOpening(false);
      }
    }
  }, [createdWorkspace, onEnterWorkspace, opening, signalFor]);

  return {
    stage,
    interests,
    otherInterest,
    goals,
    recommendations,
    availableTemplates,
    selectedTemplateIds,
    selectedTemplates,
    workspaceName,
    workspaceNameIssue,
    location,
    locationLoaded,
    creating,
    opening,
    failure,
    createdWorkspace,
    setOtherInterest,
    setWorkspaceName: (next: string) => {
      setFailure(null);
      setWorkspaceName(next);
    },
    toggleInterest,
    toggleGoal,
    toggleTemplate,
    selectTemplates: (templateIds: readonly string[]) => {
      setSelectionInitialized(true);
      setRawSelectedTemplateIds((current) =>
        filterValidOnboardingModuleIds([...current, ...templateIds], availableTemplates),
      );
    },
    clearSelectedTemplates: () => {
      setSelectionInitialized(true);
      setRawSelectedTemplateIds([]);
    },
    goToStage,
    enterRecommendations,
    skipOnboarding,
    chooseLocation,
    createWorkspace,
    openCreatedWorkspace,
  };
}
