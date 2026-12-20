import { describe, expect, it } from 'vite-plus/test';

import { extractDroppedRegularFiles } from './dropped-files';

function makeDataTransfer(
  items: Array<{
    kind?: string;
    isDirectory?: boolean;
    file?: File | null;
  }>,
  fallbackFiles: File[] = [],
): DataTransfer {
  return {
    files: fallbackFiles,
    items: items.map((entry) => ({
      getAsFile: () => entry.file ?? null,
      kind: entry.kind ?? 'file',
      webkitGetAsEntry: () =>
        entry.isDirectory === undefined ? null : { isDirectory: entry.isDirectory },
    })),
  } as unknown as DataTransfer;
}

describe('extractDroppedRegularFiles', () => {
  it('skips directories and macOS packages while keeping regular files', () => {
    const regular = new File(['pdf'], 'paper.pdf', { type: 'application/pdf' });
    const folderHandle = new File([], 'Slides.key');
    const dataTransfer = makeDataTransfer(
      [
        { file: folderHandle, isDirectory: true },
        { file: regular, isDirectory: false },
      ],
      [folderHandle, regular],
    );

    expect(extractDroppedRegularFiles(dataTransfer)).toEqual({
      files: [regular],
      skippedDirectories: 1,
    });
  });

  it('returns empty files when only a directory is dropped instead of falling back to dataTransfer.files', () => {
    const folderHandle = new File([], 'Documents');
    const dataTransfer = makeDataTransfer(
      [{ file: folderHandle, isDirectory: true }],
      [folderHandle],
    );

    expect(extractDroppedRegularFiles(dataTransfer)).toEqual({
      files: [],
      skippedDirectories: 1,
    });
  });

  it('falls back to dataTransfer.files when items are unavailable', () => {
    const file = new File(['hi'], 'note.md');
    const dataTransfer = { files: [file], items: [] } as unknown as DataTransfer;

    expect(extractDroppedRegularFiles(dataTransfer)).toEqual({
      files: [file],
      skippedDirectories: 0,
    });
  });
});
