import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';
import { createPublishedDocumentAdapters } from '@/features/documents/public';

import { createPublishedSearchAdapters } from './published-search';
import { PublishedViewerApp } from './published-viewer-app';
import { buildBrowserZip } from './published-zip';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});

it('opens the default file and switches files from the sidebar under StrictMode', async () => {
  const user = userEvent.setup();
  const manifest = {
    title: 'Demo Project',
    slug: 'demo-123',
    updatedAt: '2026-12-28T16:00:00.000Z',
    mode: 'local-mock',
    files: [
      { path: 'notes.txt', size: 18, sha256: 'a'.repeat(64) },
      { path: 'table.csv', size: 24, sha256: 'b'.repeat(64) },
    ],
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/__manifest.json')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/__raw/notes.txt')) {
        return new Response('Hello from notes!', { status: 200 });
      }
      if (url.endsWith('/__raw/table.csv')) {
        return new Response('Name,Score\nAlice,99\n', { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }),
  );

  render(
    <StrictMode>
      <Providers>
        <PublishedViewerApp baseUrl="/api/publish/mock/demo-123" />
      </Providers>
    </StrictMode>,
  );

  // Default file opens as a tab in DocumentTabs
  expect(await screen.findByRole('tab', { name: /notes\.txt/i })).toBeDefined();

  // Clicking a second file in the left sidebar opens it as an active tab
  const tree = await screen.findByRole('tree', { name: 'Files' });
  const tableRow = within(tree).getByRole('treeitem', { name: /table/i });
  await user.click(tableRow);

  expect(await screen.findByRole('tab', { name: /table\.csv/i })).toBeDefined();
  expect(screen.queryByText(/Published with/i)).toBeNull();
});

it('prefers root index.html over README.md as the default landing file', async () => {
  const manifest = {
    title: 'Interactive Case',
    slug: 'case-123',
    updatedAt: '2026-12-28T16:00:00.000Z',
    mode: 'local-mock',
    files: [
      { path: 'README.md', size: 12, sha256: 'a'.repeat(64) },
      { path: 'index.html', size: 22, sha256: 'b'.repeat(64) },
    ],
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/__manifest.json')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/__raw/index.html')) {
        return new Response('<h1>Case Landing</h1>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.endsWith('/__raw/README.md')) {
        return new Response('# Readme', { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }),
  );

  render(
    <StrictMode>
      <Providers>
        <PublishedViewerApp baseUrl="/api/publish/mock/case-123" />
      </Providers>
    </StrictMode>,
  );

  expect(await screen.findByRole('tab', { name: /index\.html/i })).toBeDefined();
});

it('renders .shortcuts.json pills and prompts to download StashBase when cloud chat is unavailable', async () => {
  const user = userEvent.setup();
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const manifest = {
    title: 'Interactive Case',
    slug: 'case-123',
    updatedAt: '2026-12-28T16:00:00.000Z',
    mode: 'local-mock',
    files: [
      { path: 'index.html', size: 22, sha256: 'a'.repeat(64) },
      { path: '.shortcuts.json', size: 80, sha256: 'b'.repeat(64) },
    ],
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/__manifest.json')) {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/__raw/index.html')) {
        return new Response('<h1>Case Landing</h1>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (url.endsWith('/__raw/.shortcuts.json')) {
        return new Response(
          JSON.stringify({
            shortcuts: [{ id: 'hint', label: 'Give me a hint', prompt: 'Give me a hint' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    }),
  );

  render(
    <StrictMode>
      <Providers>
        <PublishedViewerApp baseUrl="/api/publish/mock/case-123" />
      </Providers>
    </StrictMode>,
  );

  const pill = await screen.findByRole('button', { name: 'Give me a hint' });
  await user.click(pill);

  const composer = screen.getByRole('textbox', { name: 'Ask about Interactive Case' });
  expect((composer as HTMLTextAreaElement).value).toBe('Give me a hint');

  await user.click(screen.getByRole('button', { name: 'Send' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('StashBase for Desktop')).toBeDefined();

  await user.click(within(dialog).getByRole('button', { name: 'Download App' }));
  expect(openSpy).toHaveBeenCalledWith('https://stashbase.ai', '_blank', 'noopener,noreferrer');
  openSpy.mockRestore();
});

it('supports raw stashbase-api manifests ({ title, number, files }), in-browser search, and browser ZIP export', async () => {
  const apiManifest = {
    title: 'Hosted Snapshot',
    number: 3,
    files: [
      { path: 'notes.md', size: 28 },
      { path: '.shortcuts.json', size: 16 },
    ],
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/__manifest.json')) {
        return new Response(JSON.stringify(apiManifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/__raw/notes.md')) {
        return new Response('# Title\nSecret clock tower.\n', { status: 200 });
      }
      if (url.endsWith('/__raw/.shortcuts.json')) {
        return new Response('{"shortcuts":[]}', { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }),
  );

  render(
    <StrictMode>
      <Providers>
        <PublishedViewerApp baseUrl="/p/abcdef0123456789abcdef0123456789" />
      </Providers>
    </StrictMode>,
  );

  expect(await screen.findByRole('tab', { name: /notes\.md/i })).toBeDefined();

  // In-browser search finds matches without calling /__search
  const { exactApi } = createPublishedSearchAdapters(
    '/p/abcdef0123456789abcdef0123456789',
    apiManifest.files,
    true,
  );
  const search = await exactApi.search(
    { folderPath: 'published', query: 'clock', caseSensitive: false, wholeWord: false },
    new AbortController().signal,
  );
  expect(search.totalMatches).toBe(1);
  expect(search.files[0]?.source.path).toBe('notes.md');
  expect(search.files[0]?.matches[0]?.line).toBe(2);

  // Pure-browser ZIP starts with local file header PK\x03\x04
  const zip = buildBrowserZip([{ path: 'notes.md', bytes: new TextEncoder().encode('# Title\n') }]);
  const header = new Uint8Array(await zip.arrayBuffer()).slice(0, 4);
  expect(Array.from(header)).toEqual([0x50, 0x4b, 0x03, 0x04]);
});

it('caches published file bytes in memory and retries transient HTTP 429 responses', async () => {
  const files = [{ path: 'chapter.md', size: 14 }];
  let rawHits = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/__raw/chapter.md')) {
        rawHits += 1;
        if (rawHits === 1) {
          return new Response('Reader busy.', {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        return new Response('# Chapter One\n', { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }),
  );

  const adapters = createPublishedDocumentAdapters('/p/slug/v/1', files, 'r1');
  const first = await adapters.source.load(
    { folderPath: 'published', path: 'chapter.md' },
    new AbortController().signal,
  );
  expect(first.content).toBe('# Chapter One\n');
  expect(rawHits).toBe(2);

  // Re-opening the same file serves from in-memory cache with zero network requests
  const second = await adapters.source.load(
    { folderPath: 'published', path: 'chapter.md' },
    new AbortController().signal,
  );
  expect(second.content).toBe('# Chapter One\n');
  expect(rawHits).toBe(2);

  // In-browser search reusing adapters.readBytes also hits cache with zero extra requests
  const { exactApi } = createPublishedSearchAdapters(
    '/p/slug/v/1',
    files,
    true,
    adapters.readBytes,
  );
  const search = await exactApi.search(
    { folderPath: 'published', query: 'Chapter', caseSensitive: false, wholeWord: false },
    new AbortController().signal,
  );
  expect(search.totalMatches).toBe(1);
  expect(rawHits).toBe(2);
});
