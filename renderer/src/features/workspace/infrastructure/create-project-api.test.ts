import { describe, expect, it, vi } from 'vite-plus/test';

import type { HttpClient } from '@/platform/http/client';

import { createProjectCreationAdapter } from './create-project-api';

function adapter(client: Partial<HttpClient> = {}) {
  return createProjectCreationAdapter({
    request: vi.fn(async () => ({ body: { path: '/home/me/repo' }, status: 200 })),
    ...client,
  } as HttpClient);
}

const signal = () => new AbortController().signal;

describe('project starter adapter', () => {
  it('refuses a destination name with the shared folder-name rule', () => {
    expect(adapter().folderNameIssue('notes')).toBeNull();
    expect(adapter().folderNameIssue('a/b')).toBe('name cannot contain slashes');
    expect(adapter().folderNameIssue('.hidden')).toBe('name cannot start with "."');
  });

  it('creates a starter project and maps existing-folder conflicts cleanly', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, body: { path: '/home/me/Client Notes' } })
      .mockResolvedValueOnce({
        status: 409,
        body: {
          code: 'DESTINATION_EXISTS',
          destination: { directory: true, path: '/home/me/Client Notes' },
          error: 'already exists',
        },
      });
    const port = adapter({ request });
    await expect(port.create('Client Notes', '/home/me', signal())).resolves.toBe(
      '/home/me/Client Notes',
    );
    expect(request.mock.calls[0]?.[0]).toMatchObject({
      body: { location: '/home/me', name: 'Client Notes' },
      method: 'POST',
      path: '/api/projects/create',
    });
    await expect(port.create('Client Notes', '/home/me', signal())).rejects.toMatchObject({
      destination: { directory: true, path: '/home/me/Client Notes' },
      outcome: 'conflict',
    });
  });

  it('maps CREATE_INCOMPLETE with retainedPath to a retained outcome', async () => {
    const request = vi.fn(async () => ({
      status: 500,
      body: {
        code: 'CREATE_INCOMPLETE',
        error: 'raw error',
        retainedPath: '/home/me/Client Notes',
      },
    }));
    const port = adapter({ request });
    await expect(port.create('Client Notes', '/home/me', signal())).rejects.toMatchObject({
      outcome: 'retained',
      retainedPath: '/home/me/Client Notes',
    });
  });
});
