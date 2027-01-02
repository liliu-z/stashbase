/**
 * Loads immediate children for any expanded folder marked `lazy: true` in a
 * budget-truncated workspace listing, merging them into the React Query listing
 * cache so every tree gesture (click, keyboard, drag spring-open, reveal) works
 * uniformly without a separate tree state machine.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import type { FilesPort } from '@/features/workspace/application/ports';
import { workspaceQueryKeys } from '@/features/workspace/application/queries';
import type { WorkspaceRuntime } from '@/features/workspace/application/runtime';
import {
  mergeDirectoryChildren,
  type ExpandedFolders,
  type WorkspaceListing,
} from '@/features/workspace/domain/tree';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

export function useLazyDirectoryLoader(
  runtime: WorkspaceRuntime,
  api: FilesPort,
  listing: WorkspaceListing | undefined,
  expanded: ExpandedFolders,
): void {
  const queryClient = useQueryClient();
  const folderPath = runtime.scope.folder.path;
  const generation = runtime.scope.generation;
  const signalFor = useRequestSignals<string>();
  const inFlightRef = useRef(new Map<string, AbortSignal>());
  const failedRef = useRef(new Set<string>());

  useEffect(() => {
    const signals = inFlightRef.current;
    const failed = failedRef.current;
    return () => {
      for (const path of signals.keys()) signalFor(path);
      signals.clear();
      failed.clear();
    };
  }, [folderPath, generation, signalFor]);

  useEffect(() => {
    if (!listing?.truncated || !api.loadChildren) return;
    const loadChildren = api.loadChildren;
    const lazyExpanded = listing.folders.filter(
      (folder) =>
        folder.lazy === true &&
        folder.kind === 'normal' &&
        expanded[folder.path] === true &&
        !inFlightRef.current.has(folder.path) &&
        !failedRef.current.has(folder.path),
    );
    if (lazyExpanded.length === 0) return;

    const capturedScope = runtime.capture();
    for (const folder of lazyExpanded) {
      const signal = signalFor(folder.path);
      inFlightRef.current.set(folder.path, signal);
      void loadChildren(folderPath, folder.path, signal)
        .then((children) => {
          if (signal.aborted) return;
          runtime.accept(capturedScope, () => {
            queryClient.setQueryData<WorkspaceListing>(
              workspaceQueryKeys.files(folderPath),
              (current) =>
                current ? mergeDirectoryChildren(current, folder.path, children) : current,
            );
          });
        })
        .catch(() => {
          if (!signal.aborted) {
            failedRef.current.add(folder.path);
          }
        })
        .finally(() => {
          if (inFlightRef.current.get(folder.path) === signal) {
            inFlightRef.current.delete(folder.path);
          }
        });
    }
  }, [api.loadChildren, expanded, folderPath, listing, queryClient, runtime, signalFor]);
}
