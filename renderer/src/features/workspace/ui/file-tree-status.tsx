import { LoaderCircle } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { filesFailure } from '@/features/workspace/application/failure-messages';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureLine, FailureNotice } from '@/shared/ui/failure-notice';

import { ClipboardFailure } from './file-tree-clipboard';

const SLOW_LOADING_NOTICE_MS = 4_000;

export interface FileTreeLoadingProps {
  onChooseAnotherFolder?: (() => void) | undefined;
  onSlowNoticeShown?: (() => void) | undefined;
  slowThresholdMs?: number | undefined;
}

/** The tree before it has a listing to show. When a large or cloud-synced
 *  folder takes longer than a few seconds, surface an explicit escape hatch to
 *  switch folders instead of leaving the reader staring at a silent spinner. */
export function FileTreeLoading({
  onChooseAnotherFolder,
  onSlowNoticeShown,
  slowThresholdMs = SLOW_LOADING_NOTICE_MS,
}: FileTreeLoadingProps) {
  const [slow, setSlow] = useState(false);
  const reportedRef = useRef(false);
  const onShownRef = useRef(onSlowNoticeShown);
  onShownRef.current = onSlowNoticeShown;

  useEffect(() => {
    if (!onChooseAnotherFolder) return;
    const timer = setTimeout(() => {
      setSlow(true);
      if (!reportedRef.current) {
        reportedRef.current = true;
        onShownRef.current?.();
      }
    }, slowThresholdMs);
    return () => clearTimeout(timer);
  }, [onChooseAnotherFolder, slowThresholdMs]);

  return (
    <div className="px-4 py-5">
      <div className="flex items-center gap-2 text-caption text-muted-foreground">
        <LoaderCircle
          aria-hidden="true"
          className="size-3.5 motion-safe:animate-spin"
          strokeWidth={1.5}
        />
        Loading files
      </div>
      {slow && onChooseAnotherFolder && (
        <div className="mt-3 space-y-2 text-caption text-muted-foreground" role="status">
          <p>
            This folder is taking a while to read. StashBase works best with a smaller project
            folder.
          </p>
          <Button onClick={onChooseAnotherFolder} size="compact" variant="tertiary">
            Choose another folder
          </Button>
        </div>
      )}
    </div>
  );
}

export interface FileTreeUnavailableProps {
  error: unknown;
  onRetry(): void;
}

/** A listing that did not arrive. The sentence comes from the failure's kind,
 *  and recovery stays local to Files: the rest of the window is unaffected. */
export function FileTreeUnavailable({ error, onRetry }: FileTreeUnavailableProps) {
  return (
    <div className="px-4 py-4">
      <FailureNotice failure={filesFailure(error)} />
      <Button className="mt-2" onClick={onRetry} size="compact" variant="tertiary">
        Retry
      </Button>
    </div>
  );
}

function FileTreeSkippedLinks({ paths }: { paths: readonly string[] }) {
  if (paths.length === 0) return null;
  return (
    <details className="px-2 pt-2 text-caption text-muted-foreground">
      <summary className="cursor-pointer">
        <span role="status">
          Links skipped in {paths.length} {paths.length === 1 ? 'file' : 'files'}
        </span>
      </summary>
      <ul className="max-h-28 overflow-auto py-1 pl-4 break-all">
        {paths.map((path) => (
          <li key={path}>{path}</li>
        ))}
      </ul>
    </details>
  );
}

export function FileTreeStatusFooter({
  clipboardRefused,
  importRefusals,
  linksSkipped,
  refusal,
  revealError,
}: {
  clipboardRefused: boolean;
  importRefusals?: ReactNode;
  linksSkipped: readonly string[];
  refusal: FailureView | null;
  revealError: string | null;
}) {
  return (
    <>
      {refusal && <FailureNotice className="px-2 pt-2" failure={refusal} />}
      <FileTreeSkippedLinks paths={linksSkipped} />
      {revealError && (
        <FailureLine className="px-2 pt-2" tone="input">
          {revealError}
        </FailureLine>
      )}
      {clipboardRefused && <ClipboardFailure />}
      {importRefusals}
    </>
  );
}
