/** Account-scoped Settings management panel for live Publications. */
import { useQuery } from '@tanstack/react-query';
import { Check, Copy, ExternalLink, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  PublishRequestError,
  type PublicationSummary,
  type PublishPort,
} from '@/features/publish/application/ports';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import {
  isPlaceholderPublishUrl,
  isPrivatePreviewUrl,
  publishBytes,
  publishReason,
  publishText as t,
} from './publish-copy';

export interface PublishedSettingsPanelProps {
  api: PublishPort;
  generation: string | null;
  signedIn?: boolean | undefined;
  onCopyLink?: (() => void) | undefined;
  onOpenAccount?: (() => void) | undefined;
  onOpenExternal(href: string): void;
  onRefresh(): void;
}

export function PublishedSettingsPanel({
  api,
  generation,
  signedIn = true,
  onCopyLink,
  onOpenAccount,
  onOpenExternal,
  onRefresh,
}: PublishedSettingsPanelProps) {
  const shape = useShape();
  const request = useRequestSignals();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['publish', 'publications', generation],
    queryFn: ({ signal }) => api.listPublications(generation, signal),
    enabled: signedIn,
    retry: false,
  });

  const authRequired =
    !signedIn || (list.error instanceof PublishRequestError && list.error.code === 'auth');

  const handleCopy = async (pub: PublicationSummary) => {
    try {
      await navigator.clipboard.writeText(pub.url);
      onCopyLink?.();
      setCopiedId(pub.id);
      setTimeout(() => setCopiedId((current) => (current === pub.id ? null : current)), 1800);
    } catch {
      /* Clipboard may be unavailable in restricted contexts. */
    }
  };

  const handleUnpublish = async (pub: PublicationSummary) => {
    const signal = request('unpublish');
    setBusy(true);
    setError(null);
    try {
      await api.unpublishById(
        generation,
        pub.id,
        pub.activeReleaseId,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      if (signal.aborted) return;
      setConfirming(null);
      void list.refetch();
      onRefresh();
    } catch (cause) {
      if (signal.aborted) return;
      const code = cause instanceof PublishRequestError ? cause.code : 'local-error';
      setError(publishReason(code));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="text-heading font-semibold text-foreground">{t('Published pages')}</h2>
        <p className="mt-1 text-caption text-muted-foreground">
          {t(
            'Anyone with the public link can view and download a snapshot. Private previews stay private when updated.',
          )}
        </p>
      </div>

      {authRequired ? (
        <div className="flex flex-col items-start gap-3">
          <p className="text-caption text-muted-foreground">{publishReason('auth')}</p>
          {onOpenAccount && (
            <Button size="compact" onClick={onOpenAccount}>
              {t('Sign in')}
            </Button>
          )}
        </div>
      ) : (
        <>
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              variant="secondary"
              disabled={busy || list.isFetching}
              onClick={() => void list.refetch()}
            >
              {t('Refresh')}
            </Button>
          </div>

          {error && (
            <p role="alert" className="text-caption text-decision">
              {error}
            </p>
          )}
          {list.isError && (
            <p role="alert" className="text-caption text-muted-foreground">
              {t('Unable to load published pages. Try again online.')}
            </p>
          )}
          {!list.data && !list.isError && (
            <p role="status" className="text-caption text-muted-foreground">
              {t('Checking published pages…')}
            </p>
          )}

          {list.data && (
            <>
              <div className={cn('border border-border bg-surface-1 p-3 text-caption', shape.item)}>
                <p className="font-medium text-foreground">{t('Account storage')}</p>
                <p className="mt-1 text-muted-foreground">
                  {t('Storage')}: {publishBytes(list.data.usage.usedBytes)} /{' '}
                  {publishBytes(list.data.usage.limitBytes)}
                  {list.data.usage.publicationCount !== undefined
                    ? ` · ${t('Publications')}: ${list.data.usage.publicationCount}${
                        list.data.usage.publicationLimit !== undefined
                          ? ` / ${list.data.usage.publicationLimit}`
                          : ''
                      }`
                    : ''}
                </p>
              </div>

              {list.data.publications.length === 0 ? (
                <p className="text-caption text-muted-foreground">{t('No published pages yet')}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {list.data.publications.map((pub) => {
                    const isPrivate = isPrivatePreviewUrl(pub.url);
                    const isPlaceholder = isPlaceholderPublishUrl(pub.url);
                    return (
                      <li
                        key={pub.id}
                        className={cn('border border-border bg-surface-1 p-3', shape.item)}
                      >
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-body font-medium text-foreground">{pub.title}</p>
                            {isPrivate && (
                              <span className="text-caption text-muted-foreground">
                                · {t('Private preview')}
                              </span>
                            )}
                          </div>
                          <p className="text-caption break-all text-muted-foreground select-text">
                            {isPlaceholder
                              ? t('Preview link unavailable. Refresh to fetch the updated link.')
                              : pub.url}
                          </p>
                          <p className="text-caption text-muted-foreground">
                            {pub.fileCount.toLocaleString()} {t('files')} ·{' '}
                            {publishBytes(pub.storageBytes)} ·{' '}
                            {new Date(pub.updatedAt).toLocaleString()}
                          </p>
                          <p className="text-caption break-all text-muted-foreground">
                            {pub.boundRoot ?? t('No local folder')}
                          </p>
                        </div>

                        {confirming === pub.activeReleaseId ? (
                          <div className="mt-3 flex flex-col gap-2 border-t border-border pt-2">
                            <p className="text-caption text-muted-foreground">
                              {t(
                                isPrivate
                                  ? 'The private preview will be removed. Local files stay untouched.'
                                  : 'Unpublishing immediately disables the public link. Your local project files remain untouched.',
                              )}
                            </p>
                            <div className="flex gap-2">
                              <Button
                                size="compact"
                                variant="secondary"
                                disabled={busy}
                                onClick={() => setConfirming(null)}
                              >
                                {t('Cancel')}
                              </Button>
                              <Button
                                size="compact"
                                disabled={busy}
                                onClick={() => void handleUnpublish(pub)}
                              >
                                {t('Unpublish')}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="mt-3 flex flex-wrap gap-2">
                            {!isPrivate && !isPlaceholder && (
                              <Button
                                leadingIcon={copiedId === pub.id ? Check : Copy}
                                size="compact"
                                variant="secondary"
                                onClick={() => void handleCopy(pub)}
                              >
                                {t(copiedId === pub.id ? 'Copied' : 'Copy link')}
                              </Button>
                            )}
                            {!isPlaceholder && (
                              <Button
                                leadingIcon={ExternalLink}
                                size="compact"
                                variant="secondary"
                                onClick={() => onOpenExternal(pub.url)}
                              >
                                {t('Open in browser')}
                              </Button>
                            )}
                            <Button
                              leadingIcon={Trash2}
                              size="compact"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => setConfirming(pub.activeReleaseId)}
                            >
                              {t('Unpublish')}
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
