/** Existing Resume and bulk transfer commands, reviewed against current sharing exposure. */
import { useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import type { SharePort, ShareTarget } from '@/features/settings/application/share-ports';
import type { SyncSettingsPort, SyncStatusView } from '@/features/settings/application/sync-ports';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { ShareExposureReview } from './share-exposure-review';
import { syncText as t } from './sync-copy';

export function requiresReviewedTransfer(
  binding: SyncStatusView['binding'],
  action: 'resume' | 'refresh',
) {
  return (
    action === 'resume' ||
    binding?.status === 'offline' ||
    binding?.status === 'needs-attention' ||
    Boolean(binding?.shareCandidates?.count || binding?.pending)
  );
}

export function localShareWarning(binding: SyncStatusView['binding']) {
  if (!binding) return undefined;
  return [
    (binding.status === 'paused' ||
      binding.status === 'offline' ||
      binding.status === 'needs-attention') &&
      t('This device may have unsynced or conflicting changes.'),
    Boolean(binding.pending) &&
      (binding.pending ?? 0).toLocaleString() + ' ' + t('pending changes'),
    Boolean(binding.skips?.length) &&
      (binding.skips?.length ?? 0).toLocaleString() + ' ' + t('skipped or excluded entries'),
  ]
    .filter(Boolean)
    .join(' · ');
}

export function SyncBatchReview({
  action,
  port,
  target,
  api,
  busy,
  detail,
  cancel,
  confirm,
}: {
  action: 'resume' | 'refresh';
  port: SharePort;
  target: ShareTarget;
  api: SyncSettingsPort;
  busy: boolean;
  detail?: string | undefined;
  cancel(): void;
  confirm(reviewId: string, sharingFingerprint: string): void;
}) {
  const review = useQuery({
    queryKey: [
      'settings',
      'transfer-review',
      target.accountGeneration,
      target.project,
      target.root,
      target.scope,
      action,
    ],
    queryFn: ({ signal }) => {
      if (!api.transferReview || !target.root || !target.scope) throw new Error('scope-changed');
      return api.transferReview(target.root, target.scope, signal);
    },
    networkMode: 'always',
    gcTime: 0,
    staleTime: 0,
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  return (
    <SettingsGroup title={t(action === 'resume' ? 'Resume on this device' : 'Review pending work')}>
      <SettingsList>
        <SettingsRow title={t('Pending local changes')} detail={detail}>
          {review.isFetching && <p role="status">{t('Checking local sharing scope…')}</p>}
          {Boolean(review.data?.skippedCount) && (
            <p className="text-caption text-muted-foreground">
              {review.data?.skippedCount.toLocaleString()} {t('skipped or excluded entries')}
            </p>
          )}
          {review.isError && (
            <div>
              <p role="alert">
                {t('Unable to check local sharing scope. Retry before continuing.')}
              </p>
              <Button disabled={busy} variant="secondary" onClick={() => void review.refetch()}>
                {t('Retry')}
              </Button>
            </div>
          )}
          <ShareExposureReview
            key={action}
            port={port}
            target={target}
            candidates={review.data?.candidates}
            candidateCoverageUnknown={review.data?.complete === false}
            description={t(
              'Eligible local changes may become visible to anyone with the link when this device syncs.',
            )}
            busy={busy}
          >
            {(verify, checking) => (
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy} variant="secondary" onClick={cancel}>
                  {t('Cancel')}
                </Button>
                <Button
                  disabled={checking || busy || review.isFetching || review.isError || !review.data}
                  onClick={() => {
                    const reviewed = review.data;
                    if (reviewed)
                      verify((sharingFingerprint) =>
                        confirm(reviewed.reviewId, sharingFingerprint),
                      );
                  }}
                >
                  {t(action === 'resume' ? 'Resume' : 'Update now')}
                </Button>
              </div>
            )}
          </ShareExposureReview>
        </SettingsRow>
      </SettingsList>
    </SettingsGroup>
  );
}

type DeleteReview = NonNullable<NonNullable<SyncStatusView['binding']>['deletes']>;

export function SyncPendingDetails({
  skips,
  review,
  busy,
  confirm,
}: {
  skips: NonNullable<SyncStatusView['binding']>['skips'];
  review: DeleteReview | undefined;
  busy: boolean;
  confirm(review: DeleteReview): void;
}) {
  return (
    <>
      {Boolean(skips?.length) && (
        <SettingsGroup title={t('Skipped and excluded files')}>
          <SettingsList>
            {skips?.map((row) => (
              <SettingsRow key={row.nativePath} title={row.nativePath} detail={t(row.reason)} />
            ))}
          </SettingsList>
        </SettingsGroup>
      )}
      {review && (
        <SettingsGroup title={t('Review deletions')}>
          <SettingsList>
            <SettingsRow
              title={review.paths.length + ' ' + t('files will be removed from other devices')}
              detail={t('Review the complete set before confirming.')}
            >
              <ul className="max-h-56 overflow-auto text-caption">
                {review.paths.map((row) => (
                  <li key={row.path}>{row.path}</li>
                ))}
              </ul>
              <Button disabled={busy} onClick={() => confirm(review)}>
                {t('Confirm these deletions')}
              </Button>
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
    </>
  );
}
