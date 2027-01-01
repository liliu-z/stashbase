/**
 * Coordinates periodic, focus, tree-revision, and Agent-driven refreshes for
 * the open folder while pausing background polling if the folder scope is lost.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef } from 'react';

import type { AgentFilesChanged } from '@/features/agent/public';
import {
  folderListingScopeLost,
  folderListingTruncated,
  refreshFolderListing,
} from '@/features/workspace/public';
import { RENDERER_POLLING_INTERVALS } from '@/shared/domain/polling-intervals';
import type { SourceReference } from '@/shared/domain/source-reference';
import { usePageVisible } from '@/shared/runtime/use-page-visible';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';
import { useWindowFocus } from '@/shared/runtime/use-window-focus';

import { refreshFolder } from './refresh-folder';

export interface FolderRefreshOptions {
  /** The folder the workspace is on, or null while none is open. */
  folderPath: string | null;
  /** Restarts preparation for one source; resolves once the call settled. */
  reprocessSource(source: SourceReference): Promise<void>;
  /** Reconciles a folder with its disk; never rejects, resolving once settled. */
  syncFolder(folderPath: string, signal?: AbortSignal, options?: { fresh?: true }): Promise<void>;
  /** The host's tree revision for `folderPath`, or undefined before the
   *  first status poll answers. */
  treeVersion: number | undefined;
}

export interface FolderRefresh {
  /** Files an Agent wrote: show them, reload the documents they touched, then
   *  reconcile the folder's index and readiness. A turn that wrote through a
   *  shell command or a subagent names no file and takes the same path with
   *  no documents to reload. */
  onAgentFilesChanged(change: AgentFilesChanged): void;
  /** Restarts preparation for one source and re-reads the folder once the
   *  call has settled. Preparation changes what the tree and the status line
   *  say, so the two always travel together. */
  reprocess(source: SourceReference): void;
}

/**
 * Keeping the open folder's listing honest against writes the window did not
 * make.
 *
 * The host publishes a tree revision with every status poll when an app write
 * or reconcile may have changed the listing. Re-read it — but only after a
 * revision has been seen for *this* folder, otherwise every folder switch would
 * refetch a listing that was just fetched. The other source is the Agent, which
 * reports exactly which files its settled write changed, or that a settled turn
 * ran work it could not see into; those are refreshed directly and then
 * reconciled, and nothing here selects a file on its behalf. Returning focus to
 * the window also re-reads the listing and reconciles external filesystem edits.
 * While visible, one listing poll discovers external changes without requiring
 * a focus change or running search reconciliation on every tick.
 */
export function useFolderRefresh({
  folderPath,
  reprocessSource,
  syncFolder,
  treeVersion,
}: FolderRefreshOptions): FolderRefresh {
  const queryClient = useQueryClient();
  const visible = usePageVisible();
  const previouslyVisible = useRef(visible);
  const openSignal = useRequestSignals<'focus'>();
  const focusSync = useRef<{
    signal: AbortSignal;
    lastRefreshedAt: number;
    pending: boolean;
  } | null>(null);
  const trailingListingRefresh = useRef(false);
  const seenTreeVersion = useRef<{ folder: string | null; version: number | undefined }>({
    folder: null,
    version: undefined,
  });

  useEffect(() => {
    const signal = openSignal('focus');
    focusSync.current = folderPath ? { signal, lastRefreshedAt: -Infinity, pending: false } : null;
    trailingListingRefresh.current = false;
    return () => {
      focusSync.current = null;
      trailingListingRefresh.current = false;
    };
  }, [folderPath, openSignal]);

  const refreshExternalListing = useCallback(
    (options: { followUpIfInFlight?: boolean } = {}) => {
      if (!folderPath) return Promise.resolve();
      // Focus and polling share a pending read so slow folders are never starved
      // in an abort loop. When an explicit focus/visibility return arrives while
      // an older poll is already reading disk, queue one follow-up read once it
      // settles so files moved back right before focusing cannot be missed.
      const wasFetching =
        options.followUpIfInFlight === true &&
        queryClient.isFetching({ queryKey: ['workspace', 'folder', folderPath, 'files'] }) > 0;
      if (wasFetching) trailingListingRefresh.current = true;
      return refreshFolderListing(queryClient, folderPath, { cancelRefetch: false }).then(() => {
        if (!trailingListingRefresh.current) return;
        trailingListingRefresh.current = false;
        return refreshFolderListing(queryClient, folderPath, { cancelRefetch: false });
      });
    },
    [folderPath, queryClient],
  );

  const pollExternalListing = useCallback(() => {
    if (
      !folderPath ||
      folderListingScopeLost(queryClient, folderPath) ||
      folderListingTruncated(queryClient, folderPath)
    ) {
      return;
    }
    void refreshExternalListing();
  }, [folderPath, queryClient, refreshExternalListing]);

  useEffect(() => {
    const returned = visible && !previouslyVisible.current;
    previouslyVisible.current = visible;
    if (!folderPath || !visible) return;
    if (returned) void refreshExternalListing({ followUpIfInFlight: true });
    const timer = setInterval(pollExternalListing, RENDERER_POLLING_INTERVALS.folderListingMs);
    return () => clearInterval(timer);
  }, [folderPath, pollExternalListing, refreshExternalListing, visible]);

  const onFocus = useCallback(() => {
    const attempt = focusSync.current;
    if (!folderPath || !attempt) return;
    const runSync = () => {
      if (focusSync.current !== attempt) return;
      if (folderListingScopeLost(queryClient, folderPath)) return;
      if (Date.now() - attempt.lastRefreshedAt < 5_000) return;
      attempt.lastRefreshedAt = Date.now();
      if (attempt.pending) return;
      attempt.pending = true;
      void syncFolder(folderPath, attempt.signal).finally(() => {
        attempt.pending = false;
        if (focusSync.current !== attempt) return;
        refreshFolder(queryClient, folderPath, {
          listing: true,
          scheduledTasks: true,
          search: true,
          status: true,
        });
      });
    };
    // Browsing disk changes must not wait for indexing or its availability.
    const scopeLost = folderListingScopeLost(queryClient, folderPath);
    const refreshed = refreshExternalListing({ followUpIfInFlight: true });
    if (scopeLost) {
      // If the folder returned to disk while focused back in, reconcile as soon
      // as the refreshed listing confirms the scope is healthy again.
      void refreshed.then(runSync);
      return;
    }
    runSync();
  }, [folderPath, queryClient, refreshExternalListing, syncFolder]);

  useWindowFocus(onFocus, folderPath !== null);

  useEffect(() => {
    if (treeVersion === undefined || !folderPath) return;
    const seen = seenTreeVersion.current;
    seenTreeVersion.current = { folder: folderPath, version: treeVersion };
    if (seen.folder !== folderPath || seen.version === undefined) return;
    if (seen.version === treeVersion) return;
    // Share an in-flight listing read so repeated tree-version ticks on a slow
    // folder never starve the tree in an abort loop.
    void refreshFolderListing(queryClient, folderPath, { cancelRefetch: false });
    refreshFolder(queryClient, folderPath, {
      listing: false,
      scheduledTasks: true,
      search: true,
      status: false,
    });
  }, [folderPath, queryClient, treeVersion]);

  const refresh = useCallback(() => {
    if (!folderPath) return;
    refreshFolder(queryClient, folderPath, { listing: true, search: true, status: true });
  }, [folderPath, queryClient]);

  const onAgentFilesChanged = useCallback(
    ({ scope, sources }: AgentFilesChanged) => {
      if (scope.kind !== 'folder') return;
      const folder = scope.path;
      refreshFolder(queryClient, folder, {
        documents: sources,
        listing: true,
        scheduledTasks: true,
        search: true,
        status: false,
      });
      void syncFolder(folder, undefined, { fresh: true }).finally(() =>
        refreshFolder(queryClient, folder, {
          listing: true,
          scheduledTasks: true,
          search: true,
          status: true,
        }),
      );
    },
    [queryClient, syncFolder],
  );

  const reprocess = useCallback(
    (source: SourceReference) => void reprocessSource(source).finally(refresh),
    [refresh, reprocessSource],
  );

  return { onAgentFilesChanged, reprocess };
}
