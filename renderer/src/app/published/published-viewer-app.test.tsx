import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { Providers } from '@/app/providers';

import { PublishedViewerApp } from './published-viewer-app';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
  const tree = screen.getByRole('tree', { name: 'Project files' });
  const tableButton = within(tree).getByRole('button', { name: /table/i });
  await user.click(tableButton);

  expect(await screen.findByRole('tab', { name: /table\.csv/i })).toBeDefined();
});
