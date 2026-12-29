/** Existing Resume and bulk transfer commands, reviewed against current sharing exposure. */
import { Button } from '@/components/ui/button';
import type { SharePort, ShareTarget } from '@/features/settings/application/share-ports';
import type { SyncStatusView } from '@/features/settings/application/sync-ports';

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
  candidates,
  busy,
  detail,
  cancel,
  confirm,
}: {
  action: 'resume' | 'refresh';
  port: SharePort;
  target: ShareTarget;
  candidates?: { count: number; paths: string[] } | undefined;
  busy: boolean;
  detail?: string | undefined;
  cancel(): void;
  confirm(): void;
}) {
  return (
    <SettingsGroup title={t(action === 'resume' ? 'Resume on this device' : 'Review pending work')}>
      <SettingsList>
        <SettingsRow title={t('Pending local changes')} detail={detail}>
          <ShareExposureReview
            key={action}
            port={port}
            target={target}
            candidates={candidates}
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
                <Button disabled={checking || busy} onClick={() => verify(confirm)}>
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
