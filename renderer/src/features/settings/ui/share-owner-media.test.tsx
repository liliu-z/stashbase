import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type {
  ShareOwnerState,
  SharePort,
  ShareReview,
} from '@/features/settings/application/share-ports';
import { withQueryClient } from '@/test/query';

import { ShareOwnerPanel } from './share-owner-panel';

afterEach(cleanup);

function mediaFixture() {
  const instant = '2026-12-26T12:00:00Z';
  let scope: number | null = null;
  let generation = '0';
  let capabilities: number[] | undefined = [1, 2, 3];
  let reviewedScope = 1;
  let reviewSerial = 0;
  let reviewId = '';

  const status = (): ShareOwnerState => ({
    available: true,
    account: 'owner@example.test',
    checkedAt: new Date().toISOString(),
    status: {
      generation,
      scopeVersion: scope,
      allowedScopes: capabilities,
      grant: scope === null ? 'private' : 'active',
      availability: 'available',
      actions: {
        enable: scope === null,
        replace: scope !== null,
        copy: scope !== null,
        stop: true,
      },
      usage: { used: '0', reserved: '0', limit: '1000000', resetAt: instant },
      changedAt: instant,
    },
  });
  const port: SharePort = {
    status: vi.fn(async () => status()),
    review: vi.fn(async (_target, _signal, request) => {
      const paged = Boolean(request && 'cursor' in request);
      if (!paged) {
        reviewedScope = request?.scopeVersion ?? scope ?? 1;
        reviewId = 'review-' + ++reviewSerial;
      }
      const text = {
        path: 'notes.md',
        version: '1',
        kind: 'markdown' as const,
        size: 12,
        updatedAt: instant,
      };
      const image = {
        path: 'photo.jpg',
        version: '2',
        kind: 'image' as const,
        size: 5_000_000,
        updatedAt: instant,
      };
      const pdf = {
        path: 'report.pdf',
        version: '3',
        kind: 'pdf' as const,
        size: 10_000_000,
        updatedAt: instant,
      };
      const review: ShareReview = {
        name: 'Cloud library',
        account: 'owner@example.test',
        reviewId,
        generation,
        syncEpoch: 'epoch',
        headSeq: '5',
        scopeVersion: reviewedScope,
        includedCount: reviewedScope,
        folderCount: 0,
        excludedCount: 0,
        included: paged ? [image, ...(reviewedScope === 3 ? [pdf] : [])] : [text],
        excluded: [],
        nextCursor: !paged && reviewedScope > 1 ? 'page-2' : undefined,
      };
      return review;
    }),
    read: vi.fn(async () => ({ text: 'Cloud text' })),
    create: vi.fn(async () => {
      generation = String(Number(generation) + 1);
      scope = reviewedScope;
      return { generation, url: 'https://stashbase.ai/share/#synthetic' };
    }),
    copy: vi.fn(async () => ({ generation, url: 'https://stashbase.ai/share/#synthetic' })),
    stop: vi.fn(async () => {
      generation = String(Number(generation) + 1);
      scope = null;
      return { generation, grant: 'private' as const };
    }),
  };
  return {
    port,
    target: { accountGeneration: 'owner', project: 'project' },
    scope: () => scope,
    setCapabilities: (value: number[] | undefined) => {
      capabilities = value;
    },
  };
}

it('defaults to text, requires explicit media review, carries the same scope through pages, and permits narrowing', async () => {
  const fixture = mediaFixture();
  const { port, target } = fixture;
  const user = userEvent.setup();
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Cloud library" />);

  const selector = await screen.findByRole('combobox', { name: 'File types for new link' });
  expect(selector).toHaveProperty('value', '1');
  await user.click(screen.getByRole('button', { name: 'Review files and create link' }));
  expect(port.review).toHaveBeenLastCalledWith(target, expect.any(AbortSignal), {
    scopeVersion: 1,
  });
  await user.click(await screen.findByRole('button', { name: 'Cancel' }));

  await user.selectOptions(screen.getByRole('combobox', { name: 'File types for new link' }), '3');
  await user.click(screen.getByRole('button', { name: 'Review files and create link' }));
  await screen.findByText(/Eligible PDFs up to 10 MB/);
  expect(screen.getByText(/EXIF or GPS/)).toBeDefined();
  expect(screen.getByText(/This review has not opened the media originals/)).toBeDefined();
  expect(fixture.scope()).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await user.click(await screen.findByText('Review files (2)'));
  expect(screen.getByText(/photo.jpg.*Cloud version 2/)).toBeDefined();
  expect(screen.getByText(/report.pdf.*Cloud version 3/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Open cloud original · photo.jpg' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Open cloud original · report.pdf' })).toBeNull();
  expect(port.review).toHaveBeenLastCalledWith(target, expect.any(AbortSignal), {
    reviewId: 'review-2',
    cursor: 'page-2',
    scopeVersion: 3,
  });
  expect(port.read).not.toHaveBeenCalled();
  expect(port.create).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Create link' }));
  await screen.findByRole('button', { name: 'Copy library link' });
  expect(fixture.scope()).toBe(3);
  expect(screen.getByText(/Approved file types.*Markdown, text, images and PDFs/)).toBeDefined();

  const replacement = screen.getByRole('combobox', { name: 'File types for replacement link' });
  expect(replacement).toHaveProperty('value', '3');
  await user.selectOptions(replacement, '1');
  await user.click(screen.getByRole('button', { name: 'Replace link' }));
  await screen.findByText(/This replacement removes file types/);
  expect(screen.getByText(/Replacing this link breaks all previous links/)).toBeDefined();
  expect(fixture.scope()).toBe(3);
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(fixture.scope()).toBe(3);
  await user.click(screen.getByRole('button', { name: 'Replace link' }));
  await user.click(await screen.findByRole('button', { name: 'Confirm replacement' }));
  await waitFor(() => expect(fixture.scope()).toBe(1));
});

it('does not submit a reviewed expansion if current capability disappears', async () => {
  const fixture = mediaFixture();
  const user = userEvent.setup();
  fixture.setCapabilities([1, 2]);
  withQueryClient(
    <ShareOwnerPanel port={fixture.port} target={fixture.target} name="Cloud library" />,
  );
  const selector = await screen.findByRole('combobox', { name: 'File types for new link' });
  expect(screen.queryByRole('option', { name: 'Markdown, text, images and PDFs' })).toBeNull();
  await user.selectOptions(selector, '2');
  await user.click(screen.getByRole('button', { name: 'Review files and create link' }));
  const confirm = await screen.findByRole('button', { name: 'Create link' });
  fixture.setCapabilities(undefined);
  await user.click(confirm);
  await screen.findByText('The reviewed files or sharing changed. Review again.');
  expect(fixture.port.create).not.toHaveBeenCalled();
  expect(fixture.scope()).toBeNull();
  const fallback = screen.getByRole('combobox', { name: 'File types for new link' });
  await user.selectOptions(fallback, '1');
  await user.click(screen.getByRole('button', { name: 'Review files and create link' }));
  await screen.findByRole('button', { name: 'Create link' });
  expect(fixture.port.review).toHaveBeenLastCalledWith(fixture.target, expect.any(AbortSignal));
});

it('reports an active grant without suggesting Copy when media admission closes after commit', async () => {
  const fixture = mediaFixture();
  const originalCreate = fixture.port.create;
  vi.mocked(fixture.port.create).mockImplementationOnce(async (...args) => {
    const result = await originalCreate(...args);
    fixture.setCapabilities(undefined);
    return result;
  });
  const user = userEvent.setup();
  withQueryClient(
    <ShareOwnerPanel port={fixture.port} target={fixture.target} name="Cloud library" />,
  );
  await user.selectOptions(
    await screen.findByRole('combobox', { name: 'File types for new link' }),
    '2',
  );
  await user.click(screen.getByRole('button', { name: 'Review files and create link' }));
  await user.click(await screen.findByRole('button', { name: 'Create link' }));
  await screen.findByText('Sharing is active. Link copying is currently unavailable.');
  expect(screen.queryByRole('button', { name: 'Copy library link' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop sharing' })).toBeDefined();
});
