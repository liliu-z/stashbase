/** Shared narrow dialog frame and error formatting for project Cloud Sync workflows. */
import { useEffect, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import {
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { SyncRequestError } from '@/features/settings/application/sync-ports';

import { syncReason, syncText as t } from './sync-copy';

export function syncFolderName(root: string): string {
  return root.split(/[\\/]/).findLast(Boolean) ?? root;
}

export function syncFailureMessage(cause: unknown, fallback = 'Sync failed.'): string {
  const code =
    cause instanceof SyncRequestError
      ? cause.code
      : cause instanceof Error
        ? cause.message
        : 'local-error';
  return syncReason(code, true) ?? t(fallback);
}

export function SyncDialogFrame({
  initialFocus,
  title,
  description,
  root,
  error,
  children,
}: {
  initialFocus: 'first' | 'panel';
  title: string;
  description: string;
  root: string;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <DialogContent initialFocus={initialFocus} width="narrow">
      <DialogHeader className="pr-8">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription title={root}>{description}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3">
        {error && (
          <p role="alert" className="text-caption text-destructive">
            {error}
          </p>
        )}
        {children}
      </div>
    </DialogContent>
  );
}

export function useDeferredSyncLoad(enabled: boolean, load: () => Promise<void>) {
  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => void load(), 0);
    return () => clearTimeout(timer);
  }, [enabled, load]);
}

export function SyncDialogRetryFooter({
  onCancel,
  onRetry,
}: {
  onCancel(): void;
  onRetry(): void;
}) {
  return (
    <DialogFooter>
      <Button variant="tertiary" onClick={onCancel}>
        {t('Cancel')}
      </Button>
      <Button onClick={onRetry}>{t('Retry')}</Button>
    </DialogFooter>
  );
}
