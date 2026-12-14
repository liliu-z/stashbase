import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { ProjectError, ProjectImportError } from '@/features/workspace/application/ports';
import { folderPicker, githubImportApi, projectLifecycle } from '@/test/fakes/workspace';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useProjectEntry } from './use-project-entry';

afterEach(cleanup);
const source = { id: 'notes', name: 'Notes', repo: 'https://github.com/owner/notes' };
const HOME = '/home/person/Documents/StashBase';
function setup(
  run = vi.fn(async () => '/home/Notes'),
  enterFolder = vi.fn(async (_path: string) => {}),
  chooseFolder: ReturnType<typeof folderPicker>['chooseFolder'] = vi.fn(async () => ({
    status: 'cancelled' as const,
  })),
) {
  const hook = renderHook(
    () =>
      useProjectEntry(
        folderPicker({ chooseFolder }),
        projectLifecycle({ enterFolder }),
        githubImportApi({ run }),
      ),
    { wrapper: queryWrapper(createTestQueryClient()) },
  );
  return { ...hook, run, enterFolder, chooseFolder };
}

/** Opens a Gallery copy and waits until it can be confirmed: the location
 *  the copy goes to arrives from the server. */
async function openCopy(result: { current: ReturnType<typeof useProjectEntry> }, from = source) {
  act(() => result.current.copy(from));
  await waitFor(() => expect(result.current.importDialog.request.canSubmit).toBe(true));
}

describe('shared project entry', () => {
  it('waits for the reader to confirm a Gallery copy and creates it where they chose', async () => {
    const chooseFolder = vi.fn(async () => ({
      folderPath: '/Users/me/Projects',
      status: 'selected' as const,
    }));
    const { result, run } = setup(undefined, undefined, chooseFolder);
    await openCopy(result);
    const request = () => result.current.importDialog.request;
    expect(run).not.toHaveBeenCalled();
    expect(request().source).toBe('Notes');
    expect(request().location).toBe(HOME);

    act(() => request().chooseLocation());
    await waitFor(() => expect(request().location).toBe('/Users/me/Projects'));
    expect(chooseFolder).toHaveBeenCalledWith({ defaultPath: HOME });
    act(() => request().submit());
    await waitFor(() => expect(result.current.importDialog.open).toBe(false));
    expect(run).toHaveBeenCalledWith(
      source.repo,
      'Notes',
      '/Users/me/Projects',
      expect.any(AbortSignal),
      source.id,
    );
  });

  it('retains a completed copy and retries entry without cloning again', async () => {
    const enter = vi
      .fn()
      .mockRejectedValueOnce(new ProjectError('unavailable', 'window failed'))
      .mockResolvedValue(undefined);
    const { result, run } = setup(undefined, enter);
    await openCopy(result);
    act(() => {
      result.current.importDialog.request.submit();
      result.current.importDialog.request.submit();
      result.current.copy(source);
      result.current.open();
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.importDialog.request.retainedPath).toBe('/home/Notes');
    expect(result.current.importDialog.open).toBe(true);
    act(() => result.current.importDialog.request.submit());
    await waitFor(() => expect(result.current.importDialog.open).toBe(false));
    expect(run).toHaveBeenCalledTimes(1);
    expect(enter).toHaveBeenCalledTimes(2);
  });

  it('offers an explicit existing folder without assuming it is the requested repository', async () => {
    const run = vi.fn(async () => {
      throw new ProjectImportError('Destination exists', 'conflict', {
        path: '/home/Notes',
        directory: true,
      });
    });
    const { result, enterFolder } = setup(run);
    await openCopy(result);
    act(() => result.current.importDialog.request.submit());
    await waitFor(() =>
      expect(result.current.importDialog.request.existingPath).toBe('/home/Notes'),
    );
    expect(enterFolder).not.toHaveBeenCalled();
    act(() => result.current.importDialog.request.openExisting());
    await waitFor(() =>
      expect(enterFolder).toHaveBeenCalledWith('/home/Notes', expect.any(AbortSignal)),
    );
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('requires another name for a file conflict and retains edited input for retry', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(
        new ProjectImportError('Destination exists', 'conflict', {
          path: '/home/Notes',
          directory: false,
        }),
      )
      .mockResolvedValue('/home/Other');
    const { result } = setup(run);
    await openCopy(result);
    act(() => result.current.importDialog.request.submit());
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.importDialog.request.existingPath).toBeNull();
    act(() => result.current.importDialog.request.setFolderName('Other'));
    act(() => result.current.importDialog.request.submit());
    await waitFor(() =>
      expect(run).toHaveBeenLastCalledWith(
        source.repo,
        'Other',
        HOME,
        expect.any(AbortSignal),
        source.id,
      ),
    );
  });

  it('cancels without opening a late successful copy and keeps it for the next attempt', async () => {
    let finish!: (path: string) => void;
    const run = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const { result, enterFolder } = setup(run);
    await openCopy(result);
    act(() => result.current.importDialog.request.submit());
    act(() => result.current.importDialog.close());
    await act(async () => finish('/home/Notes'));
    expect(enterFolder).not.toHaveBeenCalled();
    expect(result.current.failure).toBeNull();
    act(() => result.current.copy(source));
    expect(result.current.importDialog.request.retainedPath).toBe('/home/Notes');
    act(() => result.current.importDialog.request.submit());
    await waitFor(() => expect(enterFolder).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
  });

  it('resolves an unknown receipt before allowing a different copy', async () => {
    const run = vi
      .fn()
      .mockRejectedValueOnce(new ProjectImportError('Check result', 'unknown'))
      .mockResolvedValue('/home/Notes');
    const { result } = setup(run);
    await openCopy(result);
    act(() => result.current.importDialog.request.submit());
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.isPending).toBe(false));
    act(() => {
      result.current.importDialog.request.setFolderName('Other');
      result.current.copy({ name: 'Elsewhere', repo: 'https://github.com/owner/elsewhere' });
    });
    expect(result.current.importDialog.request.folderName).toBe('Notes');
    expect(run).toHaveBeenCalledOnce();
    act(() => result.current.importDialog.request.submit());
    await waitFor(() => expect(result.current.importDialog.open).toBe(false));
    expect(run).toHaveBeenLastCalledWith(
      source.repo,
      'Notes',
      HOME,
      expect.any(AbortSignal),
      source.id,
    );
  });

  it('creates a starter project through the shared name/location dialog and enters it', async () => {
    const create = vi.fn(async (name: string, location: string) => `${location}/${name}`);
    const enterFolder = vi.fn(async (_path: string) => {});
    const hook = renderHook(
      () =>
        useProjectEntry(
          folderPicker(),
          projectLifecycle({ enterFolder }),
          githubImportApi({ create }),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );
    act(() => hook.result.current.create());
    expect(hook.result.current.importDialog.open).toBe(true);
    expect(hook.result.current.importDialog.request.mode).toBe('create');
    await waitFor(() => expect(hook.result.current.importDialog.request.location).toBe(HOME));
    expect(hook.result.current.importDialog.request.canSubmit).toBe(false);

    act(() => hook.result.current.importDialog.request.setFolderName('Weekly Notes'));
    expect(hook.result.current.importDialog.request.canSubmit).toBe(true);
    act(() => hook.result.current.importDialog.request.submit());
    await waitFor(() => expect(hook.result.current.importDialog.open).toBe(false));
    expect(create).toHaveBeenCalledWith('Weekly Notes', HOME, expect.any(AbortSignal));
    expect(enterFolder).toHaveBeenCalledWith(`${HOME}/Weekly Notes`, expect.any(AbortSignal));
  });

  it('surfaces retained paths on failed project creation and blocks blind same-name retry until changed', async () => {
    const create = vi.fn(async () => {
      throw new ProjectImportError(
        'Some files were kept after project creation failed.',
        'retained',
        null,
        `${HOME}/Weekly Notes`,
      );
    });
    const enterFolder = vi.fn(async (_path: string) => {});
    const hook = renderHook(
      () =>
        useProjectEntry(
          folderPicker(),
          projectLifecycle({ enterFolder }),
          githubImportApi({ create }),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );
    act(() => hook.result.current.create());
    await waitFor(() => expect(hook.result.current.importDialog.request.location).toBe(HOME));
    act(() => hook.result.current.importDialog.request.setFolderName('Weekly Notes'));
    act(() => hook.result.current.importDialog.request.submit());

    await waitFor(() =>
      expect(hook.result.current.importDialog.request.failure?.message).toContain(
        `${HOME}/Weekly Notes`,
      ),
    );
    expect(hook.result.current.importDialog.request.existingPath).toBe(`${HOME}/Weekly Notes`);
    expect(hook.result.current.importDialog.request.canSubmit).toBe(false);

    // Editing the folder name clears the retained-failure block so the user can choose a new destination.
    act(() => hook.result.current.importDialog.request.setFolderName('Weekly Notes 2'));
    expect(hook.result.current.importDialog.request.canSubmit).toBe(true);
    expect(hook.result.current.importDialog.request.existingPath).toBeNull();
  });

  it('treats native cancellation as no entry and shares the entry command with Recent', async () => {
    const { result, enterFolder, chooseFolder } = setup();
    act(() => result.current.open());
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(chooseFolder).toHaveBeenCalledWith();
    expect(enterFolder).not.toHaveBeenCalled();
    expect(result.current.failure).toBeNull();
    act(() => result.current.select('/arbitrary/.existing folder'));
    await waitFor(() =>
      expect(enterFolder).toHaveBeenCalledWith(
        '/arbitrary/.existing folder',
        expect.any(AbortSignal),
      ),
    );
  });

  it('opens a single dropped folder and rejects multi-item or non-folder drops', async () => {
    const enterFolder = vi.fn(async () => {});
    const folderFile = new File([], 'Notes');
    const noteFile = new File(['hello'], 'note.md');
    const resolveDroppedFolder = vi.fn(async (file: File) =>
      file === folderFile
        ? { status: 'selected' as const, folderPath: '/home/person/Notes' }
        : {
            status: 'failed' as const,
            failure: { kind: 'not-directory' as const, message: 'not dir' },
          },
    );
    const { result } = renderHook(
      () =>
        useProjectEntry(
          folderPicker({ resolveDroppedFolder }),
          projectLifecycle({ enterFolder }),
          githubImportApi(),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );

    act(() => result.current.openDropped([folderFile, noteFile]));
    expect(result.current.failure).toBe('Drop a single folder to open it.');
    expect(resolveDroppedFolder).not.toHaveBeenCalled();

    act(() => result.current.openDropped([noteFile]));
    await waitFor(() => expect(result.current.failure).toBe('Drop a folder, not a file.'));
    expect(enterFolder).not.toHaveBeenCalled();

    act(() => result.current.openDropped([folderFile]));
    await waitFor(() =>
      expect(enterFolder).toHaveBeenCalledWith('/home/person/Notes', expect.any(AbortSignal)),
    );
    expect(result.current.failure).toBeNull();
  });

  it('pauses on broad or large folder warnings and supports choosing another folder, opening anyway, and failing open', async () => {
    const enterFolder = vi.fn(async () => {});
    const scopeEvents: Array<{ outcome: string; warningKind: string }> = [];
    const chooseFolder = vi
      .fn()
      .mockResolvedValueOnce({ status: 'selected' as const, folderPath: '/home/person/Documents' })
      .mockResolvedValueOnce({
        status: 'selected' as const,
        folderPath: '/home/person/Documents/Book',
      })
      .mockResolvedValueOnce({ status: 'selected' as const, folderPath: '/home/person/Huge' });
    const inspectFolder = vi
      .fn()
      .mockResolvedValueOnce({ warning: { kind: 'broad-root' as const } })
      .mockResolvedValueOnce({ warning: null })
      .mockResolvedValueOnce({ warning: { entryThreshold: 3000, kind: 'large-folder' as const } })
      .mockRejectedValueOnce(new Error('inspect failed'));

    const { result } = renderHook(
      () =>
        useProjectEntry(
          folderPicker({
            chooseFolder,
            resolveDroppedFolder: vi.fn(async () => ({
              status: 'selected' as const,
              folderPath: '/home/person/Unchecked',
            })),
          }),
          projectLifecycle({ enterFolder }),
          githubImportApi(),
          { inspectFolder },
          (event) => scopeEvents.push(event),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );

    act(() => result.current.open());
    await waitFor(() => expect(result.current.folderWarningDialog.open).toBe(true));
    expect(result.current.folderWarningDialog.warning).toEqual({ kind: 'broad-root' });
    expect(enterFolder).not.toHaveBeenCalled();

    // Choosing another folder closes the warning, re-opens the picker, and enters cleanly.
    act(() => result.current.folderWarningDialog.chooseAnother());
    await waitFor(() => {
      expect(enterFolder).toHaveBeenCalledWith(
        '/home/person/Documents/Book',
        expect.any(AbortSignal),
      );
      expect(result.current.folderWarningDialog.open).toBe(false);
    });

    // Opening a large folder pauses until Open anyway, which bypasses re-inspection.
    act(() => result.current.open());
    await waitFor(() => expect(result.current.folderWarningDialog.open).toBe(true));
    expect(result.current.folderWarningDialog.warning).toEqual({
      entryThreshold: 3000,
      kind: 'large-folder',
    });

    act(() => result.current.folderWarningDialog.openAnyway());
    await waitFor(() => {
      expect(enterFolder).toHaveBeenCalledWith('/home/person/Huge', expect.any(AbortSignal));
      expect(result.current.folderWarningDialog.open).toBe(false);
    });

    // Inspection errors fail open so advisory checks never block a legitimate folder open.
    act(() => result.current.openDropped([new File([], 'Unchecked')]));
    await waitFor(() =>
      expect(enterFolder).toHaveBeenCalledWith('/home/person/Unchecked', expect.any(AbortSignal)),
    );
    expect(scopeEvents).toEqual([
      { outcome: 'shown', warningKind: 'broad-root' },
      { outcome: 'choose_another', warningKind: 'broad-root' },
      { outcome: 'shown', warningKind: 'large-folder' },
      { outcome: 'open_anyway', warningKind: 'large-folder' },
    ]);
  });
});
