/** Retained cloud versions and reviewed restore actions, scoped to the current binding. */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { SharePort, ShareTarget } from '@/features/settings/application/share-ports';
import type {
  SyncAction,
  SyncHistory,
  SyncSettingsPort,
} from '@/features/settings/application/sync-ports';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import type { CloudSyncActionInput } from './settings-types';
import { ShareExposureReview } from './share-exposure-review';
import { syncText as t } from './sync-copy';
import { RestoreConfirmation } from './sync-restore-confirmation';
import { syncBytes as bytes } from './sync-usage';

type Restore = { path: string; versionId: string; expectedVersion: string; createdAt: string };
export function SyncHistoryPanel({
  api,
  root,
  scope,
  busy,
  paused,
  perform,
  mutate,
  sharePort,
  shareTarget,
  onRecordAction,
}: {
  api: SyncSettingsPort;
  root: string;
  scope: string;
  busy: boolean;
  paused: boolean;
  perform: (work: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  mutate: (action: SyncAction, signal: AbortSignal) => Promise<void>;
  sharePort?: SharePort | undefined;
  shareTarget?: ShareTarget | undefined;
  onRecordAction?: ((input: CloudSyncActionInput) => void) | undefined;
}) {
  const [history, setHistory] = useState<SyncHistory | null>(null);
  const [historyPath, setHistoryPath] = useState('');
  const [selectedHistory, setSelectedHistory] = useState<{
    path: string | null;
    expectedVersion?: string;
  } | null>(null);
  const [restore, setRestore] = useState<Restore | null>(null);
  const [reviewRestore, setReviewRestore] = useState<Restore | null>(null);
  const loadHistory = (
    relative: string | null,
    cursor: string | null = null,
    expectedVersion?: string,
  ) => {
    if (cursor === null && !history) onRecordAction?.({ action: 'history_opened' });
    void perform(async (signal) => {
      const page = await api.history(
        root,
        scope,
        relative,
        cursor,
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      if (signal.aborted) return;
      setHistory(page);
      setSelectedHistory({
        path: relative,
        ...('versions' in page ? { expectedVersion: expectedVersion ?? page.currentVersion } : {}),
      });
      setRestore(null);
      setReviewRestore(null);
    });
  };
  const restoreVersion = (selection: Restore, copy: boolean, sharingFingerprint?: string) =>
    void perform(async (signal) => {
      try {
        await mutate(
          {
            action: 'restore',
            relative: selection.path,
            versionId: selection.versionId,
            expectedVersion: selection.expectedVersion,
            copy,
            ...(sharingFingerprint === undefined ? {} : { sharingFingerprint }),
          },
          signal,
        );
        if (signal.aborted) return;
        setRestore(null);
        setReviewRestore(null);
        setHistory(null);
      } catch (cause) {
        if (cause instanceof Error && cause.message === 'sync_conflict') {
          setReviewRestore(null);
          setRestore(selection);
        }
        throw cause;
      }
    });
  return (
    <SettingsGroup title={t('30-day history')}>
      <SettingsList>
        <SettingsRow
          title={t('Deleted files')}
          detail={t('Browse retained deleted files even on a newly linked device.')}
          trail={
            <Button disabled={busy} variant="secondary" onClick={() => loadHistory(null)}>
              {t('Browse')}
            </Button>
          }
        />
        <SettingsRow title={t('File versions')}>
          <div className="flex gap-2">
            <input
              aria-label={t('Project-relative file path')}
              placeholder="notes/draft.md"
              className="min-w-0 flex-1 border border-border bg-background p-2 text-body"
              value={historyPath}
              onChange={(event) => setHistoryPath(event.target.value)}
            />
            <Button
              disabled={busy || !historyPath.trim()}
              variant="secondary"
              onClick={() => loadHistory(historyPath.trim())}
            >
              {t('Browse')}
            </Button>
          </div>
        </SettingsRow>
        {history &&
          'deletedPaths' in history &&
          history.deletedPaths.map((row) => (
            <SettingsRow
              key={row.path}
              title={row.path}
              detail={t('Deleted') + ' ' + new Date(row.deletedAt).toLocaleString()}
              trail={
                <Button
                  disabled={busy}
                  variant="secondary"
                  onClick={() => loadHistory(row.path, null, row.tombstoneVersion)}
                >
                  {t('Versions')}
                </Button>
              }
            />
          ))}
        {history &&
          'versions' in history &&
          history.versions.map((row) => (
            <SettingsRow
              key={row.versionId}
              title={row.path}
              detail={new Date(row.createdAt).toLocaleString() + ' · ' + bytes(row.size)}
              trail={
                <Button
                  disabled={busy || paused}
                  variant="secondary"
                  onClick={() =>
                    setReviewRestore({
                      path: row.path,
                      versionId: row.versionId,
                      createdAt: row.createdAt,
                      expectedVersion: selectedHistory?.expectedVersion ?? history.currentVersion,
                    })
                  }
                >
                  {t('Restore')}
                </Button>
              }
            />
          ))}
        {history?.nextCursor && selectedHistory && (
          <SettingsRow
            title={t('More history')}
            trail={
              <Button
                disabled={busy}
                variant="secondary"
                onClick={() =>
                  loadHistory(
                    selectedHistory.path,
                    history.nextCursor,
                    selectedHistory.expectedVersion,
                  )
                }
              >
                {t('Next page')}
              </Button>
            }
          />
        )}
        {reviewRestore &&
          (sharePort && shareTarget ? (
            <SettingsRow title={t('Review sharing exposure')}>
              <ShareExposureReview
                key={reviewRestore.versionId}
                port={sharePort}
                target={shareTarget}
                description={t(
                  'Restoring an eligible original may make that version visible to anyone with the link. Generated recovery copies are excluded.',
                )}
                busy={busy}
              >
                {(verify, checking) => (
                  <RestoreConfirmation
                    selection={reviewRestore}
                    busy={busy || checking}
                    onCancel={() => {
                      onRecordAction?.({ action: 'restore_cancelled' });
                      setReviewRestore(null);
                    }}
                    onRestore={(copy) =>
                      verify((sharingFingerprint) =>
                        restoreVersion(reviewRestore, copy, sharingFingerprint),
                      )
                    }
                  />
                )}
              </ShareExposureReview>
            </SettingsRow>
          ) : (
            <RestoreConfirmation
              selection={reviewRestore}
              busy={busy}
              onCancel={() => {
                onRecordAction?.({ action: 'restore_cancelled' });
                setReviewRestore(null);
              }}
              onRestore={(copy) => restoreVersion(reviewRestore, copy)}
            />
          ))}
        {restore && (
          <SettingsRow
            title={t('A newer version exists')}
            detail={t('Restore the selected version as a separate copy.')}
            trail={
              <Button disabled={busy} onClick={() => restoreVersion(restore, true)}>
                {t('Restore copy')}
              </Button>
            }
          />
        )}
      </SettingsList>
    </SettingsGroup>
  );
}
