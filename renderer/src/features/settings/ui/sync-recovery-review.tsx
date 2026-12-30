/** Reviewed recovery upload integrates the current owner grant into the same local decision. */
import { Button } from '@/components/ui/button';
import type { SharePort, ShareTarget } from '@/features/settings/application/share-ports';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { ShareExposureReview } from './share-exposure-review';
import { syncText as t } from './sync-copy';

export function SyncRecoveryReview({
  recovery,
  sharePort,
  shareTarget,
  busy,
  confirm,
}: {
  recovery: { path: string; digest: string }[];
  sharePort?: SharePort | undefined;
  shareTarget?: ShareTarget | undefined;
  busy: boolean;
  confirm(sharingFingerprint?: string): void;
}) {
  return (
    <SettingsGroup title={t('Review local-only files')}>
      <SettingsList>
        <SettingsRow
          title={t('Recovery upload')}
          detail={t('These files do not have a cloud baseline.')}
        >
          <ul className="max-h-56 overflow-auto text-caption">
            {recovery.map((row) => (
              <li key={row.path} className="wrap-anywhere">
                {row.path}
              </li>
            ))}
          </ul>
          {sharePort && shareTarget ? (
            <ShareExposureReview
              port={sharePort}
              target={shareTarget}
              description={t(
                'Eligible reviewed files may become visible to anyone with the link when uploaded.',
              )}
              busy={busy}
            >
              {(verify, checking) => (
                <Button disabled={busy || checking} onClick={() => verify(confirm)}>
                  {t('Accept reviewed files')}
                </Button>
              )}
            </ShareExposureReview>
          ) : (
            <Button disabled={busy} onClick={() => confirm()}>
              {t('Accept reviewed files')}
            </Button>
          )}
        </SettingsRow>
      </SettingsList>
    </SettingsGroup>
  );
}
