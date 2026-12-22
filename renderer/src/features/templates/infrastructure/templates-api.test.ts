/** The index transport: what reaches the shop, what the proxy rewrites, and
 *  why nothing here throws. */
import { describe, expect, it, vi } from 'vite-plus/test';

import type { HttpClient } from '@/platform/http/client';

import { createTemplatesIndexAdapter } from './templates-api';

const ENTRY = {
  about: 'Why I made this.',
  category: 'writing',
  description: 'Draft LinkedIn posts.',
  dir: 'linkedin-posts',
  id: 'linkedin-posts',
  name: 'LinkedIn Posts',
};

function client(response: { body: unknown; status?: number } | Error): HttpClient {
  return {
    request: vi.fn(async () => {
      if (response instanceof Error) throw response;
      return { body: response.body, status: response.status ?? 200 };
    }),
  };
}

const load = (transport: HttpClient) =>
  createTemplatesIndexAdapter(transport, 'http://127.0.0.1:18196').loadIndex(
    new AbortController().signal,
  );

describe('templates index adapter', () => {
  it('makes every optional slot explicit rather than absent', async () => {
    const index = await load(client({ body: { modules: [ENTRY] } }));
    expect(index?.modules).toEqual([
      {
        about: 'Why I made this.',
        author: null,
        authorUrl: null,
        category: 'writing',
        dashboard: null,
        description: 'Draft LinkedIn posts.',
        dir: 'linkedin-posts',
        id: 'linkedin-posts',
        name: 'LinkedIn Posts',
        screenshot: null,
        sourceUrl: null,
      },
    ]);
  });

  it('loads an unversioned catalog and proxies CDN covers and local daemon covers', async () => {
    const entries = await load(
      client({
        body: { modules: [{ ...ENTRY, screenshot: 'https://assets.stashbase.ai/a.png' }] },
      }),
    );
    expect(entries?.modules[0]?.screenshot).toBe(
      'http://127.0.0.1:18196/api/templates/image?src=https%3A%2F%2Fassets.stashbase.ai%2Fa.png',
    );
    const localDaemon = await load(
      client({
        body: { modules: [{ ...ENTRY, screenshot: '/api/templates/local-cover/linkedin-posts' }] },
      }),
    );
    expect(localDaemon?.modules[0]?.screenshot).toBe(
      'http://127.0.0.1:18196/api/templates/local-cover/linkedin-posts',
    );
    const local = await load(
      client({ body: { modules: [{ ...ENTRY, screenshot: '/local.png' }] } }),
    );
    expect(local?.modules[0]?.screenshot).toBe('/local.png');
  });

  it('carries catalog focus options and per-module onboarding metadata when published', async () => {
    const index = await load(
      client({
        body: {
          onboarding: {
            focusOptions: [
              { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
            ],
          },
          modules: [
            {
              ...ENTRY,
              onboarding: {
                primary: ['building-in-public'],
                keywords: ['linkedin'],
              },
            },
          ],
        },
      }),
    );
    expect(index?.focusOptions).toEqual([
      { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
    ]);
    expect(index?.modules[0]?.onboarding).toEqual({
      primary: ['building-in-public'],
      keywords: ['linkedin'],
    });
  });

  it('answers null for every index it cannot read', async () => {
    expect(await load(client({ body: { error: 'offline' } }))).toBeNull();
    expect(await load(client({ body: { modules: [{}] } }))).toBeNull();
    expect(await load(client({ body: null, status: 502 }))).toBeNull();
    expect(await load(client(new Error('network down')))).toBeNull();
  });
});
