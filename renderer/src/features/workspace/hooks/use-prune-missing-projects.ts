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
  const inFlightRef = useRef(false);
  const lastFinishedAtRef = useRef(0);
  const ranForOpenRef = useRef(false);
  const controllerRef = useRef<AbortController | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const hasRecentRef = useRef(hasRecentProjects);
  hasRecentRef.current = hasRecentProjects;

  const abortInFlight = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    inFlightRef.current = false;
  }, []);

  const runPrune = useCallback(() => {
    if (inFlightRef.current || pausedRef.current || !hasRecentRef.current) return;
    inFlightRef.current = true;
    const controller = new AbortController();
    controllerRef.current = controller;
    void api
      .pruneMissing(controller.signal)
      .then((result) => {
        if (controller.signal.aborted || result.removed.length === 0) return;
        const removedSet = new Set(result.removed);
        queryClient.setQueryData<ProjectRegistrySnapshot>(
          workspaceQueryKeys.project,
          (previous) => {
            if (!previous) return result.snapshot;
            return {
              ...previous,
              projects: previous.projects.filter((member) => !removedSet.has(member.path)),
            };
          },
        );
        for (const removedPath of result.removed) {
          void retireWorkspaceQueries(queryClient, removedPath);
          void lifecycle.notifyFolderRemoved(removedPath).catch(() => undefined);
        }
      })
      .catch(() => {
        // Background cleanup is best-effort; never block or clutter Welcome.
      })
      .finally(() => {
        if (controllerRef.current === controller) {
          controllerRef.current = null;
          inFlightRef.current = false;
          lastFinishedAtRef.current = Date.now();
        }
      });
  }, [api, lifecycle, queryClient]);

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
