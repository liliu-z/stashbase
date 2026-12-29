/** Account-scoped publication management and conditional, reviewed retirement. */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type {
  SyncPublishedProject,
  SyncSettingsPort,
  SyncUnpublishReview,
} from '@/features/settings/application/sync-ports';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import { SettingsGroup, SettingsList, SettingsPane, SettingsRow } from './rows';
import { ShareExposureReview, ShareUnpublishWarning } from './share-exposure-review';
import { ShareOwnerPanel } from './share-owner-panel';
import { syncReason, syncText as t } from './sync-copy';
import { publishedProjectDetail } from './sync-publish-review';
import { SyncUsageRows } from './sync-usage';

export function SyncPublishedPanel({
  api,
  generation,
  root,
  onBack,
  onOpenProject,
  onUpgrade,
  refresh,
}: {
  api: SyncSettingsPort;
  generation: string | null;
  root?: string | undefined;
  onBack?: (() => void) | undefined;
  onOpenProject?: ((root: string, project?: string) => void) | undefined;
  onUpgrade: () => void;
  refresh: () => void;
}) {
  const [shareProject, setShareProject] = useState<string>();
  const [resumeProject, setResumeProject] = useState<string>();
  const [resumeCandidates, setResumeCandidates] = useState<{ count: number; paths: string[] }>();
  const [unpublishCandidates, setUnpublishCandidates] = useState<{
    count: number;
    paths: string[];
  }>();
  const [review, setReview] = useState<SyncUnpublishReview | null>(null);
  const [acknowledge, setAcknowledge] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [connectRoot, setConnectRoot] = useState('');
  const [busy, setBusy] = useState(false);
  const [pausedForReview, setPausedForReview] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const request = useRequestSignals();
  const published = useQuery({
    queryKey: ['settings', 'published-projects', generation],
    queryFn: ({ signal }) => {
      if (!api.publishedProjects) throw new Error('local-error');
      return api.publishedProjects(generation, signal);
    },
    enabled: Boolean(api.publishedProjects),
    retry: false,
  });
  const summaries = useQuery({
    queryKey: ['file-sync', 'projects', generation],
    queryFn: ({ signal }) =>
      api.summaries?.(signal) ??
      Promise.resolve({ available: false, accountGeneration: null, projects: [] }),
    enabled: Boolean(api.summaries),
    retry: false,
  });
  const sharePort =
    published.data?.sharingAvailable && typeof generation === 'string' ? api.share : undefined;
  const selectedShare = published.data?.projects.find((project) => project.id === shareProject);
  const roots =
    summaries.data?.available && summaries.data.accountGeneration === generation
      ? summaries.data.projects.filter((project) => !project.binding)
      : [];
  const perform = async (work: (signal: AbortSignal) => Promise<void>) => {
    const signal = request('manage');
    setBusy(true);
    setError('');
    try {
      await work(signal);
    } catch (cause) {
      if (!signal.aborted)
        setError(
          syncReason(cause instanceof Error ? cause.message : 'local-error', true) ??
            t('Sync failed.'),
        );
    } finally {
      if (!signal.aborted) {
        setBusy(false);
        refresh();
      }
    }
  };
  const checkedBinding = async (project: SyncPublishedProject, signal: AbortSignal) => {
    if (!project.boundRoot) throw new Error('scope-changed');
    const status = await api.status(project.boundRoot, signal);
    signal.throwIfAborted();
    if (
      status.accountGeneration !== generation ||
      !status.scope ||
      status.binding?.foreign ||
      status.binding?.project !== project.id
    )
      throw new Error('scope-changed');
    return status;
  };
  const startReview = (project: SyncPublishedProject) =>
    void perform(async (signal) => {
      setReview(null);
      setConnecting(null);
      setResumeProject(undefined);
      setUnpublishCandidates(undefined);
      setAcknowledge(false);
      if (!api.unpublishReview) throw new Error('local-error');
      if (project.boundRoot) {
        const status = await checkedBinding(project, signal);
        setUnpublishCandidates(status.binding?.shareCandidates);
        if (status.binding?.status !== 'paused') {
          await api.mutate(project.boundRoot, status.scope ?? '', { action: 'pause' }, signal);
          signal.throwIfAborted();
          setPausedForReview((current) => new Set([...current, project.id]));
        }
        signal.throwIfAborted();
      }
      const next = await api.unpublishReview(generation, project.id, signal);
      signal.throwIfAborted();
      setReview(next);
      void published.refetch();
    });
  const openConnect = (project: SyncPublishedProject) => {
    setReview(null);
    setConnecting(project.id);
    setConnectRoot(roots.find((candidate) => candidate.root === root)?.root ?? '');
  };
  const resume = async (project: SyncPublishedProject, signal: AbortSignal) => {
    if (!project.boundRoot) throw new Error('scope-changed');
    const status = await checkedBinding(project, signal);
    if (status.binding?.status === 'paused')
      await api.mutate(project.boundRoot, status.scope ?? '', { action: 'resume' }, signal);
    signal.throwIfAborted();
    setPausedForReview((current) => {
      const next = new Set(current);
      next.delete(project.id);
      return next;
    });
    setReview(null);
    setAcknowledge(false);
  };
  const syncFirst = (project: SyncPublishedProject) =>
    void perform(async (signal) => {
      if (!project.boundRoot) {
        openConnect(project);
        return;
      }
      await resume(project, signal);
      signal.throwIfAborted();
      onOpenProject?.(project.boundRoot);
    });
  const confirm = (selection: SyncUnpublishReview) =>
    void perform(async (signal) => {
      if (!api.unpublish) throw new Error('local-error');
      setReview(null);
      setAcknowledge(false);
      try {
        await api.unpublish(
          generation,
          selection.project.id,
          selection.reviewId,
          acknowledge,
          signal,
        );
      } finally {
        if (!signal.aborted) void published.refetch();
      }
    });
  const lossPossible = review?.unverifiedCount !== 0;
  return (
    <SettingsPane
      title={t('Manage synced projects')}
      lede={t('Synced projects use account capacity even when paused or disconnected.')}
    >
      <div className="flex flex-wrap gap-2">
        {review || connecting || shareProject ? (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              setReview(null);
              setConnecting(null);
              setShareProject(undefined);
              setResumeProject(undefined);
              setAcknowledge(false);
            }}
          >
            {t('Back to synced projects')}
          </Button>
        ) : (
          onBack && (
            <Button variant="secondary" onClick={onBack}>
              {t('Back to project')}
            </Button>
          )
        )}
        <Button
          variant="secondary"
          disabled={busy || published.isFetching}
          onClick={() => void published.refetch()}
        >
          {t('Refresh')}
        </Button>
        <Button variant="secondary" onClick={onUpgrade}>
          {t('Upgrade')}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-caption text-muted-foreground">
          {error}
        </p>
      )}
      {published.isError && (
        <p role="alert" className="text-caption text-muted-foreground">
          {t('Unable to check synced projects. Try again online.')}
        </p>
      )}
      {!published.data && !published.isError && (
        <p role="status" className="text-caption text-muted-foreground">
          {t('Checking synced projects…')}
        </p>
      )}
      {shareProject && sharePort && selectedShare && !published.isError && (
        <ShareOwnerPanel
          key={generation + ':' + selectedShare.id}
          port={sharePort}
          target={{ accountGeneration: generation ?? '', project: selectedShare.id }}
          name={selectedShare.name}
          localWarning={
            selectedShare.boundRoot
              ? t('Check the connected folder for pending local edits.')
              : t('Other devices may have unsynced changes.')
          }
        />
      )}
      {shareProject && (!selectedShare || published.isError) && (
        <p role="status" className="text-caption">
          {t('Sharing status unknown')}
        </p>
      )}
      {published.data && !review && !shareProject && (
        <>
          {!connecting && (
            <SettingsGroup title={t('Account usage')}>
              <SettingsList>
                <SyncUsageRows
                  usage={published.data.usage}
                  checkedAt={new Date(published.dataUpdatedAt).toISOString()}
                />
              </SettingsList>
            </SettingsGroup>
          )}
          <SettingsGroup title={t(connecting ? 'Review connection' : 'Synced projects')}>
            <SettingsList>
              {!published.data.projects.some(
                (project) => !connecting || project.id === connecting,
              ) && (
                <SettingsRow
                  title={t(connecting ? 'Selected project unavailable' : 'No synced projects')}
                />
              )}
              {published.data.projects
                .filter((project) => !connecting || project.id === connecting)
                .map((project) => {
                  const paused = project.bindingPaused || pausedForReview.has(project.id);
                  return (
                    <SettingsRow
                      key={project.id}
                      title={project.name}
                      detail={publishedProjectDetail(project)}
                    >
                      <p className="text-caption break-all text-muted-foreground select-text">
                        {project.id}
                      </p>
                      <p className="text-caption break-all text-muted-foreground">
                        {project.boundRoot ?? t('No connected folder')}
                        {project.boundRoot && paused ? ` · ${t('Paused')}` : ''}
                      </p>
                      {connecting !== project.id && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {project.boundRoot && onOpenProject && (
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() => onOpenProject(project.boundRoot ?? '')}
                            >
                              {t('Manage')}
                            </Button>
                          )}
                          {!project.boundRoot && onOpenProject && (
                            <Button
                              variant="secondary"
                              disabled={busy || published.isError}
                              onClick={() => openConnect(project)}
                            >
                              {t('Connect folder')}
                            </Button>
                          )}
                          {sharePort && (
                            <Button
                              variant="secondary"
                              disabled={busy || published.isError}
                              onClick={() => setShareProject(project.id)}
                            >
                              {t('Manage link')}
                            </Button>
                          )}
                          {project.boundRoot && paused && (
                            <Button
                              variant="secondary"
                              disabled={busy}
                              onClick={() =>
                                sharePort
                                  ? void perform(async (signal) => {
                                      const status = await checkedBinding(project, signal);
                                      if (status.binding?.share?.available === false) {
                                        await resume(project, signal);
                                        return;
                                      }
                                      setResumeCandidates(status.binding?.shareCandidates);
                                      setResumeProject(project.id);
                                    })
                                  : void perform((signal) => resume(project, signal))
                              }
                            >
                              {t('Resume on this device')}
                            </Button>
                          )}
                          <Button
                            variant="secondary"
                            disabled={busy || published.isError || !api.unpublishReview}
                            onClick={() => startReview(project)}
                          >
                            {t(
                              project.boundRoot && !paused
                                ? 'Pause and review removal'
                                : 'Review cloud removal',
                            )}
                          </Button>
                        </div>
                      )}
                      {sharePort && resumeProject === project.id && (
                        <ShareExposureReview
                          key={project.id}
                          port={sharePort}
                          target={{ accountGeneration: generation ?? '', project: project.id }}
                          description={t(
                            'Eligible local changes may become visible to anyone with the link when this device syncs.',
                          )}
                          busy={busy}
                          candidates={resumeCandidates}
                        >
                          {(verify, checking) => (
                            <div className="flex flex-wrap gap-2">
                              <Button
                                variant="secondary"
                                disabled={busy}
                                onClick={() => setResumeProject(undefined)}
                              >
                                {t('Cancel')}
                              </Button>
                              <Button
                                disabled={busy || checking}
                                onClick={() =>
                                  verify(() => {
                                    setResumeProject(undefined);
                                    void perform((signal) => resume(project, signal));
                                  })
                                }
                              >
                                {t('Resume')}
                              </Button>
                            </div>
                          )}
                        </ShareExposureReview>
                      )}
                      {project.boundRoot && !paused && (
                        <p className="mt-1 text-caption text-muted-foreground">
                          {t(
                            'Review pauses this folder, and it stays paused if you cancel or the review fails. You can resume at any time.',
                          )}
                        </p>
                      )}
                      {connecting === project.id && (
                        <div className="mt-2">
                          <p className="text-caption text-muted-foreground">
                            {t('Choose a registered local project to review the connection.')}
                          </p>
                          <select
                            className="mt-2 w-full border border-border bg-background p-2 text-body"
                            aria-label={t('Project path')}
                            value={connectRoot}
                            onChange={(event) => setConnectRoot(event.target.value)}
                          >
                            <option value="">{t('Select a local project')}</option>
                            {roots.map((candidate) => (
                              <option key={candidate.root} value={candidate.root}>
                                {candidate.root}
                              </option>
                            ))}
                          </select>
                          {!roots.length && (
                            <p className="text-caption text-muted-foreground">
                              {t(
                                'Register a local project in Welcome first, then return to connect it.',
                              )}
                            </p>
                          )}
                          <Button
                            className="mt-2"
                            disabled={
                              busy ||
                              Boolean(project.boundRoot) ||
                              !roots.some((candidate) => candidate.root === connectRoot)
                            }
                            onClick={() => onOpenProject?.(connectRoot, project.id)}
                          >
                            {t('Review connection')}
                          </Button>
                        </div>
                      )}
                    </SettingsRow>
                  );
                })}
            </SettingsList>
          </SettingsGroup>
        </>
      )}
      {review && (
        <SettingsGroup title={t('Review cloud removal')}>
          <SettingsList>
            <SettingsRow title={review.project.name} detail={review.account}>
              <p className="text-caption break-all text-muted-foreground select-text">
                {review.project.id}
              </p>
              <p className="text-caption text-muted-foreground">
                {t(
                  'Removing from Cloud ends access on all devices and through linked Chat projects. Local files, pending edits and Chat history remain. Previously issued file links may last up to 15 minutes.',
                )}
              </p>
              {sharePort && (
                <ShareUnpublishWarning
                  port={sharePort}
                  target={{ accountGeneration: generation ?? '', project: review.project.id }}
                />
              )}
            </SettingsRow>
            <SettingsRow
              title={t('Local originals')}
              detail={
                review.unverifiedCount === null
                  ? t('Coverage is unknown. Some originals may only exist in the cloud.')
                  : review.unverifiedCount === 0
                    ? t('All current cloud originals were verified locally.')
                    : `${review.unverifiedCount.toLocaleString()} ${t('cloud files are missing or unverified locally.')}`
              }
            >
              {review.sampleUnverifiedPaths && (
                <ul className="max-h-32 overflow-auto text-caption text-muted-foreground">
                  {review.sampleUnverifiedPaths.map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
              )}
              {lossPossible && (
                <>
                  {sharePort && review.project.boundRoot ? (
                    <ShareExposureReview
                      port={sharePort}
                      target={{ accountGeneration: generation ?? '', project: review.project.id }}
                      description={t(
                        'Eligible local changes may become visible to anyone with the link when this device syncs.',
                      )}
                      busy={busy}
                      candidates={unpublishCandidates}
                    >
                      {(verify, checking) => (
                        <Button
                          variant="secondary"
                          disabled={busy || checking}
                          onClick={() => verify(() => syncFirst(review.project))}
                        >
                          {t('Sync first')}
                        </Button>
                      )}
                    </ShareExposureReview>
                  ) : (
                    <Button
                      className="mt-2"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => syncFirst(review.project)}
                    >
                      {t(review.project.boundRoot ? 'Sync first' : 'Connect folder')}
                    </Button>
                  )}
                  <label className="mt-2 flex items-start gap-2 text-caption">
                    <input
                      type="checkbox"
                      checked={acknowledge}
                      onChange={(event) => setAcknowledge(event.target.checked)}
                    />
                    {t(
                      'I understand I will lose cloud access to originals that may not be saved elsewhere.',
                    )}
                  </label>
                </>
              )}
            </SettingsRow>
            <SettingsRow
              title={t('Confirm removal')}
              detail={t(
                'The project must be reviewed again if local coverage or cloud contents change.',
              )}
            >
              <div className="mt-2 flex gap-2">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    setReview(null);
                    setAcknowledge(false);
                  }}
                >
                  {t('Cancel')}
                </Button>
                <Button
                  disabled={busy || (lossPossible && !acknowledge)}
                  onClick={() => confirm(review)}
                >
                  {t('Remove from Cloud')}
                </Button>
              </div>
            </SettingsRow>
          </SettingsList>
        </SettingsGroup>
      )}
    </SettingsPane>
  );
}
