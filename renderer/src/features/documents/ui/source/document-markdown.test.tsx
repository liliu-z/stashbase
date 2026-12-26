import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vite-plus/test';

import { assetApi, sourceApi, textSource } from '@/test/fakes/documents';

import { registerSourceCleanup, renderSource } from './document-source.harness';

registerSourceCleanup('markdown');

describe('document Markdown source', () => {
  it('loads versioned Markdown into the Milkdown document surface', async () => {
    const api = sourceApi({
      load: vi.fn(async () =>
        textSource({ content: '# Plan\n\n- Keep the source', version: 'sha256:abc' }),
      ),
    });
    const { runtime } = renderSource(api);

    expect(screen.getByRole('status').textContent).toContain('Loading plan.md');
    const source = await screen.findByRole(
      'document',
      { name: 'plan.md Markdown content' },
      { timeout: 5_000 },
    );

    expect(await screen.findByRole('heading', { name: 'Plan' }, { timeout: 5_000 })).not.toBeNull();
    expect(source.querySelector('[contenteditable="true"]')).not.toBeNull(); // dom-contract: Milkdown/ProseMirror internals
    expect(screen.queryByLabelText('plan.md source')).toBeNull();
    expect(api.load).toHaveBeenCalledWith(
      { folderPath: '/project/notes', path: 'plan.md' },
      expect.any(AbortSignal),
    );
    await waitFor(() =>
      expect(runtime.navigation.store.getState().outline.headings).toEqual([
        expect.objectContaining({ id: 'plan', level: 1, text: 'Plan' }),
      ]),
    );
  });

  it('routes Markdown Find and links through the active document authority', async () => {
    const onNavigate = vi.fn();
    const onOpenExternal = vi.fn(async () => true);
    const api = sourceApi({
      load: vi.fn(async () =>
        textSource({
          content:
            '# Plan\n\nFind this phrase.\n\n[Details](details.md#part)\n\n[Website](https://example.com/docs)',
        }),
      ),
    });
    const { runtime } = renderSource(
      api,
      { folderPath: '/project/notes', path: 'guides/plan.md' },
      { onNavigate, onOpenExternal },
    );
    await screen.findByRole('heading', { name: 'Plan' }, { timeout: 5_000 });

    await waitFor(() => expect(runtime.navigation.store.getState().find.available).toBe(true));
    act(() => expect(runtime.navigation.openFind()).toBe(true));
    const input = await screen.findByRole('textbox', { name: 'Find in document' });
    expect(screen.getByRole('group', { name: 'Find matching options' })).not.toBeNull();
    expect(screen.getByRole('group', { name: 'Find result navigation' })).not.toBeNull();
    fireEvent.change(input, { target: { value: 'Find this phrase' } });
    await waitFor(() => expect(runtime.navigation.store.getState().find.total).toBe(1));

    fireEvent.click(screen.getByRole('link', { name: 'Details' }));
    expect(onNavigate).toHaveBeenCalledWith({
      anchor: 'part',
      source: { folderPath: '/project/notes', path: 'guides/details.md' },
    });
    fireEvent.click(screen.getByRole('link', { name: 'Website' }));
    await waitFor(() => expect(onOpenExternal).toHaveBeenCalledWith('https://example.com/docs'));
  });

  it('resolves local relative Markdown images via the document asset port while keeping remote URLs intact', async () => {
    const api = sourceApi({
      load: vi.fn(async () =>
        textSource({
          content: [
            '[![Website](../assets/badge.svg)](https://stashbase.ai)',
            '',
            '<picture>',
            '  <source media="(prefers-color-scheme: dark)" srcset="../assets/preview-dark.png" />',
            '  <img alt="Preview" src="../assets/preview.png" />',
            '</picture>',
            '',
            'Cost $10 with ![Chart](chart.png) total $20.',
            '',
            '![Release](https://img.shields.io/badge/release.svg)',
          ].join('\n'),
        }),
      ),
    });
    const assets = assetApi({
      assetUrl: (target) =>
        `http://127.0.0.1:8090/asset/__folder/${encodeURIComponent(target.folderPath)}/${target.path}`,
    });
    renderSource(
      api,
      { folderPath: '/project/notes', path: 'guides/plan.md' },
      { assetApi: assets },
    );

    const badge = await screen.findByRole('img', { name: 'Website' }, { timeout: 5_000 });
    expect(badge.getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%2Fproject%2Fnotes/assets/badge.svg',
    );
    expect(screen.getByRole('img', { name: 'Preview' }).getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%2Fproject%2Fnotes/assets/preview.png',
    );
    expect(screen.getByRole('img', { name: 'Chart' }).getAttribute('src')).toBe(
      'http://127.0.0.1:8090/asset/__folder/%2Fproject%2Fnotes/guides/chart.png',
    );
    const release = screen.getByRole('img', { name: 'Release' });
    expect(release.tagName).toBe('SPAN');
    expect(release.getAttribute('data-markdown-src')).toBe(
      'https://img.shields.io/badge/release.svg',
    );
    expect(api.save).not.toHaveBeenCalled();
  });
});
