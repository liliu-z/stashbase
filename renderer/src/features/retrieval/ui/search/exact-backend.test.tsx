import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { CommandList } from '@/components/ui/command-menu';
import type { ExactSearchPort } from '@/features/retrieval/application/ports';
import { retrievalQueryKeys } from '@/features/retrieval/application/queries';
import type {
  ExactSearchFile,
  ExactSearchMatch,
  ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import { exactSearchApi } from '@/test/fakes/retrieval';

import { exactSearchLane, type SearchRows } from './exact-backend';

const FOLDER = '/Library/Research';

function match(overrides: Partial<ExactSearchMatch> = {}): ExactSearchMatch {
  return { line: 12, ranges: [{ end: 9, start: 4 }], text: 'the alpha ray', ...overrides };
}

function file(overrides: Partial<ExactSearchFile> = {}): ExactSearchFile {
  return {
    id: 'file-1',
    matches: [match()],
    source: { folderPath: FOLDER, path: 'docs/plan.md' },
    totalMatches: 1,
    ...overrides,
  };
}

function result(overrides: Partial<ExactSearchResult> = {}): ExactSearchResult {
  return { files: [file()], totalMatches: 1, truncated: false, ...overrides };
}

function searchApi(answer: ExactSearchResult): ExactSearchPort {
  return exactSearchApi({ search: vi.fn(async () => answer) });
}

/** Runs the exact search lane end to end and hands back the rows it built. */
async function fetchRows(answer: ExactSearchResult, query = 'alpha') {
  const api = searchApi(answer);
  const lane = exactSearchLane(api, FOLDER, query);
  const rows = await lane.fetch(AbortSignal.abort());
  return { api, key: lane.key, rows };
}

/** Renders the rows the way the surface does, inside the list they need. */
function renderRows(rows: SearchRows, activeIndex = 0) {
  const onOpen = vi.fn();
  render(
    <CommandList
      activeIndex={activeIndex}
      aria-label="Keyword search results"
      onActiveIndexChange={vi.fn()}
    >
      {rows.render({ activeIndex, onOpen, rowId: (index) => `row-${index}` })}
    </CommandList>,
  );
  return onOpen;
}

afterEach(cleanup);

describe('exact search lane', () => {
  it('makes a query with a capital letter case-sensitive and keys the request by it', async () => {
    const lower = await fetchRows(result(), 'alpha');
    const upper = await fetchRows(result(), 'Alpha');

    expect(lower.api.search).toHaveBeenCalledWith(
      { caseSensitive: false, folderPath: FOLDER, query: 'alpha', wholeWord: false },
      expect.any(AbortSignal),
    );
    expect(upper.api.search).toHaveBeenCalledWith(
      expect.objectContaining({ caseSensitive: true }),
      expect.any(AbortSignal),
    );
    expect(lower.key).toEqual(
      retrievalQueryKeys.exact({
        caseSensitive: false,
        folderPath: FOLDER,
        query: 'alpha',
        wholeWord: false,
      }),
    );
    expect(lower.key).not.toEqual(upper.key);
  });

  it('distinguishes hidden matches from incomplete search coverage', async () => {
    const plain = await fetchRows(result());
    expect(plain.rows.note).toBeNull();

    const cut = await fetchRows(result({ totalMatches: 12_500, truncated: true }));
    expect(cut.rows.note).toBe('Showing the first results from 12,500 matches.');

    const partial = await fetchRows(result({ files: [], totalMatches: 0, truncated: true }));
    expect(partial.rows.note).toContain('Search incomplete');
  });

  it('keeps an answer about another folder away from the reader', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({ id: 'outside', source: { folderPath: '/Library/Other', path: 'stray.md' } }),
          file(),
        ],
      }),
    );
    renderRows(rows);

    expect(rows.count).toBe(1);
    expect(screen.queryByRole('group', { name: 'stray.md' })).toBeNull();
    expect(screen.getByRole('group', { name: 'plan.md 1' })).not.toBeNull();
  });

  it('skips a file the daemon named with no occurrence in it', async () => {
    const { rows } = await fetchRows(result({ files: [file({ matches: [] }), file({ id: 'b' })] }));

    expect(rows.count).toBe(1);
  });
});

describe('exact search rows', () => {
  it('groups occurrences under their file and names where each one sits', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({
            matches: [match(), match({ line: 40, text: 'another alpha line' })],
            totalMatches: 2,
          }),
        ],
      }),
    );
    renderRows(rows);

    const group = screen.getByRole('group', { name: 'plan.md 2' });
    expect(within(group).getByText('docs/')).not.toBeNull();
    expect(rows.count).toBe(2);
    expect(
      screen.getByRole('option', { name: 'plan.md, docs, Line 12, the alpha ray' }),
    ).not.toBeNull();
    expect(screen.getByRole('option', { name: /Line 40/u })).not.toBeNull();
  });

  it('falls back to a stand-in phrase for a match whose line is only whitespace', async () => {
    const { rows } = await fetchRows(
      result({
        files: [file({ matches: [match({ ranges: [{ end: 2, start: 0 }], text: '     ' })] })],
      }),
    );
    renderRows(rows);

    expect(
      screen.getByRole('option', { name: 'plan.md, docs, Line 12, Matching source' }),
    ).not.toBeNull();
  });

  it('marks the matched run inside the evidence line', async () => {
    const { rows } = await fetchRows(result());
    renderRows(rows);

    const row = screen.getByRole('option', { name: /Line 12/u });
    // A <mark> is the highlight itself; it publishes no role or label to query by.
    expect(within(row).getByText('alpha').tagName).toBe('MARK'); // dom-contract: see comment above
    expect(row.textContent).toContain('the ');
  });

  it('opens the row the reader activated and marks the active one', async () => {
    const { rows } = await fetchRows(
      result({ files: [file({ matches: [match(), match({ line: 40 })], totalMatches: 2 })] }),
    );
    const onOpen = renderRows(rows, 1);

    const second = screen.getByRole('option', { name: /Line 40/u });
    expect(second.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('option', { name: /Line 12/u }).getAttribute('aria-selected')).toBe(
      'false',
    );

    await userEvent.click(second);
    expect(onOpen).toHaveBeenCalledWith(1);
  });
});

describe('exact search navigation intents', () => {
  it('carries the source, the occurrence, and the terms the search ran with', async () => {
    const { rows } = await fetchRows(
      result({ files: [file({ matches: [match({ pdfPage: 3 })] })] }),
      'Alpha',
    );

    expect(rows.intent(0)).toEqual({
      source: { folderPath: FOLDER, path: 'docs/plan.md' },
      target: {
        caseSensitive: true,
        line: 12,
        occurrenceIndex: 0,
        pageOccurrenceIndex: 0,
        pdfPage: 3,
        query: 'Alpha',
        wholeWord: false,
      },
      type: 'open-search-source',
    });
  });

  it('tracks page-local occurrence indexes per PDF page across multi-page hits', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({
            matches: [
              match({ line: 2, pdfPage: 1, text: 'alpha on ocr cover' }),
              match({ line: 15, pdfPage: 3, text: 'alpha in toc' }),
              match({ line: 80, pdfPage: 22, text: 'alpha first body hit' }),
              match({ line: 95, pdfPage: 22, text: 'alpha second body hit' }),
            ],
            source: { folderPath: FOLDER, path: 'docs/guide.pdf' },
            totalMatches: 4,
          }),
        ],
      }),
      'alpha',
    );

    expect(rows.intent(2)?.target).toMatchObject({
      occurrenceIndex: 2,
      pageOccurrenceIndex: 0,
      pdfPage: 22,
    });
    expect(rows.intent(3)?.target).toMatchObject({
      occurrenceIndex: 3,
      pageOccurrenceIndex: 1,
      pdfPage: 22,
    });
  });

  it('shows the worksheet and A1 address and passes the same cell to the grid', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({
            matches: [match({ line: 1001, column: 65, sheet: 'Notes', text: 'Second sheet' })],
            source: { folderPath: FOLDER, path: 'data/model.xlsx' },
          }),
        ],
      }),
      'Second',
    );

    renderRows(rows);

    expect(screen.getByText('Notes · BM1001')).not.toBeNull();
    expect(rows.intent(0)).toEqual({
      source: { folderPath: FOLDER, path: 'data/model.xlsx' },
      target: {
        caseSensitive: true,
        line: 1001,
        column: 65,
        occurrenceIndex: 0,
        query: 'Second',
        sheet: 'Notes',
        wholeWord: false,
      },
      type: 'open-search-source',
    });
  });

  it('shows the slide number for PPTX matches and passes slide + pageOccurrenceIndex', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({
            matches: [
              match({ line: 12, slide: 4, text: 'Aurora roadmap first' }),
              match({ line: 18, slide: 4, text: 'Aurora roadmap second' }),
            ],
            source: { folderPath: FOLDER, path: 'decks/roadmap.pptx' },
          }),
        ],
      }),
      'Aurora',
    );

    renderRows(rows);

    expect(screen.getAllByText('Slide 4').length).toBeGreaterThan(0);
    expect(rows.intent(1)).toEqual({
      source: { folderPath: FOLDER, path: 'decks/roadmap.pptx' },
      target: {
        caseSensitive: true,
        line: 18,
        occurrenceIndex: 1,
        pageOccurrenceIndex: 1,
        query: 'Aurora',
        slide: 4,
        wholeWord: false,
      },
      type: 'open-search-source',
    });
  });

  it('shows formatted timestamp for media transcript matches and forwards timestampMs', async () => {
    const { rows } = await fetchRows(
      result({
        files: [
          file({
            matches: [
              match({
                line: 7,
                text: '[01:02:03] Alpha milestone',
                timestampMs: 3_723_000,
              }),
            ],
            source: { folderPath: FOLDER, path: 'calls/review.wav' },
          }),
        ],
      }),
      'Alpha',
    );

    renderRows(rows);

    expect(screen.getAllByText('01:02:03').length).toBeGreaterThan(0);
    expect(rows.intent(0)).toEqual({
      source: { folderPath: FOLDER, path: 'calls/review.wav' },
      target: {
        caseSensitive: true,
        line: 7,
        occurrenceIndex: 0,
        query: 'Alpha',
        timestampMs: 3_723_000,
        wholeWord: false,
      },
      type: 'open-search-source',
    });
  });

  it('has nowhere to send a row that is not there', async () => {
    const { rows } = await fetchRows(result());

    expect(rows.intent(4)).toBeNull();
    expect(rows.intent(-1)).toBeNull();
  });
});
