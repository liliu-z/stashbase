/**
 * State machine for the 3-step first-run onboarding modal:
 *   1. `start`: open an existing folder OR create a new project
 *   2. `focus`: optional lightweight focus areas + short note
 *   3. `setup`: pick optional templates (recommended first) + project name & location
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  OnboardingCreateFailureLike,
  OnboardingFolderPickerPort,
  OnboardingProjectCreatorPort,
} from '@/features/onboarding/application/ports';
import {
  orderOnboardingTemplates,
  recommendTemplates,
} from '@/features/onboarding/domain/recommendations';
import type {
  OnboardingFocusId,
  OnboardingProjectSeed,
  OnboardingStep,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import type { FailureView } from '@/shared/domain/feature-error';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

const DEFAULT_PROJECT_NAME = 'My Project';

function asCreateFailure(error: unknown): OnboardingCreateFailureLike | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as Partial<OnboardingCreateFailureLike>;
  return typeof candidate.message === 'string'
    ? {
        message: candidate.message,
        outcome: candidate.outcome,
        destination: candidate.destination,
        retainedPath: candidate.retainedPath,
      }
    : null;
}

export interface UseOnboardingDialogInput {
  readonly availableTemplates: readonly OnboardingTemplate[];
  readonly creator: OnboardingProjectCreatorPort;
  readonly folderPicker: OnboardingFolderPickerPort;
  onComplete(): void;
  onDismiss(): void;
  onEnterFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  readonly onProjectCreated?:
    | ((folderPath: string, moduleIds: readonly string[]) => void)
    | undefined;
}

export function useOnboardingDialog({
  availableTemplates,
  creator,
  folderPicker,
  onComplete,
  onDismiss,
  onEnterFolder,
  onProjectCreated,
}: UseOnboardingDialogInput) {
  const signalFor = useRequestSignals<'location' | 'create'>();
  const mounted = useRef(true);
  const inFlight = useRef(false);

  const [step, setStep] = useState<OnboardingStep>('start');
  const [focusAreas, setFocusAreas] = useState<OnboardingFocusId[]>([]);
  const [note, setNote] = useState('');
  const [selectedTemplateIds, setSelectedTemplateIds] = useState<string[]>([]);
  const [templatesTouched, setTemplatesTouched] = useState(false);
  const [projectName, setProjectName] = useState(DEFAULT_PROJECT_NAME);
  const [location, setLocation] = useState<string | null>(null);
  const [locationLoaded, setLocationLoaded] = useState(false);
  const [creating, setCreating] = useState(false);
  const [failure, setFailure] = useState<FailureView | null>(null);
  const [existingPath, setExistingPath] = useState<string | null>(null);
  const [retainedPath, setRetainedPath] = useState<string | null>(null);
  const [retainedFailure, setRetainedFailure] = useState(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current = false;
    };
  }, []);

  useEffect(() => {
    if (step !== 'setup' || location !== null) return;
    const signal = signalFor('location');
    void creator
      .location(signal)
      .then((resolved) => {
        if (!mounted.current || signal.aborted) return;
        setLocation(resolved);
        setLocationLoaded(true);
      })
      .catch(() => {
        if (!mounted.current || signal.aborted) return;
        setLocationLoaded(true);
      });
  }, [creator, location, signalFor, step]);

  const recommendations = useMemo(
    () => recommendTemplates(focusAreas, availableTemplates, note),
    [availableTemplates, focusAreas, note],
  );

  const { orderedTemplates, recommendedById } = useMemo(
    () => orderOnboardingTemplates(recommendations, availableTemplates),
    [availableTemplates, recommendations],
  );

  const availableIdSet = useMemo(
    () => new Set(availableTemplates.map((template) => template.id)),
    [availableTemplates],
  );

  const activeSelectedIds = useMemo(
    () => selectedTemplateIds.filter((id) => availableIdSet.has(id)),
    [availableIdSet, selectedTemplateIds],
  );

  const trimmedName = projectName.trim();
  const nameIssue = trimmedName ? creator.folderNameIssue(trimmedName) : null;
  const inputLocked = creating || retainedPath !== null;
  const canCreate =
    !creating &&
    !retainedFailure &&
    (retainedPath !== null || (trimmedName.length > 0 && !nameIssue && Boolean(location)));

  const clearErrors = useCallback(() => {
    setFailure(null);
    setExistingPath(null);
    setRetainedFailure(false);
  }, []);

  const goToStep = useCallback(
    (next: OnboardingStep) => {
      if (creating) return;
      clearErrors();
      setStep(next);
    },
    [clearErrors, creating],
  );

  const toggleFocus = useCallback((id: OnboardingFocusId) => {
    setFocusAreas((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  }, []);

  const updateNote = useCallback((value: string) => {
    setNote(value.slice(0, 300));
  }, []);

  const continueFromFocus = useCallback(() => {
    if (!templatesTouched) {
      setSelectedTemplateIds(recommendations.map((item) => item.template.id));
    }
    clearErrors();
    setStep('setup');
  }, [clearErrors, recommendations, templatesTouched]);

  const skipFocus = useCallback(() => {
    setFocusAreas([]);
    setNote('');
    if (!templatesTouched) {
      setSelectedTemplateIds([]);
    }
    clearErrors();
    setStep('setup');
  }, [clearErrors, templatesTouched]);

  const toggleTemplate = useCallback(
    (id: string) => {
      if (inputLocked || !availableIdSet.has(id)) return;
      setTemplatesTouched(true);
      setSelectedTemplateIds((current) =>
        current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
      );
      clearErrors();
    },
    [availableIdSet, clearErrors, inputLocked],
  );

  const updateProjectName = useCallback(
    (value: string) => {
      if (inputLocked) return;
      setProjectName(value);
      clearErrors();
    },
    [clearErrors, inputLocked],
  );

  const chooseLocation = useCallback(async () => {
    if (inputLocked) return;
    const pick = await folderPicker.chooseFolder(location ? { defaultPath: location } : undefined);
    if (!mounted.current || pick.status === 'cancelled') return;
    if (pick.status !== 'selected') {
      setFailure({
        tone: 'capability',
        message: 'Could not open the folder picker; location unchanged.',
      });
      return;
    }
    setLocation(pick.folderPath);
    setLocationLoaded(true);
    clearErrors();
  }, [clearErrors, folderPicker, inputLocked, location]);

  const startAnotherProject = useCallback(() => {
    if (creating) return;
    setRetainedPath(null);
    clearErrors();
  }, [clearErrors, creating]);

  const runCreateOrEnter = useCallback(
    async (overridePath: string | null) => {
      if (inFlight.current) return;
      const signal = signalFor('create');
      inFlight.current = true;
      setCreating(true);
      clearErrors();

      let targetPath = overridePath ?? retainedPath;
      try {
        if (!targetPath) {
          if (!trimmedName || nameIssue || !location) return;
          const trimmedNote = note.trim();
          const seed: OnboardingProjectSeed | undefined =
            focusAreas.length > 0 || trimmedNote.length > 0
              ? { focusAreas, note: trimmedNote }
              : undefined;
          targetPath = await creator.create(
            trimmedName,
            location,
            signal,
            activeSelectedIds.length > 0 ? activeSelectedIds : undefined,
            seed,
          );
          if (!mounted.current || signal.aborted) return;
          setRetainedPath(targetPath);
          onProjectCreated?.(targetPath, activeSelectedIds);
        }
        onComplete();
        await onEnterFolder(targetPath, signal);
      } catch (error) {
        if (!mounted.current || signal.aborted) return;
        const parsed = asCreateFailure(error);
        if (parsed) {
          const retainedFolder = parsed.outcome === 'retained' ? parsed.retainedPath : null;
          setExistingPath(
            parsed.destination?.directory ? parsed.destination.path : (retainedFolder ?? null),
          );
          setRetainedFailure(Boolean(retainedFolder));
          setFailure({
            tone: parsed.outcome === 'conflict' ? 'input' : 'capability',
            message: parsed.message,
          });
        } else {
          setFailure({
            tone: 'capability',
            message:
              targetPath !== null
                ? 'The project was created, but it could not be opened. Try again.'
                : 'The project folder could not be created. Try again.',
          });
        }
      } finally {
        inFlight.current = false;
        if (mounted.current) setCreating(false);
      }
    },
    [
      activeSelectedIds,
      clearErrors,
      creator,
      focusAreas,
      location,
      nameIssue,
      note,
      onComplete,
      onEnterFolder,
      onProjectCreated,
      retainedPath,
      signalFor,
      trimmedName,
    ],
  );

  const createAndOpen = useCallback(() => {
    void runCreateOrEnter(null);
  }, [runCreateOrEnter]);

  const openExistingDestination = useCallback(() => {
    if (!existingPath) return;
    setRetainedPath(existingPath);
    void runCreateOrEnter(existingPath);
  }, [existingPath, runCreateOrEnter]);

  const dismiss = useCallback(() => {
    signalFor('create');
    signalFor('location');
    inFlight.current = false;
    setCreating(false);
    onDismiss();
  }, [onDismiss, signalFor]);

  return {
    step,
    focusAreas,
    note,
    orderedTemplates,
    recommendedById,
    selectedTemplateIds: activeSelectedIds,
    projectName,
    nameIssue,
    location,
    locationLoaded,
    creating,
    inputLocked,
    canCreate,
    failure,
    existingPath,
    retainedPath,
    goToStep,
    toggleFocus,
    updateNote,
    continueFromFocus,
    skipFocus,
    toggleTemplate,
    updateProjectName,
    chooseLocation,
    startAnotherProject,
    createAndOpen,
    openExistingDestination,
    dismiss,
  };
}
