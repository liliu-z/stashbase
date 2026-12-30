/** Confirm the selected history entry against the cloud version reviewed. */
import { Button } from '@/components/ui/button';

import { SettingsRow } from './rows';
import { syncText as t } from './sync-copy';

export function RestoreConfirmation({
  selection,
  busy,
  onCancel,
  onRestore,
}: {
  selection: { path: string; expectedVersion: string; createdAt: string };
  busy: boolean;
  onCancel: () => void;
  onRestore: (copy: boolean) => void;
}) {
  return (
    <SettingsRow
      title={t('Confirm version restore')}
      detail={
        selection.path +
        ' · ' +
        new Date(selection.createdAt).toLocaleString() +
        ' · ' +
        t('Reviewed cloud version') +
        ' ' +
        selection.expectedVersion
      }
      trail={
        <>
          <Button disabled={busy} variant="secondary" onClick={onCancel}>
            {t('Cancel')}
          </Button>
          <Button disabled={busy} variant="secondary" onClick={() => onRestore(true)}>
            {t('Restore copy')}
          </Button>
          <Button disabled={busy} onClick={() => onRestore(false)}>
            {t('Confirm restore')}
          </Button>
        </>
      }
    />
  );
}
