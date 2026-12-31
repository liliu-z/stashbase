import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import * as XLSX from 'xlsx';

import type { GenericFilePreview } from '@/features/documents/domain/generic-preview';

import { createPublishedDocumentAdapters } from './published-adapters';

function asSpreadsheet(result: GenericFilePreview) {
  if (result.kind !== 'spreadsheet') {
    throw new Error(`Expected spreadsheet preview, got ${result.kind}`);
  }
  return result.workbook;
}

function buildTestWorkbookBytes(): Uint8Array {
  const wb = XLSX.utils.book_new();
  const sheet1 = XLSX.utils.aoa_to_sheet([
    ['Time', 'Door', 'Guest', 'Access'],
    ['22:14', 'Ski Room', 'Elena Rostova', 1],
    ['22:19', 'Balcony', 'Soren Vance', { t: 'n', f: 'D2+1', v: 2 }],
  ]);
  const sheet2 = XLSX.utils.aoa_to_sheet([
    ['Summary', 'Total'],
    ['Entries', 2],
  ]);
  XLSX.utils.book_append_sheet(wb, sheet1, 'Door Log');
  XLSX.utils.book_append_sheet(wb, sheet2, 'Summary');
  return new Uint8Array(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('published spreadsheet preview', () => {
  it('parses multi-sheet .xlsx workbooks, formulas, paged slices, and workbook search', async () => {
    const bytes = buildTestWorkbookBytes();
    const fetchMock = vi.fn(async () => new Response(bytes.slice().buffer, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const adapters = createPublishedDocumentAdapters(
      '/p/demo',
      [{ path: 'evidence/ski-and-door-log.xlsx', size: bytes.byteLength }],
      '1',
    );
    const ref = { folderPath: '__published__', path: 'evidence/ski-and-door-log.xlsx' };

    const initial = asSpreadsheet(
      await adapters.genericPreview.load(ref, new AbortController().signal),
    );
    expect(initial.sheetCount).toBe(2);
    expect(initial.hasFormulas).toBe(true);
    expect(initial.sheets.map((s) => s.name)).toEqual(['Door Log', 'Summary']);
    expect(initial.sheets[0]?.rows).toEqual([
      ['Time', 'Door', 'Guest', 'Access'],
      ['22:14', 'Ski Room', 'Elena Rostova', '1'],
      ['22:19', 'Balcony', 'Soren Vance', '2'],
    ]);
    expect(initial.sheets[0]?.formulas).toEqual([{ row: 2, column: 3, formula: '=D2+1' }]);

    // Paged slice reuses cached workbook without re-fetching.
    const page = asSpreadsheet(
      await adapters.genericPreview.load(ref, new AbortController().signal, {
        sheet: 'Door Log',
        top: 1,
        left: 1,
        rows: 2,
        columns: 2,
      }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(page.sheets).toHaveLength(1);
    expect(page.sheets[0]?.firstRow).toBe(1);
    expect(page.sheets[0]?.firstColumn).toBe(1);
    expect(page.sheets[0]?.rows).toEqual([
      ['Ski Room', 'Elena Rostova'],
      ['Balcony', 'Soren Vance'],
    ]);

    // Full-workbook search finds matches across sheets.
    const search = asSpreadsheet(
      await adapters.genericPreview.load(ref, new AbortController().signal, {
        query: 'entries',
        caseSensitive: false,
        wholeWord: false,
      }),
    );
    expect(search.matches).toEqual([{ sheet: 'Summary', row: 1, column: 0 }]);
  });

  it('returns invalid-spreadsheet for corrupted .xlsx bytes', async () => {
    const corrupt = new TextEncoder().encode('not-a-valid-zip-workbook');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(corrupt.buffer, { status: 200 })),
    );

    const adapters = createPublishedDocumentAdapters(
      '/p/demo',
      [{ path: 'broken.xlsx', size: corrupt.byteLength }],
      '1',
    );
    const result = await adapters.genericPreview.load(
      { folderPath: '__published__', path: 'broken.xlsx' },
      new AbortController().signal,
    );
    expect(result.kind).toBe('invalid-spreadsheet');
  });

  it('explains that transcription requires downloading the StashBase desktop app', async () => {
    const adapters = createPublishedDocumentAdapters(
      '/p/demo',
      [{ path: 'assets/voicemail.mp3', size: 1024 }],
      '1',
    );
    const state = await adapters.mediaTranscript.load(
      { folderPath: '__published__', path: 'assets/voicemail.mp3' },
      new AbortController().signal,
    );
    expect(state.status).toBe('unsupported');
    expect(state.error).toMatch(/desktop app/i);
  });
});
