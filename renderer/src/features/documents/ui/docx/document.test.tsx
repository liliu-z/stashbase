import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentRuntime } from '@/features/documents/application/document-runtime';
import { createDocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { DocxPreviewPort } from '@/features/documents/application/ports';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import { documentQueryScope, docxPreviewApi } from '@/test/fakes/documents';
import { createTestQueryClient, withQueryClient } from '@/test/query';

import { DocxDocument } from './document';

const resource = {
  kind: 'docx' as const,
  url: 'data:application/octet-stream,docx',
  version: 'one',
};

function renderDocument(
  api: DocxPreviewPort,
  onAskAgent?: (selection: DocumentSelection) => void,
) {
  const runtime = createDocumentRuntime({
    activeFolderPath: '/project',
    generation: 1,
    id: 'tab-1',
    queries: documentQueryScope(),
    source: { folderPath: '/project', path: 'documents/report.docx' },
  });
  const navigation = createDocumentNavigationRuntime('tab-1');
  const onNavigate = vi.fn();
  const onOpenExternal = vi.fn(async () => true);
  const client = createTestQueryClient();
  withQueryClient(
    <DocxDocument
      active
      api={api}
      name="report.docx"
      navigation={navigation}
      onAskAgent={onAskAgent}
      onNavigate={onNavigate}
      onOpenExternal={onOpenExternal}
      resource={resource}
      runtime={runtime}
    />,
    client,
  );
  return { client, navigation, onNavigate, onOpenExternal, runtime };
}

afterEach(() => cleanup());

describe('DOCX document', () => {
  it('renders sanitized worker output with Find, outline, and links', async () => {
    const api = docxPreviewApi({
      load: vi.fn(async () => ({
        html: '<h1>Quarterly report</h1><p>Local results</p><a href="notes.md">Notes</a>',
      })),
    });
    const rendered = renderDocument(api);
    const document = await screen.findByRole('article', { name: 'report.docx document content' });

    expect(document.textContent).toContain('Local results');
    await waitFor(() => expect(rendered.navigation.store.getState().find.available).toBe(true));
    await waitFor(() =>
      expect(rendered.navigation.store.getState().outline.headings).toEqual([
        expect.objectContaining({ id: 'quarterly-report', level: 1, text: 'Quarterly report' }),
      ]),
    );

    await userEvent.setup().click(screen.getByRole('link', { name: 'Notes' }));
    expect(rendered.onNavigate).toHaveBeenCalledWith({
      source: { folderPath: '/project', path: 'documents/notes.md' },
    });
    rendered.runtime.dispose();
    rendered.navigation.dispose();
    rendered.client.clear();
  });

  it('fits Word pages, isolating styles and skipping repeated headers when locating a source hit', async () => {
    const rendered = renderDocument(
      docxPreviewApi({
        load: async () => ({
          css: 'p.docx_heading1 { color: teal }',
          html: `<div class="docx-wrapper"><section class="docx">
          <header><p>Maple</p></header>
          <article><p class="docx_heading1">Maple proposal</p>
          <a href="notes.md">Notes</a></article></section></div>`,
        }),
      }),
    );
    const host = await screen.findByRole('article', { name: 'report.docx document content' });
    const root = host.shadowRoot;
    const sheet = root?.querySelector('style'); // dom-contract: Word CSS belongs to the shadow tree
    expect(sheet?.textContent).toContain('color: teal');
    expect(host.querySelector('style')).toBeNull(); // dom-contract: no stylesheet in the light DOM
    await waitFor(() =>
      expect(rendered.navigation.store.getState().outline.headings).toEqual([
        expect.objectContaining({ level: 1, text: 'Maple proposal' }),
      ]),
    );
    rendered.navigation.requestSearch('tab-1', {
      query: 'Maple',
      caseSensitive: false,
      wholeWord: false,
      occurrenceIndex: 0,
    });
    await waitFor(() =>
      expect(rendered.navigation.store.getState().find).toMatchObject({
        current: 2,
        total: 2,
      }),
    );
    expect(rendered.navigation.store.getState().searchNotice).toBeNull();
    root?.querySelector('a')?.click(); // dom-contract: dispatch from inside the shadow tree
    expect(rendered.onNavigate).toHaveBeenCalledWith({
      source: { folderPath: '/project', path: 'documents/notes.md' },
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    const pages = root?.querySelector<HTMLElement>('.word-pages'); // dom-contract: zoom scales the whole paper
    expect(pages?.style.zoom).toBe('1.2');
    await user.click(screen.getByRole('button', { name: 'Fit to width' }));
    expect(pages?.style.zoom).toBe('1');
    rendered.runtime.dispose();
    rendered.navigation.dispose();
    rendered.client.clear();
  });

  it('keeps source identity visible and offers retry after direct preview failure', async () => {
    const api = docxPreviewApi({
      load: vi.fn<DocxPreviewPort['load']>(async () => Promise.reject(new Error('broken'))),
    });
    const rendered = renderDocument(api);

    expect(await screen.findByText(/Unable to render this Word document directly/u)).not.toBeNull();
    expect(screen.queryByTitle('report.docx HTML preview')).toBeNull();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(api.load).toHaveBeenCalledTimes(2);
    rendered.runtime.dispose();
    rendered.navigation.dispose();
    rendered.client.clear();
  });

  it('cites selected DOCX passages with their nearest heading section', async () => {
    const onAskAgent = vi.fn();
    const api = docxPreviewApi({
      load: vi.fn(async () => ({
        html: '<h1>Quarterly report</h1><p>Local results grew by 12%.</p>',
      })),
    });
    const rendered = renderDocument(api, onAskAgent);
    await screen.findByRole('article', { name: 'report.docx document content' });

    const textNode = screen.getByText('Local results grew by 12%.').firstChild as Text;
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent' }));
    expect(onAskAgent).toHaveBeenCalledWith({
      location: { section: 'Quarterly report' },
      markdown: 'Local results grew by 12%.',
      source: { folderPath: '/project', path: 'documents/report.docx' },
    });
    rendered.runtime.dispose();
    rendered.navigation.dispose();
    rendered.client.clear();
  });
});
