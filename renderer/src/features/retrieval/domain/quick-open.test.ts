import { describe, expect, it } from 'vite-plus/test';

import {
  quickOpenNavigationIntent,
  rankQuickOpenSources,
  retrievalAccessFor,
  type QuickOpenSource,
} from './quick-open';

const sources: QuickOpenSource[] = [
  {
    action: 'open',
    retrievalAccess: 'included',
    source: { folderPath: '/project/notes', path: 'projects/other.md' },
  },
  {
    action: 'open',
    retrievalAccess: 'included',
    source: { folderPath: '/project/notes', path: 'archive/project-notes.md' },
  },
  {
    action: 'open',
    retrievalAccess: 'excluded',
    source: { folderPath: '/project/notes', path: 'one/report.bin' },
  },
  {
    action: 'reveal',
    retrievalAccess: 'excluded',
    source: { folderPath: '/project/notes', path: 'two/report.bin' },
  },
];

describe('Quick Open ranking', () => {
  it('shows every scoped source in stable basename and path order without a query', () => {
    expect(rankQuickOpenSources(sources, '').map((item) => item.source.path)).toEqual([
      'projects/other.md',
      'archive/project-notes.md',
      'one/report.bin',
      'two/report.bin',
    ]);
  });

  it('ranks basename matches before relative-path-only matches', () => {
    expect(rankQuickOpenSources(sources, 'pro').map((item) => item.source.path)).toEqual([
      'archive/project-notes.md',
      'projects/other.md',
    ]);
  });

  it('keeps duplicate basenames distinguishable through their parent paths', () => {
    expect(
      rankQuickOpenSources(sources, 'report').map(({ basename, parentPath }) => ({
        basename,
        parentPath,
      })),
    ).toEqual([
      { basename: 'report.bin', parentPath: 'one' },
      { basename: 'report.bin', parentPath: 'two' },
    ]);
  });

  it('emits an explicit app-resolved intent for open and reveal actions', () => {
    const [openable, revealable] = rankQuickOpenSources(sources, 'report');
    if (!openable || !revealable) throw new Error('Expected both report sources to rank.');

    expect(quickOpenNavigationIntent(openable)).toEqual({
      type: 'open-source',
      source: { folderPath: '/project/notes', path: 'one/report.bin' },
    });
    expect(quickOpenNavigationIntent(revealable)).toEqual({
      type: 'reveal-source',
      source: { folderPath: '/project/notes', path: 'two/report.bin' },
    });
  });

  it('marks workbooks, delimited tables, and non-binary generic text files as searchable while keeping binaries, images, and lock files excluded', () => {
    expect(retrievalAccessFor('generic', 'tables/model.xlsx')).toBe('included');
    expect(retrievalAccessFor('generic', 'tables/spareparts.ods')).toBe('included');
    expect(retrievalAccessFor('csv', 'tables/clients.csv')).toBe('included');
    expect(retrievalAccessFor('csv', 'tables/rates.tsv')).toBe('included');
    expect(retrievalAccessFor('generic', 'src/index.ts')).toBe('included');
    expect(retrievalAccessFor('generic', 'circuits/Buckconvertv2.kicad_sch')).toBe('included');
    expect(retrievalAccessFor('generic', 'tables/~$model.xlsx')).toBe('excluded');
    expect(retrievalAccessFor('generic', 'archives/build.zip')).toBe('excluded');
    expect(retrievalAccessFor('generic', 'legacy/old.doc')).toBe('excluded');
    expect(retrievalAccessFor('image', 'photos/whiteboard.png')).toBe('excluded');
    expect(retrievalAccessFor('audio', 'clips/interview.mp3')).toBe('included');
  });
});
