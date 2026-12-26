/** Project-scoped Sync preview, recovery, history and device controls. */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type {
  SyncAction,
  SyncHistory,
  SyncPreview,
  SyncStatusView,
  SyncUsage,
  SyncSettingsPort,
} from '@/features/settings/application/sync-ports';

import { SettingsGroup, SettingsList, SettingsPane, SettingsRow } from './rows';
import { SyncAgentPanel } from './sync-agent-panel';
import { syncText as t, syncReason, syncStatusLabel } from './sync-copy';
import { RestoreConfirmation } from './sync-restore-confirmation';

const bytes = (value: string | number) =>
  new Intl.NumberFormat(undefined, {
    style: 'unit',
    unit: 'megabyte',
    maximumFractionDigits: 2,
  }).format(Number(value) / 1_000_000);
type Restore = { path: string; versionId: string; expectedVersion: string; createdAt: string };
export function SyncPanel({
  root,
  api,
  status,
  refresh,
  onAgentReference,
}: {
  root: string;
  api: SyncSettingsPort;
  status: SyncStatusView;
  refresh: () => void;
  onAgentReference?: ((root: string, reference: string, path: string) => boolean) | undefined;
}) {
  const [preview, setPreview] = useState<SyncPreview | null>(null);
  const [project, setProject] = useState('');
  const [name, setName] = useState(root.split(/[\\/]/).at(-1) ?? 'Project');
  const [usage, setUsage] = useState<SyncUsage | null>(null);
  const [history, setHistory] = useState<SyncHistory | null>(null);
  const [historyPath, setHistoryPath] = useState('');
  const [selectedHistory, setSelectedHistory] = useState<{
    path: string | null;
    expectedVersion?: string;
  } | null>(null);
  const [restore, setRestore] = useState<Restore | null>(null);
  const [reviewRestore, setReviewRestore] = useState<Restore | null>(null);
  const [deleteCloud, setDeleteCloud] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const binding = status.binding;
  const perform = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      refresh();
    } catch (cause) {
      setError(
        syncReason(cause instanceof Error ? cause.message : 'local-error', true) ??
          t('Sync failed.'),
      );
    } finally {
      setBusy(false);
    }
  };
  const mutate = (action: SyncAction) =>
    api.mutate(root, status.scope ?? '', action, AbortSignal.timeout(120_000));
  const command = (action: SyncAction) =>
    void perform(async () => {
      await mutate(action);
    });
  const loadHistory = (
    relative: string | null,
    cursor: string | null = null,
    expectedVersion?: string,
  ) =>
    void perform(async () => {
      const page = await api.history(
        root,
        status.scope ?? '',
        relative,
        cursor,
        AbortSignal.timeout(30_000),
      );
      setHistory(page);
      setSelectedHistory({
        path: relative,
        ...('versions' in page ? { expectedVersion: expectedVersion ?? page.currentVersion } : {}),
      });
      setRestore(null);
      setReviewRestore(null);
    });
  const restoreVersion = (selection: Restore, copy: boolean) =>
    void perform(async () => {
      try {
        await mutate({
          action: 'restore',
          relative: selection.path,
          versionId: selection.versionId,
          expectedVersion: selection.expectedVersion,
          copy,
        });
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
    <SettingsPane
      title={t('Project Sync') + ' · ' + (root.split(/[\\/]/).at(-1) ?? root)}
      lede={t(
        'Keep ordinary files on this device and optionally synchronize them with your StashBase account.',
      )}
    >
      <p className="text-caption break-all text-muted-foreground select-text" title={root}>
        {root}
      </p>
      {error && (
        <p role="alert" className="text-caption text-muted-foreground">
          {error}
        </p>
      )}
      <SettingsGroup>
        <SettingsList>
          <SettingsRow
            title={status.account ?? t('Signed out')}
            detail={t('Sync is enabled separately for each project.')}
          />
          {!binding ? (
            <SettingsRow
              title={t('Cloud Sync')}
              detail={t('Files remain available offline. The service can read synced files.')}
              trail={
                <Button
                  disabled={busy || !status.account || Boolean(status.detached)}
                  onClick={() =>
                    void perform(async () => {
                      setPreview(
                        await api.preview(root, status.scope ?? '', AbortSignal.timeout(120_000)),
                      );
                    })
                  }
                  variant="secondary"
                >
                  {t('Preview')}
                </Button>
              }
            />
          ) : (
            <>
              <SettingsRow
                title={syncStatusLabel(binding.status)}
                detail={
                  syncReason(binding.reason, true) ??
                  (binding.checkedAt
                    ? t('Last checked') + ' ' + new Date(binding.checkedAt).toLocaleString()
                    : undefined)
                }
                trail={
                  <Button
                    disabled={busy || binding.foreign}
                    variant="secondary"
                    onClick={() => command({ action: 'refresh' })}
                  >
                    {t('Refresh')}
                  </Button>
                }
              />
              <SettingsRow
                title={binding.status === 'paused' ? t('Resume Sync') : t('Pause Sync')}
                detail={t('Local changes remain editable.')}
                trail={
                  <Button
                    disabled={busy || binding.foreign}
                    onClick={() =>
                      command({ action: binding.status === 'paused' ? 'resume' : 'pause' })
                    }
                    variant="secondary"
                  >
                    {binding.status === 'paused' ? t('Resume') : t('Pause')}
                  </Button>
                }
              />
              <SettingsRow
                title={t('Disconnect this device')}
                detail={t(
                  'Keep local files. Pending snapshots remain available for local recovery.',
                )}
                trail={
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={() => command({ action: 'disconnect' })}
                  >
                    {t('Disconnect')}
                  </Button>
                }
              />
            </>
          )}
        </SettingsList>
      </SettingsGroup>
      {!binding && Boolean(status.detached) && (
        <SettingsGroup title={t('Saved recovery files')}>
          <SettingsList>
            <SettingsRow
              title={status.detached + ' ' + t('pending snapshots retained')}
              detail={t('Recover copies into this local project before connecting again.')}
              trail={
                <Button disabled={busy} onClick={() => command({ action: 'recover-detached' })}>
                  {t('Recover local copies')}
                </Button>
              }
            />
          </SettingsList>
        </SettingsGroup>
      )}
      {!binding && preview && (
        <SettingsGroup title={t('Review before enabling')}>
          <SettingsList>
            <SettingsRow title={t('Project path')} detail={root} />
            <SettingsRow
              title={preview.account}
              detail={preview.count + ' ' + t('eligible files') + ' · ' + bytes(preview.bytes)}
            />
            <SettingsRow
              title={t('Cloud storage')}
              detail={
                bytes(preview.usage.usedBytes) +
                ' ' +
                t('of') +
                ' ' +
                bytes(preview.usage.limitBytes) +
                ' ' +
                t('used')
              }
            />
            <SettingsRow
              title={t('File policy')}
              detail={t(
                'AGENTS.md and CLAUDE.md are included. Hidden files, credentials, build folders, placeholders and files over 50 MB are excluded or skipped. The service can read synced files.',
              )}
            />
            <SettingsRow title={preview.skippedCount + ' ' + t('skipped or excluded entries')}>
              <ul className="max-h-40 overflow-auto text-caption text-muted-foreground">
                {preview.skips.map((row) => (
                  <li key={row.path}>
                    {row.path} · {t(row.reason)}
                  </li>
                ))}
              </ul>
            </SettingsRow>
            <SettingsRow title={t('Choose cloud project')}>
              <select
                aria-label={t('Cloud project')}
                className="w-full border border-border bg-background p-2 text-body"
                value={project}
                onChange={(event) => setProject(event.target.value)}
              >
                <option value="">{t('Create a new cloud project')}</option>
                {preview.projects.map((row) => (
                  <option key={row.id} value={row.id}>
                    {row.name}
                  </option>
                ))}
              </select>
              {!project && (
                <input
                  aria-label={t('Project name')}
                  className="mt-2 w-full border border-border bg-background p-2 text-body"
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              )}
              <Button
                disabled={busy || (!project && !name.trim())}
                onClick={() =>
                  void perform(async () => {
                    await mutate({
                      action: 'enable',
                      previewId: preview.previewId,
                      selection: project ? { project } : { name: name.trim() },
                    });
                    setPreview(null);
                  })
                }
              >
                {t('Enable Sync')}
              </Button>
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
      {binding && !binding.foreign && (
        <>
          <SettingsGroup title={t('Cloud storage')}>
            <SettingsList>
              <SettingsRow
                title={
                  usage
                    ? bytes(usage.usedBytes) +
                      ' ' +
                      t('of') +
                      ' ' +
                      bytes(usage.limitBytes) +
                      ' ' +
                      t('used')
                    : t('Usage')
                }
                trail={
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={() =>
                      void perform(async () =>
                        setUsage(
                          await api.usage(root, status.scope ?? '', AbortSignal.timeout(30_000)),
                        ),
                      )
                    }
                  >
                    {t('Check usage')}
                  </Button>
                }
              />
              <SettingsRow
                title={t('Delete cloud project')}
                detail={t(
                  'Pause this device first. Cloud deletion retires the shared project and its history. Local files stay on each device.',
                )}
                trail={
                  <Button
                    disabled={busy || binding.status !== 'paused' || !binding.project}
                    variant="secondary"
                    onClick={() => setDeleteCloud(true)}
                  >
                    {t('Delete cloud project')}
                  </Button>
                }
              />
              {deleteCloud && binding.project && (
                <SettingsRow
                  title={t('Delete this shared cloud project?')}
                  detail={t('This affects every linked device.')}
                  trail={
                    <>
                      <Button
                        disabled={busy}
                        onClick={() => setDeleteCloud(false)}
                        variant="secondary"
                      >
                        {t('Cancel')}
                      </Button>
                      <Button
                        disabled={busy || binding.status !== 'paused'}
                        onClick={() =>
                          void perform(async () => {
                            if (binding.project)
                              await mutate({ action: 'delete-cloud', project: binding.project });
                            setDeleteCloud(false);
                          })
                        }
                      >
                        {t('Confirm deletion')}
                      </Button>
                    </>
                  }
                />
              )}
            </SettingsList>
          </SettingsGroup>
          {Boolean(binding.skips?.length) && (
            <SettingsGroup title={t('Skipped and excluded files')}>
              <SettingsList>
                {binding.skips?.map((row) => (
                  <SettingsRow key={row.nativePath} title={row.nativePath} detail={t(row.reason)} />
                ))}
              </SettingsList>
            </SettingsGroup>
          )}
          {binding.deletes && (
            <SettingsGroup title={t('Review deletions')}>
              <SettingsList>
                <SettingsRow
                  title={
                    binding.deletes.paths.length +
                    ' ' +
                    t('files will be removed from other devices')
                  }
                  detail={t('Review the complete set before confirming.')}
                >
                  <ul className="max-h-56 overflow-auto text-caption">
                    {binding.deletes.paths.map((row) => (
                      <li key={row.path}>{row.path}</li>
                    ))}
                  </ul>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      if (binding.deletes) command({ action: 'approve', review: binding.deletes });
                    }}
                  >
                    {t('Confirm these deletions')}
                  </Button>
                </SettingsRow>
              </SettingsList>
            </SettingsGroup>
          )}
          {binding.recovery && (
            <SettingsGroup title={t('Review local-only files')}>
              <SettingsList>
                <SettingsRow
                  title={t('Recovery upload')}
                  detail={t('These files do not have a cloud baseline.')}
                >
                  <ul className="max-h-56 overflow-auto text-caption">
                    {binding.recovery.map((row) => (
                      <li key={row.path}>{row.path}</li>
                    ))}
                  </ul>
                  <Button
                    disabled={busy}
                    onClick={() => {
                      if (binding.recovery)
                        command({ action: 'recover', reviewed: binding.recovery });
                    }}
                  >
                    {t('Accept reviewed files')}
                  </Button>
                </SettingsRow>
              </SettingsList>
            </SettingsGroup>
          )}
          {onAgentReference && (
            <SyncAgentPanel
              api={api}
              root={root}
              scope={status.scope ?? ''}
              busy={busy}
              paused={binding.status === 'paused'}
              perform={perform}
              onAgentReference={onAgentReference}
            />
          )}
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
                        disabled={busy || binding.status === 'paused'}
                        variant="secondary"
                        onClick={() =>
                          setReviewRestore({
                            path: row.path,
                            versionId: row.versionId,
                            createdAt: row.createdAt,
                            expectedVersion:
                              selectedHistory?.expectedVersion ?? history.currentVersion,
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
              {reviewRestore && (
                <RestoreConfirmation
                  selection={reviewRestore}
                  busy={busy}
                  onCancel={() => setReviewRestore(null)}
                  onRestore={(copy) => restoreVersion(reviewRestore, copy)}
                />
              )}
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
        </>
      )}
    </SettingsPane>
  );
}
