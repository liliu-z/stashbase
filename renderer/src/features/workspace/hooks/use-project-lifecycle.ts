/**
 * Reconciliation between native folder membership and the mounted workspace.
 *
 * Both recovery paths — a folder the host says was removed, and a scope this
 * window lost — share one reconciliation lane: starting either abandons the
 * other, and every step after an await asks whether its own signal is still
 * the live one before writing anything. Unmounting aborts the lane.
 *
 * Telling the host which folder this window is on can itself fail, and a
 * window whose host disagrees about its folder can no longer reconcile
 * anything. That refusal is reported rather than swallowed.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { filesFailure } from '@/features/workspace/application/failure-messages';
import type {
  ProjectRegistryPort,
  ProjectLifecyclePort,
} from '@/features/workspace/application/ports';
import {
  workspaceQueryKeys,
  retireWorkspaceQueries,
} from '@/features/workspace/application/queries';
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';
import type { ProjectRegistrySnapshot } from '@/features/workspace/domain/project';
import type { WorkspaceScope } from '@/features/workspace/domain/workspace';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export function useProjectLifecycle(
  api: ProjectRegistryPort,
  lifecycle: ProjectLifecyclePort,
  runtime: WorkspaceRuntime | null,
  beforeRelease: (folderPath: string) => Promise<boolean> = async () => true,
) {
  const queryClient = useQueryClient();
  const runtimeRef = useRef(runtime);
  const signalFor = useRequestSignals<'reconcile'>();
  /** Tracks one active or failed rebind per (folder, generation) so a deleted
   *  directory cannot spin `recoverLostScope` into a retry loop while cached UI
   *  remains visible. Reset whenever the mounted workspace scope changes. */
  const rebindStateRef = useRef<{
    path: string;
    generation: number;
    status: 'pending' | 'failed';
  } | null>(null);

  useLayoutEffect(() => {
    const previous = runtimeRef.current;
    if (!runtime && previous) {
      const snapshot = queryClient.getQueryData<ProjectRegistrySnapshot>(
        workspaceQueryKeys.project,
      );
      const remainsAuthorized = snapshot?.projects.some(
        (member) => member.path === previous.scope.folder.path,
      );
      if (remainsAuthorized === false) previous.retire();
    }
    if (
      previous?.scope.folder.path !== runtime?.scope.folder.path ||
      previous?.scope.generation !== runtime?.scope.generation
    ) {
      rebindStateRef.current = null;
    }
    runtimeRef.current = runtime;
  }, [queryClient, runtime]);

  const retireFolder = useCallback(
    async (folderPath: string) => {
      const current = runtimeRef.current;
      if (current?.scope.folder.path === folderPath) {
        if (!(await beforeRelease(folderPath))) return false;
        current.retire();
      }
      await retireWorkspaceQueries(queryClient, folderPath);
      return true;
    },
    [beforeRelease, queryClient],
  );

  const reconcileRemovedFolder = useCallback(
    (folderPath: string) => {
      const signal = signalFor('reconcile');
      void api
        .load(signal)
        .then(async (snapshot) => {
          if (signal.aborted) return;
          const remainsAuthorized = snapshot.projects.some((member) => member.path === folderPath);
          if (!remainsAuthorized && !(await retireFolder(folderPath))) return;
          if (signal.aborted) return;
          queryClient.setQueryData(workspaceQueryKeys.project, snapshot);
        })
        .catch(() => {
          // The event is a reconciliation hint. Without authoritative membership,
          // preserve the mounted workspace and let its local recovery stay visible.
        });
    },
    [api, queryClient, retireFolder, signalFor],
  );

  const recoverLostScope = useCallback(
    (capturedScope: WorkspaceScope) => {
      const current = runtimeRef.current;
      if (
        !current ||
        current.scope.generation !== capturedScope.generation ||
        current.scope.folder.path !== capturedScope.folder.path
      ) {
        return;
      }
      const existing = rebindStateRef.current;
      if (
        existing &&
        existing.path === capturedScope.folder.path &&
        existing.generation === capturedScope.generation
      ) {
        return;
      }
      const attempt = {
        path: capturedScope.folder.path,
        generation: capturedScope.generation,
        status: 'pending' as const,
      };
      rebindStateRef.current = attempt;
      const signal = signalFor('reconcile');
      void api
        .load(signal)
        .then(async (snapshot) => {
          if (signal.aborted || runtimeRef.current !== current) {
            if (rebindStateRef.current === attempt) rebindStateRef.current = null;
            return;
          }
          const remainsAuthorized = snapshot.projects.some(
            (member) => member.path === capturedScope.folder.path,
          );
          if (!remainsAuthorized) {
            if (rebindStateRef.current === attempt) rebindStateRef.current = null;
            if (!(await retireFolder(capturedScope.folder.path))) return;
            if (!signal.aborted) queryClient.setQueryData(workspaceQueryKeys.project, snapshot);
            return;
          }
          if (
            snapshot.activeFolder?.path === capturedScope.folder.path &&
            snapshot.activeFolder.unavailable
          ) {
            // The host still holds this window's binding and already confirmed
            // the directory is unavailable on disk. Publish the unavailable
            // snapshot and stop automatic rebind attempts without firing a
            // doomed POST /api/projects/open.
            if (rebindStateRef.current === attempt) {
              rebindStateRef.current = { ...attempt, status: 'failed' };
            }
            queryClient.setQueryData(workspaceQueryKeys.project, snapshot);
            return;
          }

          try {
            const rebound = await api.openFolder(capturedScope.folder.path, signal);
            if (rebindStateRef.current === attempt) rebindStateRef.current = null;
            if (signal.aborted || runtimeRef.current !== current) return;
            // The folder is being re-read from scratch. Work captured against
            // the tree before that is no longer about this folder, so its
            // completions are retired rather than allowed to land on top.
            current.retireOperations();
            queryClient.setQueryData(workspaceQueryKeys.project, rebound);
            await queryClient.invalidateQueries({
              queryKey: workspaceQueryKeys.folder(capturedScope.folder.path),
            });
          } catch {
            // Membership still authorizes the folder, and the host answered
            // `api.load`, so this failure means the directory itself could not
            // be reopened (e.g. moved or unmounted on disk). Preserve cached UI
            // and stop automatic rebind attempts for this scope generation.
            if (rebindStateRef.current === attempt) {
              rebindStateRef.current = signal.aborted ? null : { ...attempt, status: 'failed' };
            }
          }
        })
        .catch(() => {
          // Server loss is not proof of scope loss; retain the runtime for retry.
          if (rebindStateRef.current === attempt) rebindStateRef.current = null;
        });
    },
    [api, queryClient, retireFolder, signalFor],
  );

  useEffect(() => {
    const unsubscribePreparation = lifecycle.onPrepareFolderRemoval(beforeRelease);
    const unsubscribeRemoval = lifecycle.onFolderRemoved(reconcileRemovedFolder);
    return () => {
      unsubscribePreparation();
      unsubscribeRemoval();
    };
  }, [beforeRelease, lifecycle, reconcileRemovedFolder]);

  const [failure, setFailure] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void lifecycle
      .setActiveFolder(runtime?.scope.folder.path ?? null)
      .then(() => {
        if (current) setFailure(null);
      })
      .catch((error: unknown) => {
        if (current) setFailure(filesFailure(error).message);
      });
    return () => {
      current = false;
    };
  }, [lifecycle, runtime?.scope.folder.path]);

  return { failure, recoverLostScope };
}
