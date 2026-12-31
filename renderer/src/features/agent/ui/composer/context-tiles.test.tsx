import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { AgentContextItem, ContextValidation } from '@/features/agent/domain/context';
import { expectNoA11yViolations } from '@/test/axe';

import { DraftSourceTiles, isVisualSource, SentContextTiles } from './context-tiles';
import { SourceImageLoader } from './source-image-preview';

afterEach(cleanup);

type SourceItem = Extract<AgentContextItem, { kind: 'source' }>;

function sourceItem(path: string, format: 'image' | 'md' | 'pdf'): SourceItem {
  return { boundVersion: null, format, kind: 'source', source: { folderPath: '/lib', path } };
}

function validation(item: AgentContextItem, overrides: Partial<ContextValidation> = {}) {
  return {
    item,
    key: `source:/lib/${item.kind === 'source' ? item.source.path : ''}`,
    reason: null,
    status: 'ready' as const,
    ...overrides,
  };
}

describe('bound context tiles', () => {
  it('gives a square tile only to a source with something to look at', () => {
    expect(isVisualSource(sourceItem('chart.png', 'image'))).toBe(true);
    expect(isVisualSource(sourceItem('paper.pdf', 'pdf'))).toBe(true);
    expect(isVisualSource(sourceItem('notes.md', 'md'))).toBe(false);
  });

  it('names each draft tile and removes the one whose badge is pressed', async () => {
    const onRemove = vi.fn();
    render(
      <DraftSourceTiles
        onRemove={onRemove}
        size={80}
        validations={[validation(sourceItem('chart.png', 'image'))]}
      />,
    );

    expect(screen.getByRole('img', { name: 'chart.png' })).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove chart.png' }));
    expect(onRemove).toHaveBeenCalledWith(sourceItem('chart.png', 'image'));
  });

  it('shows an external file as a document chip rather than an image tile', async () => {
    const onRemove = vi.fn();
    const external: SourceItem = {
      boundVersion: null,
      format: 'image',
      kind: 'source',
      source: {
        folderPath: 'external:grant-token-abcdefghijklmn',
        path: '/Users/reader/header-wave.png',
      },
    };
    render(<DraftSourceTiles onRemove={onRemove} size={80} validations={[validation(external)]} />);

    expect(screen.queryByRole('img', { name: 'header-wave.png' })).toBeNull();
    expect(screen.getByText('header-wave.png')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Remove header-wave.png' }));
    expect(onRemove).toHaveBeenCalledWith(external);
  });

  it('draws each source the same way in the draft and in the sent turn', () => {
    const external: SourceItem = {
      boundVersion: null,
      format: 'image',
      kind: 'source',
      source: {
        folderPath: 'external:grant-token-abcdefghijklmn',
        path: '/Users/reader/header-wave.png',
      },
    };
    const items = [sourceItem('chart.png', 'image'), sourceItem('notes.md', 'md'), external];
    const tiles = (container: HTMLElement) =>
      items.map(
        (item) => within(container).queryByRole('img', { name: item.source.path }) !== null,
      );

    const draft = render(
      <DraftSourceTiles
        onRemove={vi.fn()}
        size={80}
        validations={items.map((item) => validation(item))}
      />,
    );
    const drafted = tiles(draft.container);
    draft.unmount();
    const sent = render(<SentContextTiles items={items} />);

    expect(drafted).toEqual([true, false, false]);
    expect(tiles(sent.container)).toEqual(drafted);
  });

  it('states a non-ready source as a word and offers reprocessing only when it failed', async () => {
    const onReprocess = vi.fn();
    const { rerender } = render(
      <DraftSourceTiles
        onRemove={vi.fn()}
        onReprocess={onReprocess}
        size={80}
        validations={[
          validation(sourceItem('paper.pdf', 'pdf'), {
            reason: 'Searchable text is still being prepared.',
            status: 'preparing',
          }),
        ]}
      />,
    );
    expect(screen.getByText('Preparing')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Reprocess' })).toBeNull();

    rerender(
      <DraftSourceTiles
        onRemove={vi.fn()}
        onReprocess={onReprocess}
        size={80}
        validations={[
          validation(sourceItem('paper.pdf', 'pdf'), {
            reason: 'Preparation failed; the agent gets the source only.',
            status: 'failed',
          }),
        ]}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Reprocess' }));
    expect(onReprocess).toHaveBeenCalledWith({ folderPath: '/lib', path: 'paper.pdf' });
  });

  it('shows a sent turn as tiles for visual sources and chips for the rest', async () => {
    const { container } = render(
      <SentContextTiles
        items={[
          sourceItem('chart.png', 'image'),
          sourceItem('notes.md', 'md'),
          { kind: 'transient', name: 'pasted.png', path: '/tmp/pasted.png' },
        ]}
      />,
    );

    const group = screen.getByRole('group', { name: 'Sent attachments' });
    expect(within(group).getByRole('img', { name: 'chart.png' })).not.toBeNull();
    expect(within(group).getByText('notes.md')).not.toBeNull();
    expect(within(group).getByRole('img', { name: 'pasted.png' })).not.toBeNull();
    await expectNoA11yViolations(container);
  });

  it('opens a passage chip on the words, not on their Markdown marker', () => {
    render(
      <SentContextTiles
        items={[
          {
            kind: 'passage',
            quote: '1. First. No resume? Your LinkedIn profile works too.',
            source: { folderPath: '/lib', path: 'README.md' },
          },
        ]}
      />,
    );

    expect(screen.getByText(/^First\. No resume\?/u)).not.toBeNull();
    expect(screen.queryByText(/^1\. /u)).toBeNull();
  });

  it('renders nothing for a turn that carried no context', () => {
    const { container } = render(<SentContextTiles items={[]} />);
    expect(container.firstChild).toBeNull();
  });
});

it('locates draft and sent passages without triggering their remove action', async () => {
  const item: AgentContextItem = {
    kind: 'passage',
    quote: '**Selected words**',
    source: { folderPath: '/project', path: 'essay.md' },
  };
  const onOpenSource = vi.fn();
  const onRemove = vi.fn();
  const view = render(
    <DraftSourceTiles
      validations={[validation(item)]}
      size={80}
      onRemove={onRemove}
      onOpenSource={onOpenSource}
    />,
  );
  await userEvent.click(screen.getByRole('button', { name: /^Locate passage in essay.md/ }));
  expect(onOpenSource).toHaveBeenLastCalledWith(item.source, item.quote, 'markdown');
  expect(onRemove).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole('button', { name: 'Remove essay.md' }));
  expect(onRemove).toHaveBeenCalledWith(item);
  expect(onOpenSource).toHaveBeenCalledTimes(1);
  view.rerender(<SentContextTiles items={[item]} onOpenSource={onOpenSource} />);
  await userEvent.click(screen.getByRole('button', { name: /^Locate passage in essay.md/ }));
  expect(onOpenSource).toHaveBeenCalledTimes(2);
  await expectNoA11yViolations(view.container);
});

it('opens a table passage at its file, since only Markdown can locate a quote', async () => {
  const item: AgentContextItem = {
    kind: 'passage',
    quote: '| Region | Total |\n| --- | --- |\n| North | 12 |',
    source: { folderPath: '/project', path: 'sales.csv' },
  };
  const onOpenSource = vi.fn();
  render(<SentContextTiles items={[item]} onOpenSource={onOpenSource} />);
  expect(screen.queryByRole('button', { name: /^Locate passage/ })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: /^Open sales.csv/ }));
  expect(onOpenSource).toHaveBeenCalledWith(item.source, null);
});

it('displays PDF, DOCX, and PPTX location badges on passage chips and locates them on click', async () => {
  const pdfItem: AgentContextItem = {
    kind: 'passage',
    location: { pdfPage: 4, pdfPageEnd: 5 },
    quote: 'Revenue grew 18% year-over-year.\nSecond line.',
    source: { folderPath: '/project', path: 'annual-report.pdf' },
  };
  const docxItem: AgentContextItem = {
    kind: 'passage',
    location: { section: 'Indemnification' },
    quote: 'Each party shall indemnify the other.',
    source: { folderPath: '/project', path: 'msa.docx' },
  };
  const pptxItem: AgentContextItem = {
    kind: 'passage',
    location: { slide: 3 },
    quote: '## Slide 3: Goals\n\nShip Q3 milestone',
    source: { folderPath: '/project', path: 'roadmap.pptx' },
  };
  const onOpenSource = vi.fn();
  const { container } = render(
    <SentContextTiles items={[pdfItem, docxItem, pptxItem]} onOpenSource={onOpenSource} />,
  );

  expect(screen.getByText('p.4–5')).not.toBeNull();
  expect(screen.getByText('Indemnification')).not.toBeNull();
  expect(screen.getByText('Slide 3')).not.toBeNull();

  await userEvent.click(
    screen.getByRole('button', { name: /^Locate passage in annual-report.pdf \(p\.4–5\)/ }),
  );
  expect(onOpenSource).toHaveBeenLastCalledWith(
    pdfItem.source,
    'Revenue grew 18% year-over-year.',
    undefined,
    { pdfPage: 4, pdfPageEnd: 5 },
  );

  await userEvent.click(
    screen.getByRole('button', { name: /^Locate passage in msa.docx \(Indemnification\)/ }),
  );
  expect(onOpenSource).toHaveBeenLastCalledWith(
    docxItem.source,
    'Each party shall indemnify the other.',
    undefined,
    { section: 'Indemnification' },
  );

  await userEvent.click(
    screen.getByRole('button', { name: /^Locate passage in roadmap.pptx \(Slide 3\)/ }),
  );
  expect(onOpenSource).toHaveBeenLastCalledWith(pptxItem.source, 'Slide 3: Goals', undefined, {
    slide: 3,
  });
  await expectNoA11yViolations(container);
});

it('opens a history image and keeps its filename if the preview becomes unavailable', async () => {
  const item: AgentContextItem = {
    kind: 'transient',
    name: 'expired.png',
    path: '/tmp/expired.png',
    previewUrl: '/api/agent/attachment-preview?path=expired',
  };
  const view = render(<SentContextTiles items={[item]} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Preview expired.png' }));
  const preview = await screen.findByRole('dialog', { name: /expired\.png/ });
  const fullImage = within(preview).getByRole('img');
  expect(fullImage.getAttribute('src')).toBe(item.previewUrl);
  await waitFor(() => expect(preview).toBe(document.activeElement));
  fireEvent.error(fullImage);
  expect(within(preview).getByRole('status').textContent).toBe('Preview unavailable');
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.error(screen.getByRole('img', { name: item.name }));
  expect(screen.getByRole('img', { name: item.name }).tagName).toBe('DIV');
  expect(screen.getByText(item.name)).not.toBeNull();
  expect(screen.getByText('Preview unavailable')).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Preview expired.png' })).toBeNull();
  view.rerender(<SentContextTiles items={[{ ...item }]} />);
  expect(screen.getByRole('img', { name: item.name }).tagName).toBe('DIV');
  view.rerender(<SentContextTiles items={[{ ...item, previewUrl: undefined }]} />);
  expect(screen.getByText('Preview unavailable')).not.toBeNull();
  view.rerender(<SentContextTiles items={[{ ...item, previewUrl: '/new-preview' }]} />);
  expect(screen.getByRole('img', { name: item.name }).getAttribute('src')).toBe('/new-preview');
});

it.each(['gif', 'avif'])('labels an expired %s attachment as unavailable', (extension) => {
  const name = `animation.${extension}`;
  render(<SentContextTiles items={[{ kind: 'transient', name, path: `/tmp/${name}` }]} />);
  expect(screen.getByText(name)).not.toBeNull();
  expect(screen.getByText('Preview unavailable')).not.toBeNull();
  expect(screen.queryByRole('button', { name: `Preview ${name}` })).toBeNull();
});

it('opens scoped image references from the draft and sent attachment tiles', async () => {
  const item = sourceItem('assets/cover.png', 'image');
  const url = '/asset/project/assets/cover.png';
  const load = vi.fn(async () => url);
  const user = userEvent.setup();
  const view = render(
    <SourceImageLoader.Provider value={load}>
      <DraftSourceTiles validations={[validation(item)]} onRemove={vi.fn()} size={64} />
    </SourceImageLoader.Provider>,
  );
  expect(load).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Preview cover.png' }));
  expect(
    (
      await within(screen.getByRole('dialog')).findByRole('img', { name: 'cover.png' })
    ).getAttribute('src'),
  ).toBe(url);
  expect(load).toHaveBeenCalledWith(item.source, expect.any(AbortSignal));
  await user.click(screen.getByRole('button', { name: 'Close' }));

  view.rerender(
    <SourceImageLoader.Provider value={load}>
      <SentContextTiles items={[item]} />
    </SourceImageLoader.Provider>,
  );
  await user.click(screen.getByRole('button', { name: 'Preview cover.png' }));
  expect(
    (
      await within(screen.getByRole('dialog')).findByRole('img', { name: 'cover.png' })
    ).getAttribute('src'),
  ).toBe(url);
  expect(load).toHaveBeenCalledTimes(2);
});

it('leaves unavailable and unsupported source images as named attachments', () => {
  const outside = {
    ...sourceItem('cover.png', 'image'),
    source: { folderPath: '/other', path: 'cover.png' },
  };
  const unsupported: SourceItem = { ...sourceItem('animated.avif', 'image'), format: 'generic' };
  const load = vi.fn();
  render(
    <SourceImageLoader.Provider value={load}>
      <DraftSourceTiles
        onRemove={vi.fn()}
        size={64}
        validations={[
          validation(outside, {
            reason: 'This file belongs to a different project.',
            status: 'stale',
          }),
          validation(unsupported),
        ]}
      />
    </SourceImageLoader.Provider>,
  );
  expect(screen.getByText('cover.png')).not.toBeNull();
  expect(screen.getByText('animated.avif')).not.toBeNull();
  expect(screen.queryByRole('button', { name: /^Preview/ })).toBeNull();
  expect(load).not.toHaveBeenCalled();
});

it('keeps the remove badge visible on stale tiles so unavailable uploads can be cleared', async () => {
  const onRemove = vi.fn();
  const staleUpload: AgentContextItem = {
    kind: 'transient',
    name: 'expired.png',
    path: '/tmp/expired.png',
  };
  const readyPdf = sourceItem('report.pdf', 'pdf');
  render(
    <DraftSourceTiles
      onRemove={onRemove}
      size={80}
      validations={[
        validation(staleUpload, {
          reason: 'Attachment unavailable. Reattach it or remove it before sending.',
          status: 'stale',
        }),
        validation(readyPdf),
      ]}
    />,
  );
  const staleRemove = screen.getByRole('button', { name: 'Remove expired.png' });
  const readyRemove = screen.getByRole('button', { name: 'Remove report.pdf' });
  expect(staleRemove.getAttribute('data-always-visible')).toBe('true');
  expect(readyRemove.getAttribute('data-always-visible')).toBeNull();
  await userEvent.click(staleRemove);
  expect(onRemove).toHaveBeenCalledWith(staleUpload);
});
