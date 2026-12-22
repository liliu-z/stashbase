import { describe, expect, it, vi } from 'vite-plus/test';

import type { HttpClient } from '@/platform/http/client';

import { createProjectRegistryAdapter } from './api';

describe('project API', () => {
  it('validates and maps project snapshots', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: {
          current: { name: 'Notes', path: '/project/notes' },
          homeDir: '/project',
          recent: [{ openedAt: '2026-08-31T12:00:00.000Z', path: '/project/notes' }],
        },
        status: 200,
      })),
    };
    const api = createProjectRegistryAdapter(client);
    await expect(api.load(new AbortController().signal)).resolves.toEqual({
      activeFolder: { name: 'Notes', path: '/project/notes' },
      homeDirectory: '/project',
      projects: [{ openedAt: '2026-08-31T12:00:00.000Z', path: '/project/notes' }],
    });
  });

  it('rejects malformed success and classifies unavailable responses', async () => {
    const malformed = createProjectRegistryAdapter({
      request: vi.fn(async () => ({ body: { current: 'wrong' }, status: 200 })),
    });
    await expect(malformed.load(new AbortController().signal)).rejects.toMatchObject({
      kind: 'invalid-response',
    });

    const unavailable = createProjectRegistryAdapter({
      request: vi.fn(async () => ({
        body: { code: 'FOLDER_MISSING', error: 'private path detail' },
        status: 400,
      })),
    });
    await expect(
      unavailable.openFolder('/project/missing', new AbortController().signal),
    ).rejects.toMatchObject({ kind: 'unavailable', message: 'The project is unavailable.' });
  });

  it('posts validated removal and maps its authoritative snapshot', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: { current: null, homeDir: '/project', recent: [] },
        status: 200,
      })),
    };
    const signal = new AbortController().signal;

    await expect(
      createProjectRegistryAdapter(client).removeFolder('/project/notes', signal),
    ).resolves.toEqual({
      activeFolder: null,
      homeDirectory: '/project',
      projects: [],
    });
    expect(client.request).toHaveBeenCalledWith({
      body: { path: '/project/notes' },
      method: 'POST',
      path: '/api/projects/remove',
      signal,
    });
  });

  it('posts folder inspection and parses scope warnings', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: { warning: { entryThreshold: 3000, kind: 'large-folder' } },
        status: 200,
      })),
    };
    const signal = new AbortController().signal;

    await expect(
      createProjectRegistryAdapter(client).inspectFolder('/home/person/Archive', signal),
    ).resolves.toEqual({ warning: { entryThreshold: 3000, kind: 'large-folder' } });
    expect(client.request).toHaveBeenCalledWith({
      body: { path: '/home/person/Archive' },
      method: 'POST',
      path: '/api/projects/inspect',
      signal,
    });
  });

  it('posts prune-missing and maps removed paths alongside the snapshot', async () => {
    const client: HttpClient = {
      request: vi.fn(async () => ({
        body: {
          removed: ['/project/deleted'],
          snapshot: {
            current: null,
            homeDir: '/project',
            recent: [{ openedAt: '2026-08-31T12:00:00.000Z', path: '/project/kept' }],
          },
        },
        status: 200,
      })),
    };
    const signal = new AbortController().signal;

    await expect(createProjectRegistryAdapter(client).pruneMissing(signal)).resolves.toEqual({
      removed: ['/project/deleted'],
      snapshot: {
        activeFolder: null,
        homeDirectory: '/project',
        projects: [{ openedAt: '2026-08-31T12:00:00.000Z', path: '/project/kept' }],
      },
    });
    expect(client.request).toHaveBeenCalledWith({
      body: {},
      method: 'POST',
      path: '/api/projects/prune-missing',
      signal,
    });
  });
});
