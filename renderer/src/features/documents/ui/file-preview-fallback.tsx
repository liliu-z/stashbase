import { useQuery, type UseQueryOptions } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { DocumentRuntime } from '@/features/documents/application/document-runtime';
import type { DocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { useDocumentRefresh } from '@/features/documents/hooks/use-document-refresh';
import { usePreparedRead } from '@/features/documents/hooks/use-prepared-read';
import { RefreshFailedBanner } from '@/features/documents/ui/banner';
import { FilePlaceholder } from '@/features/documents/ui/file-placeholder';
import { formatFileSize } from '@/features/documents/ui/generic/presentation';
import type { DocumentViewerStatus } from '@/features/documents/ui/source/viewer';
import { isScopeLostError } from '@/shared/domain/feature-error';
import type { SourceReference } from '@/shared/domain/source-reference';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';
import { FailureLine } from '@/shared/ui/failure-notice';

export interface FilePreviewDocumentProps<Port> {
  active: boolean;
  api: Port;
  navigation: DocumentNavigationRuntime;
  onAskAgent?: ((selection: DocumentSelection) => void) | undefined;
  onReveal(source: SourceReference, signal: AbortSignal): Promise<void>;
  revealLabel: string;
  runtime: DocumentRuntime;
  status(status: DocumentViewerStatus): ReactNode;
}

interface Reveal {
  reveal(): Promise<void>;
  pending: boolean;
  error: boolean;
}

function useFilePreviewReveal(
  source: SourceReference,
  onReveal: (source: SourceReference, signal: AbortSignal) => Promise<void>,
) {
  const signalFor = useRequestSignals<'reveal'>();
  const [state, setState] = useState<'error' | 'idle' | 'pending'>('idle');
  const reveal = async () => {
    const signal = signalFor('reveal');
    setState('pending');
    try {
      await onReveal(source, signal);
      if (!signal.aborted) setState('idle');
    } catch {
      if (!signal.aborted) setState('error');
    }
  };
  return { reveal, pending: state === 'pending', error: state === 'error' };
}

export function useFilePreview<Preview>(
  query: UseQueryOptions<Preview>,
  {
    active,
    runtime,
    onReveal,
  }: Pick<FilePreviewDocumentProps<unknown>, 'active' | 'runtime' | 'onReveal'>,
) {
  const prepared = usePreparedRead(query.queryKey);
  const preview = useQuery({ ...query, refetchOnMount: !prepared });
  useDocumentRefresh(active && !isScopeLostError(preview.error), preview.refetch, prepared);
  const source = runtime.scope.source;
  const name = source.path.split('/').at(-1) ?? source.path;
  const reveal = useFilePreviewReveal(source, onReveal);
  const retry = () => void preview.refetch();
  return { name, preview, retry, reveal };
}

export function FilePreviewFallback({
  title,
  description,
  file,
  reveal,
  revealLabel,
  onRetry,
  hideActions,
}: {
  title: string;
  description: string;
  file?: { name: string; size?: number | undefined };
  reveal: Reveal;
  revealLabel: string;
  onRetry?: () => void;
  hideActions?: boolean;
}) {
  const action = (
    <Button
      loading={reveal.pending}
      onClick={() => void reveal.reveal()}
      size="compact"
      variant="tertiary"
    >
      {revealLabel}
    </Button>
  );
  return (
    <FilePlaceholder title={title} description={description} role={file ? 'status' : 'alert'}>
      {file && (
        <p className="mt-3 font-mono text-caption break-all text-muted-foreground">
          {file.name}
          {file.size === undefined ? '' : ` · ${formatFileSize(file.size)}`}
        </p>
      )}
      {!hideActions && (
        <div className="mt-4 flex justify-center gap-2">
          {onRetry && (
            <Button onClick={onRetry} size="compact" variant="tertiary">
              Retry
            </Button>
          )}
          {action}
        </div>
      )}
      {reveal.error && (
        <FailureLine className="mt-2" tone="input">
          The file could not be shown in the system file manager.
        </FailureLine>
      )}
    </FilePlaceholder>
  );
}

export function FilePreviewContent({
  children,
  refreshFailed,
  onRetry,
}: {
  children: ReactNode;
  refreshFailed: boolean;
  onRetry: () => void;
}) {
  return (
    <>
      {refreshFailed && <RefreshFailedBanner onRetry={onRetry} />}
      {children}
    </>
  );
}
