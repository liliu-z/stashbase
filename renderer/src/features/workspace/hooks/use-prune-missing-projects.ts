/** Automatically prunes confirmed-missing recent projects (and their AppData
 *  derived text / state) when the Welcome screen opens or regains focus. */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';

import type {
  ProjectLifecyclePort,
  ProjectRegistryPort,
} from '@/features/workspace/application/ports';
import {
  retireWorkspaceQueries,
  workspaceQueryKeys,
} from '@/features/workspace/application/queries';
import type { ProjectRegistrySnapshot } from '@/features/workspace/domain/project';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';
import { useWindowFocus } from '@/shared/runtime/use-window-focus';

const FOCUS_PRUNE_COOLDOWN_MS = 1_000;

interface UsePruneMissingProjectsOptions {
  api: ProjectRegistryPort;
  enabled: boolean;
  hasRecentProjects: boolean;
  lifecycle: ProjectLifecyclePort;
  paused: boolean;
}

export function usePruneMissingProjects({
  api,
  enabled,
  hasRecentProjects,
  lifecycle,
  paused,
}: UsePruneMissingProjectsOptions): void {
  const queryClient = useQueryClient();
  const signalFor = useRequestSignals<'prune'>();
  const inFlightRef = useRef(false);
  const lastFinishedAtRef = useRef(0);
  const ranForOpenRef = useRef(false);
  const activeSignalRef = useRef<AbortSignal | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const hasRecentRef = useRef(hasRecentProjects);
  hasRecentRef.current = hasRecentProjects;

  const abortInFlight = useCallback(() => {
    if (!activeSignalRef.current) return;
    signalFor('prune');
    activeSignalRef.current = null;
    inFlightRef.current = false;
  }, [signalFor]);

  const runPrune = useCallback(() => {
    if (inFlightRef.current || pausedRef.current || !hasRecentRef.current) return;
    inFlightRef.current = true;
    const signal = signalFor('prune');
    activeSignalRef.current = signal;
    void api
      .pruneMissing(signal)
      .then((result) => {
        if (signal.aborted) return;
        const removedSet = new Set(result.removed);
        const currentPaths = new Set(result.snapshot.projects.map((member) => member.path));
        queryClient.setQueryData<ProjectRegistrySnapshot>(
          workspaceQueryKeys.project,
          (previous) => {
            if (!previous) return result.snapshot;
            const nextProjects = previous.projects.filter(
              (member) => !removedSet.has(member.path) && currentPaths.has(member.path),
            );
            if (nextProjects.length === previous.projects.length) return previous;
            return {
              ...previous,
              projects: nextProjects,
            };
          },
        );
        for (const removedPath of result.removed) {
          void retireWorkspaceQueries(queryClient, removedPath);
          // swallowed: peer-window removal broadcast is best-effort; peer windows reconcile on focus.
          void lifecycle.notifyFolderRemoved(removedPath).catch(() => undefined);
        }
      })
      .catch(() => {
        // Background cleanup is best-effort; never block or clutter Welcome.
      })
      .finally(() => {
        if (activeSignalRef.current === signal) {
          activeSignalRef.current = null;
          inFlightRef.current = false;
          lastFinishedAtRef.current = Date.now();
        }
      });
  }, [api, lifecycle, queryClient, signalFor]);

  useEffect(() => {
    if (!enabled) {
      ranForOpenRef.current = false;
      abortInFlight();
      return;
    }
    if (!ranForOpenRef.current && hasRecentProjects && !paused) {
      ranForOpenRef.current = true;
      runPrune();
    }
  }, [abortInFlight, enabled, hasRecentProjects, paused, runPrune]);

  const handleFocus = useCallback(() => {
    if (Date.now() - lastFinishedAtRef.current < FOCUS_PRUNE_COOLDOWN_MS) return;
    runPrune();
  }, [runPrune]);

  useWindowFocus(handleFocus, enabled);

  useEffect(() => abortInFlight, [abortInFlight]);
}
