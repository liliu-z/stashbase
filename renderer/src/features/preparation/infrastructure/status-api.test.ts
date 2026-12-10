import { describe, expect, it, vi } from 'vite-plus/test';

import { PreparationError } from '@/features/preparation/application/ports';
import type { HttpClient } from '@/platform/http/client';
import { PREPARATION_DISK_FULL_ERROR } from '@/protocols/http/index-status';

import { createPreparationStatusAdapter } from './status-api';

const wire = {
  conversionProgress: { 'a.pdf': { lane: 'heavy', phase: 'queued', tasksAhead: 1 } },
  conversionRevision: 3,
  conversionVersions: {},
  folder: '/project/research',
  indexWarning: { at: '2026-09-09T00:00:00.000Z', message: '1 folder(s) could not be read' },
  pendingConversions: ['a.pdf'],
  preparationFailures: [],
  total: 5,
  treeVersion: 9,
};

describe('preparation status API', () => {
  it('requests the explicit folder and maps the status', async () => {
    const request = vi.fn(async () => ({ body: wire, status: 200 }));
    const status = await createPreparationStatusAdapter({ request }).load(
      '/project/research',
      new AbortController().signal,
    );
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/api/index-status?folder=%2Fproject%2Fresearch' }),
    );
    expect(status.conversionProgress['a.pdf']?.phase).toBe('queued');
    expect(status.total).toBe(5);
    expect(status.indexWarning).toEqual({
      at: '2026-09-09T00:00:00.000Z',
      sentence: '1 folder(s) could not be read',
    });
  });

  it('marks only the host’s disk-full failure so its remedy can be shown', async () => {
    const failures = [
      { attempts: 1, lastError: PREPARATION_DISK_FULL_ERROR, path: 'a.pdf', status: 'failed' },
      { attempts: 1, lastError: 'pymupdf failed', path: 'b.pdf', status: 'failed' },
    ];
    const request = vi.fn(async () => ({
      body: { ...wire, preparationFailures: failures },
      status: 200,
    }));

    const status = await createPreparationStatusAdapter({ request }).load(
      '/project/research',
      new AbortController().signal,
    );

    expect(status.preparationFailures.map((failure) => failure.diskFull)).toEqual([
      true,
      undefined,
    ]);
  });

  it('classifies a lost folder scope and an invalid body', async () => {
    const lost: HttpClient = {
      request: vi.fn(async () => ({
        body: { code: 'NO_FOLDER', error: 'no folder' },
        status: 412,
      })),
    };
    await expect(
      createPreparationStatusAdapter(lost).load('/project/x', new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'scope-lost' });
    const invalid: HttpClient = {
      request: vi.fn(async () => ({ body: { nope: true }, status: 200 })),
    };
    await expect(
      createPreparationStatusAdapter(invalid).load('/project/x', new AbortController().signal),
    ).rejects.toBeInstanceOf(PreparationError);
  });
});
