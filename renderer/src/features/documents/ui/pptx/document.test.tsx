import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentRuntime } from '@/features/documents/application/document-runtime';
import { createDocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import type { PptxPreviewPort } from '@/features/documents/application/ports';
import type { DocumentSelection } from '@/features/documents/domain/selection';
import type { SourceReference } from '@/shared/domain/source-reference';
import { documentQueryScope, pptxPreviewApi, sourceApi } from '@/test/fakes/documents';
import { createTestQueryClient, withQueryClient } from '@/test/query';

import { PptxDocument } from './document';

afterEach(() => {
  cleanup();
});

function renderDeck(
  api: PptxPreviewPort,
  options?: {
    onAskAgent?: (selection: DocumentSelection) => void;
    onReveal?: (source: SourceReference, signal: AbortSignal) => Promise<void>;
  },
) {
  const queryClient = createTestQueryClient();
  const navigation = createDocumentNavigationRuntime('tab-pptx');
  const runtime = createDocumentRuntime({
    activeFolderPath: '/project',
    api: sourceApi(),
    generation: 1,
    id: 'tab-pptx',
    queries: documentQueryScope(),
    source: { folderPath: '/project', path: 'decks/roadmap.pptx' },
  });
  const onReveal =
    options?.onReveal ??
    vi.fn<(source: SourceReference, signal: AbortSignal) => Promise<void>>(async () => undefined);
  withQueryClient(
    <PptxDocument
      active
      api={api}
      navigation={navigation}
      onAskAgent={options?.onAskAgent}
      onReveal={onReveal}
      revealLabel="Show in Finder"
      runtime={runtime}
      status={({ name }) => <p>Loading {name}</p>}
    />,
    queryClient,
  );
  return { navigation, onReveal, runtime };
}

describe('PptxDocument', () => {
  it('renders slides, tables, speaker notes, images, outline headings, and Ask agent', async () => {
    const onAskAgent = vi.fn();
    const api = pptxPreviewApi({
      load: vi.fn(async () => ({
        kind: 'pptx' as const,
        name: 'decks/roadmap.pptx',
        size: 4096,
        version: 'v1',
        presentation: {
          slideCount: 2,
          slides: [
            {
              number: 1,
              title: 'Launch Plan',
              blocks: [
                { kind: 'paragraph' as const, text: 'Ship native PPTX reader', bullet: true },
              ],
              notes: 'Mention timeline risks',
              images: [
                {
                  id: 'ppt/media/chart.png',
                  name: 'Chart',
                  alt: 'Architecture overview',
                  supported: true,
                },
                {
                  id: 'ppt/media/vector.emf',
                  name: 'vector.emf',
                  supported: false,
                },
              ],
            },
            {
              number: 2,
              title: 'Metrics',
              blocks: [
                {
                  kind: 'table' as const,
                  rows: [
                    ['Metric', 'Goal'],
                    ['Latency', '< 50ms'],
                  ],
                },
              ],
              images: [],
            },
          ],
        },
      })),
    });

    const { navigation } = renderDeck(api, { onAskAgent });

    expect(await screen.findByText('Launch Plan')).toBeDefined();
    expect(screen.getByText('Ship native PPTX reader')).toBeDefined();
    expect(screen.getByText('Mention timeline risks')).toBeDefined();
    expect(screen.getByText('< 50ms')).toBeDefined();
    expect(screen.getByAltText('Architecture overview')).toBeDefined();
    expect(screen.getByText(/Unsupported graphic \(vector\.emf\)/)).toBeDefined();

    await waitFor(() => {
      expect(navigation.store.getState().outline.headings).toEqual([
        { id: 'slide-1', level: 1, position: 0, text: 'Slide 1 · Launch Plan' },
        { id: 'slide-2', level: 1, position: 1, text: 'Slide 2 · Metrics' },
      ]);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Ask agent about slide 2' }));
    expect(onAskAgent).toHaveBeenCalledWith({
      location: { slide: 2 },
      markdown: expect.stringContaining('## Slide 2: Metrics'),
      source: { folderPath: '/project', path: 'decks/roadmap.pptx' },
    });

    // Selecting text inside Slide 1 offers the floating Ask agent popover with slide 1 location.
    const slide1Text = screen.getByText('Ship native PPTX reader').lastChild as Text;
    const range = document.createRange();
    range.selectNodeContents(slide1Text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent' }));
    expect(onAskAgent).toHaveBeenLastCalledWith({
      location: { slide: 1 },
      markdown: 'Ship native PPTX reader',
      source: { folderPath: '/project', path: 'decks/roadmap.pptx' },
    });
  });

  it('shows a clear placeholder when a presentation is encrypted or damaged', async () => {
    const api = pptxPreviewApi({
      load: vi.fn(async () => ({
        kind: 'invalid-pptx' as const,
        name: 'decks/roadmap.pptx',
        size: 1024,
        message: 'This presentation is password-protected.',
      })),
    });

    renderDeck(api);

    expect(await screen.findByText('Presentation cannot be previewed')).toBeDefined();
    expect(screen.getByText('This presentation is password-protected.')).toBeDefined();
  });
});
