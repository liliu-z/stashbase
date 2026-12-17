import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vite-plus/test';

import { DocumentAssetError } from '@/features/documents/application/ports';
import { assetApi, sourceApi } from '@/test/fakes/documents';

import { registerSourceCleanup, renderSource } from './document-source.harness';

registerSourceCleanup('html');

it('retains the HTML frame on unchanged or failed reads and reloads it for newer source bytes', async () => {
  const before = {
    kind: 'source' as const,
    url: 'data:text/html,one',
    version: 'one',
  };
  const api = assetApi({ load: vi.fn(async () => before) });
  renderSource(
    sourceApi(),
    { folderPath: '/project/notes', path: 'archive.html' },
    {
      assetApi: api,
    },
  );
  const frame = await screen.findByTitle('archive.html HTML preview');
  expect(frame.getAttribute('src')).toBe(before.url);

  vi.mocked(api.load).mockClear();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
  });
  await waitFor(() => expect(api.load).toHaveBeenCalledOnce());
  expect(screen.getByTitle('archive.html HTML preview')).toBe(frame);

  vi.mocked(api.load).mockRejectedValueOnce(new Error('offline'));
  act(() => window.dispatchEvent(new Event('focus')));
  await screen.findByText('Refresh failed. Showing the last loaded preview.');
  expect(screen.getByTitle('archive.html HTML preview')).toBe(frame);

  vi.mocked(api.load).mockRejectedValueOnce(
    new DocumentAssetError('unsupported-encoding', 'The HTML encoding is unsupported.'),
  );
  act(() => window.dispatchEvent(new Event('focus')));
  await screen.findByText(
    'The current file uses an unsupported encoding. Showing the last loaded preview.',
  );
  expect(screen.getByTitle('archive.html HTML preview')).toBe(frame);

  const after = { ...before, url: 'data:text/html,two', version: 'two' };
  vi.mocked(api.load).mockResolvedValue(after);
  // The swap waits on the status spin and the fade; fake clocks keep a slow
  // runner from timing out on them.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(0);
    });
    const replacement = screen
      .getAllByTitle('archive.html HTML preview')
      .find((candidate) => candidate !== frame);
    if (!replacement) throw new Error('No replacement HTML frame.');
    expect(replacement.getAttribute('src')).toBe(after.url);

    // The replacement shows once loaded and its status has spun (600 ms), and
    // the old page leaves after the fade (400 ms).
    await act(async () => {
      fireEvent.load(replacement);
      await vi.advanceTimersByTimeAsync(600);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const refreshed = screen.getByTitle('archive.html HTML preview');
    expect(refreshed).toBe(replacement);
    expect(refreshed.getAttribute('sandbox')).toBe('allow-scripts');
  } finally {
    vi.useRealTimers();
  }
});
