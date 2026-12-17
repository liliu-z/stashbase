import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type { UploadPort, UploadResult } from '@/features/workspace/application/ports';
import { createWorkspaceRuntime } from '@/features/workspace/application/runtime';
import { fireDrag } from '@/test/dom';
import { filesApi, listing, listingFile, workspaceRuntimeOptions } from '@/test/fakes/workspace';
import { withQueryClient } from '@/test/query';

import { FileImport } from './file-import';
import { FileTree } from './file-tree';

afterEach(cleanup);

it('offers import in the tree menu and shows progress only while importing', async () => {
  const runtime = createWorkspaceRuntime(workspaceRuntimeOptions());
  let finish!: (result: UploadResult) => void;
  const upload = vi.fn<UploadPort['upload']>(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const { client } = withQueryClient(
    <FileImport api={{ upload }} runtime={runtime}>
      {(importFiles) => (
        <FileTree
          api={filesApi({
            load: vi.fn(async () => listing([listingFile({ path: 'existing.md' })])),
          })}
          importFiles={importFiles}
          revealLabel="Show in file manager"
          runtime={runtime}
        />
      )}
    </FileImport>,
  );
  await screen.findByRole('treeitem', { name: 'existing.md' });
  expect(screen.queryByText('Import files…')).toBeNull();
  expect(screen.queryByText('Importing…')).toBeNull();

  const user = userEvent.setup();
  const input = screen.getByLabelText('Choose files to import');
  const choose = vi.spyOn(input, 'click');
  fireEvent.contextMenu(screen.getByRole('tree', { name: 'Files' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Import files…' }));
  expect(choose).toHaveBeenCalledOnce();
  const file = new File(['draft'], 'draft.md');
  fireEvent.change(input, { target: { files: [file] } });
  expect(await screen.findByText('Importing…')).not.toBeNull();
  expect(upload).toHaveBeenCalledWith(
    runtime.scope.folder.path,
    [{ blob: file, name: 'draft.md' }],
    expect.any(AbortSignal),
    '',
  );
  await act(async () => finish({ paths: ['draft.md'], refused: [] }));
  expect(screen.queryByText('Importing…')).toBeNull();
  runtime.dispose();
  client.clear();
});

/** A desktop drag as a browser presents it: the files, under the 'Files' type
 *  happy-dom does not list, with entries that say whether each is a folder. */
function desktopDrag(files: readonly File[]): DataTransfer {
  const dataTransfer = new DataTransfer();
  for (const file of files) dataTransfer.items.add(file);
  dataTransfer.setData('Files', '');
  for (const item of Array.from(dataTransfer.items)) {
    Object.assign(item, { webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }) });
  }
  return dataTransfer;
}

it('imports desktop files and folders into the dropped folder with conflict confirmation and local-import guards', async () => {
  const runtime = createWorkspaceRuntime(workspaceRuntimeOptions());
  const upload = vi.fn<UploadPort['upload']>(async () => ({
    paths: ['docs/scan.pdf'],
    refused: [],
  }));
  const pathForFile = vi.fn((file: File) =>
    file.name === 'incoming-pack' ? '/external/incoming-pack' : null,
  );
  const inspectLocalImport = vi.fn<NonNullable<UploadPort['inspectLocalImport']>>(async () => ({
    blocked: [],
    conflicts: [
      { index: 0, kind: 'folder', name: 'incoming-pack', suggestedName: 'incoming-pack-2' },
    ],
    warnings: [{ kind: 'large-folder', name: 'incoming-pack', entryThreshold: 3000 }],
  }));
  const importLocalPaths = vi.fn<NonNullable<UploadPort['importLocalPaths']>>(async () => ({
    paths: ['docs/incoming-pack-2'],
    skippedSymlinks: 0,
  }));
  const preflightUpload = vi.fn<NonNullable<UploadPort['preflightUpload']>>(async (_f, entries) =>
    entries[0]?.name === 'existing.md'
      ? [{ index: 0, kind: 'file', name: 'existing.md', suggestedName: 'existing-2.md' }]
      : [],
  );
  const { client } = withQueryClient(
    <FileImport
      api={{ importLocalPaths, inspectLocalImport, pathForFile, preflightUpload, upload }}
      runtime={runtime}
    >
      {(importFiles) => (
        <FileTree
          api={filesApi({
            load: vi.fn(async () => listing([listingFile({ path: 'existing.md' })], ['docs'])),
          })}
          importFiles={importFiles}
          revealLabel="Show in file manager"
          runtime={runtime}
        />
      )}
    </FileImport>,
  );
  const docs = await screen.findByRole('treeitem', { name: 'docs' });
  const user = userEvent.setup();

  // Confirming the size warning must not skip the name conflict or start a copy.
  fireDrag(docs, 'drop', desktopDrag([new File([], 'incoming-pack')]));
  const proceed = await screen.findByRole('button', { name: 'Import anyway' });
  expect(importLocalPaths).not.toHaveBeenCalled();
  await user.click(proceed);
  expect(await screen.findByText('A folder named “incoming-pack” already exists.')).not.toBeNull();
  expect(importLocalPaths).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Import' }));
  await waitFor(() =>
    expect(importLocalPaths).toHaveBeenCalledWith(
      runtime.scope.folder.path,
      [{ sourcePath: '/external/incoming-pack', targetName: 'incoming-pack-2' }],
      expect.any(AbortSignal),
      'docs',
    ),
  );
  expect(importLocalPaths).toHaveBeenCalledTimes(1);

  // Dropping a colliding file and cancelling writes nothing.
  fireDrag(docs, 'drop', desktopDrag([new File(['v2'], 'existing.md')]));
  expect(await screen.findByText('A file named “existing.md” already exists.')).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(upload).not.toHaveBeenCalled();

  // Dropping a non-colliding file imports immediately without a dialog.
  const scan = new File(['scan'], 'scan.pdf');
  fireDrag(docs, 'drop', desktopDrag([scan]));
  await waitFor(() =>
    expect(upload).toHaveBeenCalledWith(
      runtime.scope.folder.path,
      [{ blob: scan, name: 'scan.pdf' }],
      expect.any(AbortSignal),
      'docs',
    ),
  );
  await waitFor(() => expect(screen.queryByText('Importing…')).toBeNull());
  runtime.dispose();
  client.clear();
});

it('offers Replace alongside Rename/Keep both and hides Replace when overwriting is not allowed', async () => {
  const runtime = createWorkspaceRuntime(workspaceRuntimeOptions());
  const onFilesChanged = vi.fn();
  const upload = vi.fn<UploadPort['upload']>(async () => ({
    paths: ['docs/existing.md'],
    refused: [],
  }));
  const pathForFile = vi.fn((file: File) =>
    file.name === 'local-a.md' || file.name === 'local-fresh.md' ? `/external/${file.name}` : null,
  );
  const inspectLocalImport = vi.fn<NonNullable<UploadPort['inspectLocalImport']>>(async () => ({
    blocked: [],
    conflicts: [
      {
        canOverwrite: true,
        existingKind: 'file',
        index: 0,
        kind: 'file',
        name: 'local-a.md',
        suggestedName: 'local-a-2.md',
      },
    ],
    warnings: [],
  }));
  const importLocalPaths = vi.fn<NonNullable<UploadPort['importLocalPaths']>>(async () => ({
    paths: ['docs/local-a.md', 'docs/local-fresh.md'],
    skippedSymlinks: 0,
  }));
  const preflightUpload = vi.fn<NonNullable<UploadPort['preflightUpload']>>(async (_f, entries) => {
    const first = entries[0];
    if (first?.name === 'existing.md') {
      return [
        {
          canOverwrite: true,
          existingKind: 'file',
          index: 0,
          kind: 'file',
          name: 'existing.md',
          suggestedName: 'existing-2.md',
        },
      ];
    }
    if (first?.name === 'docs') {
      return [
        {
          canOverwrite: false,
          existingKind: 'folder',
          index: 0,
          kind: 'file',
          name: 'docs',
          suggestedName: 'docs-2',
        },
      ];
    }
    return [];
  });
  const { client } = withQueryClient(
    <FileImport
      api={{ importLocalPaths, inspectLocalImport, pathForFile, preflightUpload, upload }}
      onFilesChanged={onFilesChanged}
      runtime={runtime}
    >
      {(importFiles) => (
        <FileTree
          api={filesApi({
            load: vi.fn(async () => listing([listingFile({ path: 'existing.md' })], ['docs'])),
          })}
          importFiles={importFiles}
          revealLabel="Show in file manager"
          runtime={runtime}
        />
      )}
    </FileImport>,
  );
  const docs = await screen.findByRole('treeitem', { name: 'docs' });
  const user = userEvent.setup();

  // Single file conflict: Replace works independently of the rename input field.
  const replacement = new File(['v2'], 'existing.md');
  fireDrag(docs, 'drop', desktopDrag([replacement]));
  expect(await screen.findByText('A file named “existing.md” already exists.')).not.toBeNull();
  const replaceButton = screen.getByRole('button', { name: 'Replace' });
  expect(replaceButton).not.toBeNull();
  await user.click(replaceButton);
  await waitFor(() =>
    expect(upload).toHaveBeenCalledWith(
      runtime.scope.folder.path,
      [{ blob: replacement, name: 'existing.md' }],
      expect.any(AbortSignal),
      'docs',
      { overwriteNames: ['existing.md'] },
    ),
  );
  expect(onFilesChanged).toHaveBeenCalledWith({ paths: ['docs/existing.md'] });

  // Batch local conflict: Replace marks only colliding indices with overwrite: true.
  fireDrag(
    docs,
    'drop',
    desktopDrag([new File(['a2'], 'local-a.md'), new File(['new'], 'local-fresh.md')]),
  );
  expect(await screen.findByText('“local-a.md” already exists in this folder.')).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Keep both' })).not.toBeNull();
  await user.click(screen.getByRole('button', { name: 'Replace' }));
  await waitFor(() =>
    expect(importLocalPaths).toHaveBeenCalledWith(
      runtime.scope.folder.path,
      [
        { overwrite: true, sourcePath: '/external/local-a.md' },
        { sourcePath: '/external/local-fresh.md' },
      ],
      expect.any(AbortSignal),
      'docs',
    ),
  );

  // Kind mismatch (file colliding with existing folder): Replace is hidden.
  fireDrag(docs, 'drop', desktopDrag([new File(['file'], 'docs')]));
  expect(await screen.findByText('A folder named “docs” already exists.')).not.toBeNull();
  expect(screen.queryByRole('button', { name: 'Replace' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Cancel' }));

  runtime.dispose();
  client.clear();
});
