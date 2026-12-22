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
  selectInitialTemplateIds,
} from '@/features/onboarding/domain/recommendations';
import type {
  OnboardingFocusId,
  OnboardingFocusOption,
  OnboardingProjectSeed,
  OnboardingStep,
  OnboardingStepEvent,
  OnboardingStepReason,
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

function createFailureReason(parsed: OnboardingCreateFailureLike | null): OnboardingStepReason {
  if (parsed?.outcome === 'conflict') return 'conflict';
  if (parsed?.outcome === 'retained') return 'retained';
  if (parsed?.outcome === 'refused') return 'refused';
  return 'create_failed';
}

export interface UseOnboardingDialogInput {
  readonly open: boolean;
  readonly availableTemplates: readonly OnboardingTemplate[];
  readonly focusOptions: readonly OnboardingFocusOption[];
  readonly creator: OnboardingProjectCreatorPort;
  readonly folderPicker: OnboardingFolderPickerPort;
  onOpenExistingFolder(): void;
  onComplete(): void;
  onDismiss(): void;
  onEnterFolder(folderPath: string, signal: AbortSignal): Promise<void>;
  readonly onProjectCreated?:
    | ((folderPath: string, moduleIds: readonly string[]) => void)
    | undefined;
  readonly onStepEvent?: ((event: OnboardingStepEvent) => void) | undefined;
}

export function useOnboardingDialog({
  open,
  availableTemplates,
  focusOptions,
  creator,
  folderPicker,
  onOpenExistingFolder,
  onComplete,
  onDismiss,
  onEnterFolder,
  onProjectCreated,
  onStepEvent,
}: UseOnboardingDialogInput) {
  const signalFor = useRequestSignals<'location' | 'create'>();
  const mounted = useRef(true);
  const inFlight = useRef(false);
  const shownInitialRef = useRef(false);
  const stepShownAtRef = useRef<number>(performance.now());
  const onStepEventRef = useRef(onStepEvent);
  onStepEventRef.current = onStepEvent;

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

  const stepElapsedMs = useCallback(
    () => Math.round(Math.max(0, performance.now() - stepShownAtRef.current)),
    [],
  );

  const emitStepEvent = useCallback((event: OnboardingStepEvent) => {
    onStepEventRef.current?.(event);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      inFlight.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open || shownInitialRef.current) return;
    shownInitialRef.current = true;
    stepShownAtRef.current = performance.now();
    emitStepEvent({ step, action: 'shown' });
  }, [emitStepEvent, open, step]);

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
        emitStepEvent({
          step: 'setup',
          action: 'failed',
          reason: 'location_unavailable',
          elapsedMs: stepElapsedMs(),
        });
      });
  }, [creator, emitStepEvent, location, signalFor, step, stepElapsedMs]);

  const focusLabelById = useMemo(
    () => new Map(focusOptions.map((option) => [option.id, option.label])),
    [focusOptions],
  );

  const activeFocusAreas = useMemo(
    () => focusAreas.filter((id) => focusLabelById.has(id)),
    [focusAreas, focusLabelById],
  );

  const recommendations = useMemo(
    () => recommendTemplates(activeFocusAreas, availableTemplates, note, focusOptions),
    [activeFocusAreas, availableTemplates, focusOptions, note],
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

  const enterStep = useCallback(
    (next: OnboardingStep) => {
      stepShownAtRef.current = performance.now();
      setStep(next);
      emitStepEvent({ step: next, action: 'shown' });
    },
    [emitStepEvent],
  );

  const startCreateNew = useCallback(() => {
    if (creating) return;
    emitStepEvent({ step: 'start', action: 'create_new', elapsedMs: stepElapsedMs() });
    clearErrors();
    enterStep('focus');
  }, [clearErrors, creating, emitStepEvent, enterStep, stepElapsedMs]);

  const openExistingFolder = useCallback(() => {
    emitStepEvent({ step: 'start', action: 'open_existing', elapsedMs: stepElapsedMs() });
    onOpenExistingFolder();
  }, [emitStepEvent, onOpenExistingFolder, stepElapsedMs]);

  const goBack = useCallback(
    (from: 'focus' | 'setup', to: 'start' | 'focus') => {
      if (creating) return;
      emitStepEvent({ step: from, action: 'back', elapsedMs: stepElapsedMs() });
      clearErrors();
      enterStep(to);
    },
    [clearErrors, creating, emitStepEvent, enterStep, stepElapsedMs],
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
    emitStepEvent({
      step: 'focus',
      action: 'continue',
      focusCount: activeFocusAreas.length,
      hasNote: note.trim().length > 0,
      elapsedMs: stepElapsedMs(),
    });
    if (!templatesTouched) {
      setSelectedTemplateIds(selectInitialTemplateIds(recommendations));
    }
    clearErrors();
    enterStep('setup');
  }, [
    activeFocusAreas.length,
    clearErrors,
    emitStepEvent,
    enterStep,
    note,
    recommendations,
    stepElapsedMs,
    templatesTouched,
  ]);

  const skipFocus = useCallback(() => {
    emitStepEvent({ step: 'focus', action: 'skipped', elapsedMs: stepElapsedMs() });
    setFocusAreas([]);
    setNote('');
    if (!templatesTouched) {
      setSelectedTemplateIds([]);
    }
    clearErrors();
    enterStep('setup');
  }, [clearErrors, emitStepEvent, enterStep, stepElapsedMs, templatesTouched]);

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
      emitStepEvent({
        step: 'setup',
        action: 'failed',
        reason: 'folder_picker_failed',
        elapsedMs: stepElapsedMs(),
      });
      setFailure({
        tone: 'capability',
        message: 'Could not open the folder picker; location unchanged.',
      });
      return;
    }
    setLocation(pick.folderPath);
    setLocationLoaded(true);
    clearErrors();
  }, [clearErrors, emitStepEvent, folderPicker, inputLocked, location, stepElapsedMs]);

  const startAnotherProject = useCallback(() => {
    if (creating) return;
    setRetainedPath(null);
    clearErrors();
  }, [clearErrors, creating]);

  const runCreateOrEnter = useCallback(
    async (overridePath: string | null) => {
      if (inFlight.current) return;
      const isOpeningExistingDestination = overridePath !== null;
      let targetPath = overridePath ?? retainedPath;
      if (!targetPath && (!trimmedName || nameIssue || !location)) return;

      const signal = signalFor('create');
      const templateCount = isOpeningExistingDestination ? undefined : activeSelectedIds.length;
      inFlight.current = true;
      setCreating(true);
      clearErrors();
      emitStepEvent({
        step: 'setup',
        action: isOpeningExistingDestination ? 'open_existing' : 'submit',
        ...(templateCount !== undefined ? { templateCount } : {}),
        elapsedMs: stepElapsedMs(),
      });

      try {
        if (!targetPath) {
          if (!trimmedName || nameIssue || !location) return;
          const trimmedNote = note.trim();
          const focusLabels = activeFocusAreas.map((id) => focusLabelById.get(id) ?? id);
          const seed: OnboardingProjectSeed | undefined =
            focusLabels.length > 0 || trimmedNote.length > 0
              ? { focusAreas: focusLabels, note: trimmedNote }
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
        if (!mounted.current || signal.aborted) return;
        emitStepEvent({
          step: 'setup',
          action: 'completed',
          ...(templateCount !== undefined ? { templateCount } : {}),
          elapsedMs: stepElapsedMs(),
        });
      } catch (error) {
        if (!mounted.current || signal.aborted) return;
        const parsed = asCreateFailure(error);
        const reason: OnboardingStepReason =
          targetPath !== null ? 'enter_failed' : createFailureReason(parsed);
        emitStepEvent({
          step: 'setup',
          action: 'failed',
          reason,
          ...(templateCount !== undefined ? { templateCount } : {}),
          elapsedMs: stepElapsedMs(),
        });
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
      activeFocusAreas,
      activeSelectedIds,
      clearErrors,
      creator,
      emitStepEvent,
      focusLabelById,
      location,
      nameIssue,
      note,
      onComplete,
      onEnterFolder,
      onProjectCreated,
      retainedPath,
      signalFor,
      stepElapsedMs,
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

  const dismiss = useCallback(
    (action: 'skipped' | 'dismissed' = 'dismissed') => {
      signalFor('create');
      signalFor('location');
      inFlight.current = false;
      setCreating(false);
      emitStepEvent({ step, action, elapsedMs: stepElapsedMs() });
      onDismiss();
    },
    [emitStepEvent, onDismiss, signalFor, step, stepElapsedMs],
  );

  return {
    step,
    focusAreas: activeFocusAreas,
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
    startCreateNew,
    openExistingFolder,
    goBack,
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
