/** Explicit publication and connection review with quota projections and recovery intent. */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { SharePort } from '@/features/settings/application/share-ports';
import type {
  SyncAction,
  SyncPreview,
  SyncPublishedProject,
} from '@/features/settings/application/sync-ports';

import { SettingsGroup, SettingsList, SettingsRow } from './rows';
import { ShareExposureReview } from './share-exposure-review';
import { syncText as t } from './sync-copy';
import { quotaDimensions, quotaOverage, syncBytes, SyncUsageProjection } from './sync-usage';

export function publishedProjectDetail(project: SyncPublishedProject) {
  return [
    project.fileCount === undefined
      ? t('File count unknown')
      : `${project.fileCount.toLocaleString()} ${t('files')}`,
    project.storageBytes === undefined ? t('Storage unknown') : syncBytes(project.storageBytes),
    project.createdAt ? new Date(project.createdAt).toLocaleString() : t('Creation time unknown'),
  ].join(' · ');
}

export function SyncPublishReview({
  root,
  preview,
  busy,
  initialProject,
  connectOnly: requestedConnectOnly,
  sharePort,
  accountGeneration,
  onSubmit,
  onCancel,
  onManage,
  onUpgrade,
}: {
  root: string;
  preview: SyncPreview;
  busy: boolean;
  initialProject?: string | undefined;
  connectOnly?: boolean | undefined;
  sharePort?: SharePort | undefined;
  accountGeneration?: string | null | undefined;
  onSubmit(action: SyncAction): void;
  onCancel(): void;
  onManage(): void;
  onUpgrade(): void;
}) {
  const retrieve = preview.usage.access === 'retrieve';
  const connectOnly = retrieve || requestedConnectOnly;
  const pending = preview.pendingPublication;
  const [project, setProject] = useState(initialProject ?? pending?.project ?? '');
  const [name, setName] = useState(pending?.name ?? root.split(/[\\/]/).at(-1) ?? 'Project');
  const [newDecision, setNewDecision] = useState(false);
  const retry = Boolean(
    pending?.canRetry && !project && pending.name === name.trim() && !pending.project,
  );
  const changedIntent = Boolean(pending && !retry && project !== pending.project);
  const newPublish = !project;
  const projection = preview.projectedUsage;
  const exceeded = preview.exceeded ?? (projection ? quotaOverage(projection) : []);
  const spareSlot =
    preview.usage.projectLimit !== undefined &&
    preview.usage.projectCount < preview.usage.projectLimit;
  const blocked =
    newPublish &&
    exceeded.length > 0 &&
    (!retry || (spareSlot && exceeded.some((dimension) => dimension !== 'projects')));
  const chosen = preview.projects.find((row) => row.id === project);
  const connectUnavailable = Boolean(
    project && (!chosen || (chosen.boundRoot && chosen.boundRoot !== root)),
  );
  const mustSelect = connectOnly;
  const controls = (
    verify: (confirm: (sharingFingerprint?: string) => void) => void,
    checking: boolean,
  ) => (
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" disabled={busy} onClick={onCancel}>
        {t('Cancel')}
      </Button>
      <Button
        disabled={
          busy ||
          checking ||
          blocked ||
          connectUnavailable ||
          (mustSelect && !project) ||
          (newPublish && !name.trim()) ||
          (changedIntent && !newDecision)
        }
        onClick={() =>
          verify((sharingFingerprint) =>
            onSubmit({
              action: 'enable',
              previewId: preview.previewId,
              selection: project ? { project } : { name: name.trim() },
              ...(sharingFingerprint === undefined ? {} : { sharingFingerprint }),
              ...(changedIntent && newDecision ? { discardPending: true } : {}),
            }),
          )
        }
      >
        {t(
          retrieve
            ? 'Retrieve files'
            : connectOnly
              ? 'Connect'
              : retry
                ? 'Retry setup'
                : newPublish
                  ? 'Enable Sync'
                  : 'Connect',
        )}
      </Button>
    </div>
  );
  return (
    <SettingsGroup
      title={t(newPublish && !connectOnly ? 'Review and enable Sync' : 'Review connection')}
    >
      <SettingsList>
        <SettingsRow
          title={preview.account}
          detail={<span className="break-all select-text">{root}</span>}
        >
          <p className="text-caption">
            {t('Eligible files')} · {preview.count.toLocaleString()} · {syncBytes(preview.bytes)}
          </p>
          <p className="mt-1 text-caption text-muted-foreground">
            {t(
              'AGENTS.md and CLAUDE.md are included. Hidden paths, credentials, build folders, nested projects, links, placeholders and files over 50 MB are excluded or skipped. The service can read synced files.',
            )}
          </p>
          <p className="mt-1 text-caption text-muted-foreground">
            {t(
              project || retrieve
                ? 'The existing project may already be shared with readers.'
                : 'New cloud projects start private.',
            )}
          </p>
          <details className="mt-1 text-caption text-muted-foreground">
            <summary className="cursor-pointer">
              {preview.skippedCount.toLocaleString()} {t('skipped or excluded entries')}
            </summary>
            <ul className="max-h-40 overflow-auto">
              {preview.skips.map((row) => (
                <li key={row.path} className="break-all">
                  {row.path} · {t(row.reason)}
                </li>
              ))}
            </ul>
          </details>
        </SettingsRow>
        {pending && (
          <SettingsRow
            title={t('Previous setup needs review')}
            detail={`${pending.name} · ${new Date(pending.createdAt).toLocaleString()}`}
          >
            <p className="text-caption text-muted-foreground">
              {t(
                pending.project
                  ? 'A cloud project was identified. Connect to that exact project.'
                  : pending.canRetry
                    ? 'Retry the same reviewed cloud setup to recover its result.'
                    : 'The previous result could not be verified. Inspect synced projects before choosing a new action.',
              )}
            </p>
            {pending.project && (
              <p className="text-caption break-all select-text">{pending.project}</p>
            )}
            <Button className="mt-2" variant="secondary" disabled={busy} onClick={onManage}>
              {t('Manage synced projects')}
            </Button>
            {changedIntent && (
              <label className="mt-2 flex items-start gap-2 text-caption">
                <input
                  type="checkbox"
                  checked={newDecision}
                  onChange={(event) => setNewDecision(event.target.checked)}
                />
                {t(
                  'I reviewed the account projects and am choosing a new cloud project or connection.',
                )}
              </label>
            )}
          </SettingsRow>
        )}
        <SettingsRow title={t('Cloud project')}>
          <select
            aria-label={t('Cloud project')}
            className="w-full border border-border bg-background p-2 text-body"
            value={project}
            onChange={(event) => {
              setProject(event.target.value);
              setNewDecision(false);
            }}
          >
            <option value="" disabled={mustSelect}>
              {t(connectOnly ? 'Select a cloud project' : 'Create a new cloud project')}
            </option>
            {preview.projects.map((row) => (
              <option
                key={row.id}
                value={row.id}
                disabled={Boolean(row.boundRoot && row.boundRoot !== root)}
              >
                {row.name} · {publishedProjectDetail(row)}
                {row.boundRoot && row.boundRoot !== root ? ` · ${t('Connected')}` : ''} · {row.id}
              </option>
            ))}
          </select>
          {chosen && (
            <p className="mt-2 text-caption break-all text-muted-foreground select-text">
              {chosen.id}
            </p>
          )}
          {newPublish && !connectOnly && (
            <label className="mt-2 flex items-center gap-2 text-caption">
              {t('Project name')}
              <input
                aria-label={t('Project name')}
                className="min-w-0 flex-1 border border-border bg-background p-2 text-body"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setNewDecision(false);
                }}
              />
            </label>
          )}
        </SettingsRow>
        {!retrieve && (
          <SettingsRow
            title={t(newPublish && !connectOnly ? 'After enabling Sync' : 'After connecting')}
            detail={
              !newPublish || connectOnly
                ? t(
                    'An existing project uses no additional project slot. Net file and storage changes will be checked during synchronization.',
                  )
                : undefined
            }
          >
            <SyncUsageProjection
              current={preview.usage}
              projected={
                newPublish && !connectOnly ? projection : preview.connectProjectedUsage?.[project]
              }
            />
          </SettingsRow>
        )}
        {blocked && !connectOnly && (
          <SettingsRow title={t('Plan limit reached')} detail={quotaDimensions(exceeded)}>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button variant="secondary" onClick={onManage}>
                {t('Manage synced projects')}
              </Button>
              <Button variant="secondary" onClick={onUpgrade}>
                {t('Upgrade')}
              </Button>
            </div>
          </SettingsRow>
        )}
        <SettingsRow
          title={t(retrieve ? 'Download only' : 'Two-way changes')}
          detail={t(
            retrieve
              ? 'Cloud files download to this folder. Local edits stay here. To upload after access returns, disconnect and review a new connection.'
              : 'Changes on your phone will update files in this folder. Local changes will also update synced files.',
          )}
        >
          {!retrieve && sharePort && typeof accountGeneration === 'string' && project ? (
            <ShareExposureReview
              key={project}
              port={sharePort}
              target={{ accountGeneration, project }}
              description={t(
                'Eligible local changes may become visible to anyone with the link when this device syncs.',
              )}
              busy={busy}
              candidates={preview.shareCandidates}
              candidateCoverageUnknown={!preview.shareCandidates}
            >
              {(verify, checking) => controls(verify, checking)}
            </ShareExposureReview>
          ) : (
            controls((confirm) => confirm(), false)
          )}
        </SettingsRow>
      </SettingsList>
    </SettingsGroup>
  );
}
