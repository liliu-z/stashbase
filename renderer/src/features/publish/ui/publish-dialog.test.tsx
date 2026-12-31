import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import {
  PublishRequestError,
  type PublishPort,
  type PublishPreviewView,
  type PublishStatusView,
} from '@/features/publish/application/ports';
import { withQueryClient } from '@/test/query';

import { PublishDialog } from './publish-dialog';
import { PublishedSettingsPanel } from './published-settings-panel';

afterEach(cleanup);

function createPort(overrides: Partial<PublishPort> = {}): PublishPort {
  return {
    status: vi.fn(),
    preview: vi.fn(),
    publish: vi.fn(),
    cancel: vi.fn().mockResolvedValue(undefined),
    unpublishProject: vi.fn().mockResolvedValue(undefined),
    listPublications: vi.fn(),
    unpublishById: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

const PREVIEW: PublishPreviewView = {
  previewId: '11111111-1111-4111-8111-111111111111',
  account: 'writer@example.invalid',
  root: '/projects/report',
  defaultTitle: 'Q4 Report',
  fileCount: 3,
  totalBytes: 2048,
  uploadFileCount: 3,
  uploadBytes: 2048,
  skippedCount: 1,
  skips: [{ path: '.env', reason: 'excluded' }],
  diff: { added: 3, modified: 0, removed: 0, unchanged: 0 },
  usage: { usedBytes: '0', limitBytes: '100000', publicationCount: 0, publicationLimit: 5 },
  projectedUsage: {
    usedBytes: '2048',
    limitBytes: '100000',
    publicationCount: 1,
    publicationLimit: 5,
  },
};

it('requires flushing dirty drafts before previewing and publishes with the reviewed title', async () => {
  const user = userEvent.setup();
  let dirty = true;
  const onFlushDrafts = vi.fn(async () => {
    dirty = false;
    return true;
  });
  const port = createPort({
    preview: vi.fn().mockResolvedValue(PREVIEW),
    publish: vi.fn().mockResolvedValue({
      publication: {
        id: '22222222-2222-4222-8222-222222222222',
        slug: 'q4-report',
        url: 'https://publish.stashbase.ai/p/q4-report',
        title: 'Q4 Final',
        activeReleaseId: '33333333-3333-4333-8333-333333333333',
        activeReleaseNumber: 1,
        fileCount: 3,
        storageBytes: '2048',
        publishedAt: '2026-12-28T12:00:00.000Z',
        updatedAt: '2026-12-28T12:00:00.000Z',
      },
      release: {
        id: '33333333-3333-4333-8333-333333333333',
        number: 1,
        fileCount: 3,
        storageBytes: '2048',
        publishedAt: '2026-12-28T12:00:00.000Z',
      },
    }),
  });
  const onRefresh = vi.fn();

  render(
    <PublishDialog
      api={port}
      hasDirtyDrafts={() => dirty}
      onFlushDrafts={onFlushDrafts}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={vi.fn()}
      onOpenManage={vi.fn()}
      onRefresh={onRefresh}
      open
      root="/projects/report"
      signedIn
      status={{ available: true, scope: 'scope-1', target: null, activeJob: null }}
    />,
  );

  expect(await screen.findByText('Unsaved drafts')).toBeDefined();
  expect(port.preview).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Save and continue' }));
  expect(onFlushDrafts).toHaveBeenCalledTimes(1);

  const publish = await screen.findByRole('button', { name: 'Publish' });
  expect(
    screen.getByText('Anyone with the link can view and download this snapshot.'),
  ).toBeDefined();
  expect(screen.getByText(/except .shortcuts.json at the project root/)).toBeDefined();
  await user.click(publish);

  expect(port.publish).toHaveBeenCalledWith(
    '/projects/report',
    'scope-1',
    PREVIEW.previewId,
    PREVIEW.defaultTitle,
    expect.any(AbortSignal),
  );
  expect(onRefresh).toHaveBeenCalledWith(true);
});

it('reviews again if a draft or a synced file changes before publishing', async () => {
  const user = userEvent.setup();
  let dirty = false;
  const port = createPort({
    preview: vi.fn().mockResolvedValue(PREVIEW),
    publish: vi.fn().mockRejectedValue(new PublishRequestError('source-changed')),
  });
  render(
    <PublishDialog
      api={port}
      hasDirtyDrafts={() => dirty}
      onFlushDrafts={async () => {
        dirty = false;
        return true;
      }}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={vi.fn()}
      onOpenManage={vi.fn()}
      onRefresh={vi.fn()}
      open
      root="/projects/report"
      signedIn
      status={{ available: true, scope: 'first' }}
    />,
  );
  await screen.findByText('Q4 Report');
  dirty = true;
  await user.click(screen.getByRole('button', { name: 'Publish' }));
  expect(port.publish).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Save and continue' }));
  await screen.findByText('Q4 Report');
  await user.click(screen.getByRole('button', { name: 'Publish' }));
  await screen.findByText(/Files changed after review/);
  expect(screen.queryByText('Q4 Report')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Publish' }));
  await screen.findByText('Q4 Report');
  expect(port.preview).toHaveBeenCalledTimes(3);
  expect(port.publish).toHaveBeenCalledOnce();
});

it('shows unpublished changes on a live publication and requires confirmation before unpublishing', async () => {
  const user = userEvent.setup();
  const onOpenExternal = vi.fn();
  const port = createPort();
  const status: PublishStatusView = {
    available: true,
    scope: 'scope-live',
    target: {
      publicationId: '22222222-2222-4222-8222-222222222222',
      slug: 'q4-report',
      url: 'https://publish.stashbase.ai/p/q4-report',
      title: 'Q4 Report',
      releaseId: '33333333-3333-4333-8333-333333333333',
      releaseNumber: 2,
      fileCount: 3,
      storageBytes: 2048,
      publishedAt: '2026-12-28T12:00:00.000Z',
      hasUnpublishedChanges: true,
      changedCounts: { added: 1, modified: 1, removed: 0, unchanged: 2 },
    },
    activeJob: null,
  };

  render(
    <PublishDialog
      api={port}
      hasDirtyDrafts={() => false}
      onFlushDrafts={() => Promise.resolve(true)}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={onOpenExternal}
      onOpenManage={vi.fn()}
      onRefresh={vi.fn()}
      open
      root="/projects/report"
      signedIn
      status={status}
    />,
  );

  expect(await screen.findByText('https://publish.stashbase.ai/p/q4-report')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Open in browser' }));
  expect(onOpenExternal).toHaveBeenCalledWith('https://publish.stashbase.ai/p/q4-report');

  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(port.unpublishProject).not.toHaveBeenCalled();
  expect(
    await screen.findByText('The public link will stop working. Local files stay untouched.'),
  ).toBeDefined();

  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(port.unpublishProject).toHaveBeenCalledWith(
    '/projects/report',
    'scope-live',
    expect.any(AbortSignal),
  );
});

it('discards an unpublish confirmation when a different release replaces the target', async () => {
  const user = userEvent.setup();
  const port = createPort();
  const view = (releaseId: string) => (
    <PublishDialog
      api={port}
      hasDirtyDrafts={() => false}
      onFlushDrafts={() => Promise.resolve(true)}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={vi.fn()}
      onOpenManage={vi.fn()}
      onRefresh={vi.fn()}
      open
      root="/projects/report"
      signedIn
      status={{
        available: true,
        scope: 'same-scope',
        target: {
          publicationId: 'id',
          slug: 'report',
          url: 'https://publish.stashbase.ai/p/report',
          title: 'Report',
          releaseId,
          releaseNumber: 1,
          fileCount: 1,
          storageBytes: 2048,
          publishedAt: '2026-12-28T12:00:00.000Z',
          hasUnpublishedChanges: false,
        },
      }}
    />
  );
  const dialog = render(view('first'));
  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(screen.getByText(/The public link will stop working/)).toBeDefined();
  dialog.rerender(view('second'));
  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(port.unpublishProject).not.toHaveBeenCalled();
  expect(screen.getByText(/The public link will stop working/)).toBeDefined();
});

it('lists account publications in Settings and unpublishes only after inline confirmation', async () => {
  const user = userEvent.setup();
  const onRefresh = vi.fn();
  const port = createPort({
    listPublications: vi.fn().mockResolvedValue({
      publications: [
        {
          id: '22222222-2222-4222-8222-222222222222',
          slug: 'q4-report',
          url: 'https://publish.stashbase.ai/p/q4-report',
          title: 'Q4 Report',
          activeReleaseId: '33333333-3333-4333-8333-333333333333',
          activeReleaseNumber: 2,
          fileCount: 3,
          storageBytes: '2048',
          publishedAt: '2026-12-28T12:00:00.000Z',
          updatedAt: '2026-12-28T12:05:00.000Z',
          boundRoot: '/projects/report',
        },
      ],
      usage: { usedBytes: '2048', limitBytes: '100000', publicationCount: 1, publicationLimit: 5 },
    }),
  });

  withQueryClient(
    <PublishedSettingsPanel
      api={port}
      generation="gen-1"
      onOpenExternal={vi.fn()}
      onRefresh={onRefresh}
    />,
  );

  expect(await screen.findByText('Q4 Report')).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(port.unpublishById).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Unpublish' }));
  expect(port.unpublishById).toHaveBeenCalledWith(
    'gen-1',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
    expect.any(AbortSignal),
  );
  expect(onRefresh).toHaveBeenCalled();
});

it('labels owner-only pilot preview links as Private preview, hides Copy link, and hides actions on publish.invalid', async () => {
  const pilotUrl = `https://stashbase.ai/account/preview/#pilot-${'a'.repeat(32)}`;
  const onOpenExternal = vi.fn();
  const baseTarget = {
    publicationId: '22222222-2222-4222-8222-222222222222',
    slug: `pilot-${'a'.repeat(32)}`,
    title: 'Case',
    releaseId: '33333333-3333-4333-8333-333333333333',
    releaseNumber: 1,
    fileCount: 3,
    storageBytes: 2048,
    publishedAt: '2026-12-28T12:00:00.000Z',
    hasUnpublishedChanges: false,
  };

  const port = createPort({
    preview: vi.fn().mockResolvedValue({
      ...PREVIEW,
      remoteChanged: true,
      existingPublication: {
        id: baseTarget.publicationId,
        slug: baseTarget.slug,
        url: pilotUrl,
        title: baseTarget.title,
        releaseNumber: 2,
      },
    }),
  });
  const { rerender } = render(
    <PublishDialog
      api={port}
      hasDirtyDrafts={() => false}
      onFlushDrafts={vi.fn()}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={onOpenExternal}
      onOpenManage={vi.fn()}
      onRefresh={vi.fn()}
      open
      root="/projects/case"
      signedIn
      status={{
        available: true,
        scope: 'scope-1',
        target: { ...baseTarget, url: pilotUrl },
        activeJob: null,
      }}
    />,
  );

  expect(await screen.findByText('Private preview')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Open in browser' })).toBeDefined();

  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Publish update' }));
  await screen.findByText('Only visible to your signed-in account.');
  expect(screen.getByText(/A newer snapshot was published elsewhere/)).toBeDefined();
  expect(screen.queryByText(/Anyone with the link/)).toBeNull();
  expect(screen.queryByText(/\+3 \/ ~0 \/ -0/)).toBeNull();
  expect(port.publish).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));

  // The pilot was withdrawn on a second device. A new link requires public consent.
  vi.mocked(port.preview).mockResolvedValueOnce(PREVIEW);
  await user.click(screen.getByRole('button', { name: 'Publish update' }));
  await screen.findByText('Anyone with the link can view and download this snapshot.');
  expect(screen.getByRole('button', { name: 'Publish' })).toBeDefined();
  expect(port.publish).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));

  rerender(
    <PublishDialog
      api={createPort()}
      hasDirtyDrafts={() => false}
      onFlushDrafts={vi.fn()}
      onOpenAccount={vi.fn()}
      onOpenChange={vi.fn()}
      onOpenExternal={onOpenExternal}
      onOpenManage={vi.fn()}
      onRefresh={vi.fn()}
      open
      root="/projects/case"
      signedIn
      status={{
        available: true,
        scope: 'scope-1',
        target: { ...baseTarget, url: `https://publish.invalid/p/pilot-${'a'.repeat(32)}` },
        activeJob: null,
      }}
    />,
  );

  expect(screen.queryByRole('button', { name: 'Copy link' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open in browser' })).toBeNull();
  expect(screen.getByText(/Preview link unavailable/i)).toBeDefined();
});

it('does not query publications when signed out and shows the sign-in prompt instead of an offline error', async () => {
  const user = userEvent.setup();
  const onOpenAccount = vi.fn();
  const port = createPort();

  withQueryClient(
    <PublishedSettingsPanel
      api={port}
      generation={null}
      signedIn={false}
      onOpenAccount={onOpenAccount}
      onOpenExternal={vi.fn()}
      onRefresh={vi.fn()}
    />,
  );

  expect(port.listPublications).not.toHaveBeenCalled();
  expect(screen.getByText('Sign in to continue publishing.')).toBeDefined();
  expect(screen.queryByText(/Try again online/)).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(onOpenAccount).toHaveBeenCalledTimes(1);
});

it('shows the sign-in prompt when loading publications fails with auth', async () => {
  const port = createPort({
    listPublications: vi.fn().mockRejectedValue(new PublishRequestError('auth')),
  });

  withQueryClient(
    <PublishedSettingsPanel
      api={port}
      generation="gen-1"
      signedIn
      onOpenAccount={vi.fn()}
      onOpenExternal={vi.fn()}
      onRefresh={vi.fn()}
    />,
  );

  expect(await screen.findByText('Sign in to continue publishing.')).toBeDefined();
  expect(screen.queryByText(/Try again online/)).toBeNull();
});
