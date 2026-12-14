import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { ExactSearchPort, IndexDecisionPort } from '@/features/retrieval/application/ports';
import { refreshFolderSearch } from '@/features/retrieval/application/queries';
import type {
  ExactSearchFile,
  SearchNavigationIntent,
  ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import type { PreparationCounts } from '@/features/retrieval/domain/search-notices';
import { expectFocused, expectNotFocused } from '@/test/dom';
import { exactSearchApi, indexDecisionApi } from '@/test/fakes/retrieval';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { ProjectSearch, type ProjectSearchProps } from './project-search';

const noPreparation: PreparationCounts = { cancelled: 0, failed: 0, pending: 0 };

const resultFile: ExactSearchFile = {
  id: '/project/archive\u0000notes/answer.md',
  matches: [
    {
      line: 7,
      ranges: [{ end: 10, start: 4 }],
      text: 'The answer is preserved here.',
    },
  ],
  source: { folderPath: '/project/research', path: 'notes/answer.md' },
  totalMatches: 2,
};

const result: ExactSearchResult = {
  files: [resultFile],
  totalMatches: 2,
  truncated: true,
};

afterEach(cleanup);

interface RenderOptions {
  files?: ProjectSearchProps['files'];
  indexWarning?: string;
  decisions?: IndexDecisionPort;
  onNavigate?: ProjectSearchProps['onNavigate'];
  preparation?: PreparationCounts;
  readyCount?: number;
}

function renderSearch(api: ExactSearchPort, options: RenderOptions = {}) {
  const queryClient = createTestQueryClient();
  const QueryWrapper = queryWrapper(queryClient);
  const onNavigate = options.onNavigate ?? vi.fn(async (_intent: SearchNavigationIntent) => true);
  const decisions = options.decisions ?? indexDecisionApi();
  const element = (focusRevision: number) => (
    <QueryWrapper>
      <ProjectSearch
        active
        activeFolderPath="/project/research"
        decisionApi={decisions}
        exactApi={api}
        {...(options.files ? { files: options.files } : {})}
        focusRevision={focusRevision}
        indexWarning={options.indexWarning ?? null}
        onNavigate={onNavigate}
        preparation={options.preparation ?? noPreparation}
        readyCount={options.readyCount ?? 5}
      />
    </QueryWrapper>
  );
  const rendered = render(element(0));
  return { ...rendered, decisions, element, onNavigate, queryClient };
}

describe('Library Search', () => {
  it('searches only the active workspace and presents occurrence evidence', async () => {
    const api = exactSearchApi({ search: vi.fn(async () => result) });
    const rendered = renderSearch(api);
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });

    await userEvent.setup().type(input, 'answer');

    const option = await screen.findByRole('option', {
      name: /answer\.md, notes, Line 7, The answer is preserved here\./u,
    });
    expect(api.search).toHaveBeenCalledWith(
      {
        caseSensitive: false,
        folderPath: '/project/research',
        query: 'answer',
        wholeWord: false,
      },
      expect.any(AbortSignal),
    );
    expect(within(option).getByRole('mark').textContent).toBe('answer');
    expect(screen.getByText('notes/')).not.toBeNull();
    expect(screen.getByText('2')).not.toBeNull();
    expect(screen.getByText(/Showing the first results from 2 matches/u)).not.toBeNull();

    await userEvent.setup().keyboard('{Enter}');
    await waitFor(() =>
      expect(rendered.onNavigate).toHaveBeenCalledWith({
        source: { folderPath: '/project/research', path: 'notes/answer.md' },
        target: {
          caseSensitive: false,
          line: 7,
          occurrenceIndex: 0,
          query: 'answer',
          wholeWord: false,
        },
        type: 'open-search-source',
      }),
    );
  });

  it('does not surface a result returned outside the selected workspace', async () => {
    const api = exactSearchApi({
      search: vi.fn(async () => ({
        ...result,
        files: [
          {
            ...resultFile,
            id: '/project/archive\u0000notes/answer.md',
            source: { folderPath: '/project/archive', path: 'notes/answer.md' },
          },
        ],
      })),
    });
    renderSearch(api);

    await userEvent
      .setup()
      .type(screen.getByRole('combobox', { name: 'Search current workspace' }), 'answer');

    expect(await screen.findByText('No exact matches.')).not.toBeNull();
    expect(screen.queryByRole('option', { name: /answer\.md/u })).toBeNull();
  });

  it('opens the keyboard-selected occurrence rather than only its file', async () => {
    const repeated: ExactSearchResult = {
      files: [
        {
          ...resultFile,
          matches: [
            {
              line: 7,
              ranges: [
                { end: 10, start: 4 },
                { end: 24, start: 18 },
              ],
              text: 'The answer keeps answer.',
            },
          ],
        },
      ],
      totalMatches: 2,
      truncated: false,
    };
    const api = exactSearchApi({ search: vi.fn(async () => repeated) });
    const rendered = renderSearch(api);
    const user = userEvent.setup();

    await user.type(screen.getByRole('combobox', { name: 'Search current workspace' }), 'answer');
    await screen.findAllByRole('option', { name: /answer\.md/u });
    await user.keyboard('{ArrowDown}{Enter}');

    await waitFor(() =>
      expect(rendered.onNavigate).toHaveBeenCalledWith(
        expect.objectContaining({
          target: expect.objectContaining({ occurrenceIndex: 1 }),
        }),
      ),
    );
  });

  it('passes page-local PDF coordinates when opening a multi-page PDF match', async () => {
    const pdfResult: ExactSearchResult = {
      files: [
        {
          id: '/project/research\u0000papers/guide.pdf',
          matches: [
            { line: 4, pdfPage: 1, ranges: [{ end: 13, start: 0 }], text: 'complete viva bank' },
            { line: 18, pdfPage: 3, ranges: [{ end: 13, start: 0 }], text: 'complete viva toc' },
            {
              line: 84,
              pdfPage: 22,
              ranges: [{ end: 13, start: 0 }],
              text: 'complete viva body 1',
            },
            {
              line: 96,
              pdfPage: 22,
              ranges: [{ end: 13, start: 0 }],
              text: 'complete viva body 2',
            },
          ],
          source: { folderPath: '/project/research', path: 'papers/guide.pdf' },
          totalMatches: 4,
        },
      ],
      totalMatches: 4,
      truncated: false,
    };
    const api = exactSearchApi({ search: vi.fn(async () => pdfResult) });
    const rendered = renderSearch(api);
    const user = userEvent.setup();

    await user.type(
      screen.getByRole('combobox', { name: 'Search current workspace' }),
      'complete viva',
    );
    await screen.findAllByRole('option', { name: /guide\.pdf/u });
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{Enter}');

    await waitFor(() =>
      expect(rendered.onNavigate).toHaveBeenCalledWith(
        expect.objectContaining({
          source: { folderPath: '/project/research', path: 'papers/guide.pdf' },
          target: expect.objectContaining({
            occurrenceIndex: 3,
            pageOccurrenceIndex: 1,
            pdfPage: 22,
          }),
        }),
      ),
    );
  });

  it('focuses the query again whenever the search command revision changes', async () => {
    const api = exactSearchApi({ search: vi.fn(async () => result) });
    const rendered = renderSearch(api);
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });
    const elsewhere = rendered.baseElement.ownerDocument.createElement('button');
    rendered.baseElement.append(elsewhere);
    elsewhere.focus();
    expectNotFocused(input);

    rendered.rerender(rendered.element(1));

    await waitFor(() => expectFocused(input));
  });

  it('cancels an obsolete request as soon as the query changes', async () => {
    let firstSignal: AbortSignal | undefined;
    const api = exactSearchApi({
      search: vi.fn((_request, signal) => {
        firstSignal ??= signal;
        return new Promise<ExactSearchResult>(() => undefined);
      }),
    });
    renderSearch(api);
    const user = userEvent.setup();
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });

    await user.type(input, 'alpha');
    await waitFor(() => expect(api.search).toHaveBeenCalledOnce());
    await user.type(input, ' beta');

    await waitFor(() => expect(firstSignal?.aborted).toBe(true));
  });

  it('is keyword search alone, with no mode to switch to and no setup to offer', async () => {
    const exactApi = exactSearchApi({ search: vi.fn(async () => result) });
    renderSearch(exactApi);
    const user = userEvent.setup();

    // No tab strip at all: a single mode needs no chooser.
    expect(screen.queryByRole('tab', { name: 'By meaning' })).toBeNull();
    expect(screen.queryByRole('tablist', { name: 'Search mode' })).toBeNull();
    expect(screen.queryByRole('button', { name: /search by meaning/iu })).toBeNull();

    await user.type(screen.getByRole('combobox', { name: 'Search current workspace' }), 'answers');
    expect(await screen.findByRole('option', { name: /answer\.md/u })).not.toBeNull();
  });

  it('surfaces the index warning with retry and dismiss', async () => {
    const exactApi = exactSearchApi({ search: vi.fn(async () => result) });
    const rendered = renderSearch(exactApi, { indexWarning: 'daemon restarted' });

    expect(screen.getByText('Search may be incomplete: daemon restarted')).not.toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(rendered.decisions.dismissWarning).toHaveBeenCalledWith(
        '/project/research',
        expect.any(AbortSignal),
      ),
    );
  });

  it('names a skipped folder while keyword search remains usable', async () => {
    const exactApi = exactSearchApi({ search: vi.fn(async () => result) });
    const warning = 'Library: Directory could not be read (EACCES). Existing index retained.';
    const rendered = renderSearch(exactApi, { indexWarning: warning });
    const user = userEvent.setup();

    expect(screen.getByRole('alert').textContent).toContain(warning);
    await user.type(screen.getByRole('combobox', { name: 'Search current workspace' }), 'answer');
    await waitFor(() => expect(screen.getByText('answer.md')).not.toBeNull());
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() =>
      expect(rendered.decisions.resync).toHaveBeenCalledWith(
        '/project/research',
        expect.any(AbortSignal),
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(rendered.decisions.dismissWarning).toHaveBeenCalledWith(
        '/project/research',
        expect.any(AbortSignal),
      ),
    );
  });

  it('finds matching filenames even when file contents have zero keyword hits', async () => {
    const exactApi = exactSearchApi({
      search: vi.fn(async () => ({ files: [], totalMatches: 0, truncated: false })),
    });
    const rendered = renderSearch(exactApi, {
      files: [
        { folderPath: '/project/research', path: '开题报告.md' },
        { folderPath: '/project/research', path: 'refs/开题报告参考资料.pdf' },
        { folderPath: '/project/other', path: '开题报告-other.md' },
      ],
    });
    const user = userEvent.setup();
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });

    await user.type(input, '开题报告');
    expect(await screen.findByRole('option', { name: '开题报告.md' })).not.toBeNull();
    expect(screen.getByRole('option', { name: '开题报告参考资料.pdf, refs' })).not.toBeNull();
    expect(screen.queryByRole('option', { name: /开题报告-other/u })).toBeNull();
    await waitFor(() => expect(exactApi.search).toHaveBeenCalled());
    expect(screen.queryByText('No exact matches.')).toBeNull();

    await user.keyboard('{Enter}');
    await waitFor(() =>
      expect(rendered.onNavigate).toHaveBeenCalledWith({
        source: { folderPath: '/project/research', path: '开题报告.md' },
        type: 'open-search-file',
      }),
    );
  });

  it('shows Files and Content groups together with continuous keyboard navigation', async () => {
    const exactApi = exactSearchApi({ search: vi.fn(async () => result) });
    const rendered = renderSearch(exactApi, {
      files: [{ folderPath: '/project/research', path: 'notes/answer.md' }],
    });
    const user = userEvent.setup();
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });

    await user.type(input, 'answer');
    expect(await screen.findByRole('group', { name: /Files/u })).not.toBeNull();
    expect(await screen.findByRole('group', { name: /Content/u })).not.toBeNull();

    await user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() =>
      expect(rendered.onNavigate).toHaveBeenCalledWith({
        source: { folderPath: '/project/research', path: 'notes/answer.md' },
        target: {
          caseSensitive: false,
          line: 7,
          occurrenceIndex: 0,
          query: 'answer',
          wholeWord: false,
        },
        type: 'open-search-source',
      }),
    );
  });

  it('keeps fixed-query results consistent across edit, rename, and delete without retyping', async () => {
    const folderPath = '/project/research';
    const disk = new Map<string, string>([
      ['qa-search.md', 'External Analyst Brief — initial line'],
    ]);
    const exactApi = exactSearchApi({
      search: vi.fn(async (request) => {
        const files: ExactSearchFile[] = [];
        for (const [path, content] of disk.entries()) {
          const index = content.indexOf(request.query);
          if (index === -1) continue;
          files.push({
            id: `${folderPath}\u0000${path}`,
            matches: [
              {
                line: 1,
                ranges: [{ end: index + request.query.length, start: index }],
                text: content,
              },
            ],
            source: { folderPath, path },
            totalMatches: 1,
          });
        }
        return { files, totalMatches: files.length, truncated: false };
      }),
    });
    const onNavigate = vi.fn(async (intent: SearchNavigationIntent) =>
      disk.has(intent.source.path),
    );
    const queryClient = createTestQueryClient();
    const QueryWrapper = queryWrapper(queryClient);
    const renderView = (active: boolean) => (
      <QueryWrapper>
        <ProjectSearch
          active={active}
          activeFolderPath={folderPath}
          decisionApi={indexDecisionApi()}
          delayMs={1}
          exactApi={exactApi}
          files={[...disk.keys()].map((path) => ({ folderPath, path }))}
          focusRevision={0}
          indexWarning={null}
          onNavigate={onNavigate}
          preparation={noPreparation}
          readyCount={disk.size}
        />
      </QueryWrapper>
    );

    const rendered = render(renderView(true));
    const user = userEvent.setup();
    const input = screen.getByRole('combobox', { name: 'Search current workspace' });

    await user.type(input, 'External Analyst Brief');
    const initialHit = await screen.findByRole('option', {
      name: /qa-search\.md, Line 1, External Analyst Brief — initial line/u,
    });
    await user.click(initialHit);
    await waitFor(() =>
      expect(onNavigate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          source: { folderPath, path: 'qa-search.md' },
        }),
      ),
    );
    expect(screen.queryByText(/Could not open this source/u)).toBeNull();

    // 1. Edit & save while Search stays open on the same query.
    disk.set('qa-search.md', 'External Analyst Brief — edited line');
    await act(async () => {
      await refreshFolderSearch(queryClient, folderPath);
    });
    expect(
      await screen.findByRole('option', {
        name: /qa-search\.md, Line 1, External Analyst Brief — edited line/u,
      }),
    ).not.toBeNull();

    // 2. Switch to Files (Search hidden), rename file, invalidate, and return to Search.
    rendered.rerender(renderView(false));
    const searchCallsWhileHidden = vi.mocked(exactApi.search).mock.calls.length;
    disk.delete('qa-search.md');
    disk.set('qa-renamed.md', 'External Analyst Brief — edited line');
    await act(async () => {
      await refreshFolderSearch(queryClient, folderPath);
    });
    expect(vi.mocked(exactApi.search).mock.calls.length).toBe(searchCallsWhileHidden);

    rendered.rerender(renderView(true));
    const renamedHit = await screen.findByRole('option', {
      name: /qa-renamed\.md, Line 1, External Analyst Brief — edited line/u,
    });
    expect(screen.queryByRole('option', { name: /qa-search\.md/u })).toBeNull();
    await user.click(renamedHit);
    await waitFor(() =>
      expect(onNavigate).toHaveBeenLastCalledWith(
        expect.objectContaining({ source: { folderPath, path: 'qa-renamed.md' } }),
      ),
    );

    // 3. Delete file after a failed stale click: switching back clears both hit and error.
    disk.delete('qa-renamed.md');
    await user.click(renamedHit);
    expect(
      await screen.findByText(
        'Could not open this source. Your current document remains available.',
      ),
    ).not.toBeNull();

    rendered.rerender(renderView(false));
    await act(async () => {
      await refreshFolderSearch(queryClient, folderPath);
    });
    rendered.rerender(renderView(true));

    expect(await screen.findByText('No exact matches.')).not.toBeNull();
    expect(screen.queryByRole('option', { name: /qa-renamed\.md/u })).toBeNull();
    expect(screen.queryByText(/Could not open this source/u)).toBeNull();
  });
});
