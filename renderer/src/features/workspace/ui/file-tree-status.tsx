import { LoaderCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { filesFailure } from '@/features/workspace/application/failure-messages';
import { FailureNotice } from '@/shared/ui/failure-notice';

/** The tree before it has a listing to show. */
export function FileTreeLoading() {
  return (
    <div className="flex items-center gap-2 px-4 py-5 text-caption text-muted-foreground">
      <LoaderCircle
        aria-hidden="true"
        className="size-3.5 motion-safe:animate-spin"
        strokeWidth={1.5}
      />
      Loading files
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

export function FileTreeSkippedLinks({ paths }: { paths: readonly string[] }) {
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
