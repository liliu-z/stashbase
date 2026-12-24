import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { ProjectError, ProjectImportError } from '@/features/workspace/application/ports';
import { folderPicker, createProjectApi, projectLifecycle } from '@/test/fakes/workspace';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useProjectEntry } from './use-project-entry';

afterEach(cleanup);
const HOME = '/home/person/Documents/StashBase';
function setup(
  create = vi.fn(async (name: string, location: string) => `${location}/${name}`),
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
        createProjectApi({ create }),
      ),
    { wrapper: queryWrapper(createTestQueryClient()) },
  );
  return { ...hook, create, enterFolder, chooseFolder };
}

async function openCreateWithName(
  result: { current: ReturnType<typeof useProjectEntry> },
  name = 'Notes',
) {
  act(() => result.current.create());
  await waitFor(() => expect(result.current.createDialog.request.location).toBe(HOME));
  act(() => result.current.createDialog.request.setFolderName(name));
  await waitFor(() => expect(result.current.createDialog.request.canSubmit).toBe(true));
}

describe('shared project entry', () => {
  it('creates a starter project with optional modules at the chosen location and enters it', async () => {
    const chooseFolder = vi.fn(async () => ({
      folderPath: '/Users/me/Projects',
      status: 'selected' as const,
    }));
    const { result, create, enterFolder } = setup(undefined, undefined, chooseFolder);
    act(() => result.current.createWithModules(['paper-wiki'], 'Weekly Notes'));
    expect(result.current.createDialog.open).toBe(true);
    await waitFor(() => expect(result.current.createDialog.request.location).toBe(HOME));

    act(() => result.current.createDialog.request.chooseLocation());
    await waitFor(() =>
      expect(result.current.createDialog.request.location).toBe('/Users/me/Projects'),
    );
    expect(chooseFolder).toHaveBeenCalledWith({ defaultPath: HOME });

    act(() => result.current.createDialog.request.submit());
    await waitFor(() => expect(result.current.createDialog.open).toBe(false));
    expect(create).toHaveBeenCalledWith(
      'Weekly Notes',
      '/Users/me/Projects',
      expect.any(AbortSignal),
      ['paper-wiki'],
    );
    expect(enterFolder).toHaveBeenCalledWith(
      '/Users/me/Projects/Weekly Notes',
      expect.any(AbortSignal),
    );
  });

  it('retains a completed project and retries entry without creating again', async () => {
    const enter = vi
      .fn()
      .mockRejectedValueOnce(new ProjectError('unavailable', 'window failed'))
      .mockResolvedValue(undefined);
    const { result, create } = setup(undefined, enter);
    await openCreateWithName(result);
    act(() => {
      result.current.createDialog.request.submit();
      result.current.createDialog.request.submit();
      result.current.open();
    });
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.createDialog.request.retainedPath).toBe(`${HOME}/Notes`);
    expect(result.current.createDialog.open).toBe(true);
    act(() => result.current.createDialog.request.submit());
    await waitFor(() => expect(result.current.createDialog.open).toBe(false));
    expect(create).toHaveBeenCalledTimes(1);
    expect(enter).toHaveBeenCalledTimes(2);
  });

  it('offers an explicit existing folder on conflict and opens it when chosen', async () => {
    const create = vi.fn(async () => {
      throw new ProjectImportError('Destination exists', 'conflict', {
        path: `${HOME}/Notes`,
        directory: true,
      });
    });
    const { result, enterFolder } = setup(create);
    await openCreateWithName(result);
    act(() => result.current.createDialog.request.submit());
    await waitFor(() =>
      expect(result.current.createDialog.request.existingPath).toBe(`${HOME}/Notes`),
    );
    expect(enterFolder).not.toHaveBeenCalled();
    act(() => result.current.createDialog.request.openExisting());
    await waitFor(() =>
      expect(enterFolder).toHaveBeenCalledWith(`${HOME}/Notes`, expect.any(AbortSignal)),
    );
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('requires another name for a file conflict and retains edited input for retry', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(
        new ProjectImportError('Destination exists', 'conflict', {
          path: `${HOME}/Notes`,
          directory: false,
        }),
      )
      .mockResolvedValue(`${HOME}/Other`);
    const { result } = setup(create);
    await openCreateWithName(result);
    act(() => result.current.createDialog.request.submit());
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.createDialog.request.existingPath).toBeNull();
    act(() => result.current.createDialog.request.setFolderName('Other'));
    act(() => result.current.createDialog.request.submit());
    await waitFor(() =>
      expect(create).toHaveBeenLastCalledWith('Other', HOME, expect.any(AbortSignal)),
    );
  });

  it('cancels without opening a late created project and retains it for retry', async () => {
    let finish!: (path: string) => void;
    const create = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const { result, enterFolder } = setup(create);
    await openCreateWithName(result);
    act(() => result.current.createDialog.request.submit());
    act(() => result.current.createDialog.close());
    await act(async () => finish(`${HOME}/Notes`));
    expect(enterFolder).not.toHaveBeenCalled();
    expect(result.current.failure).toBeNull();
    act(() => result.current.create());
    expect(result.current.createDialog.request.retainedPath).toBe(`${HOME}/Notes`);
    act(() => result.current.createDialog.request.submit());
    await waitFor(() => expect(enterFolder).toHaveBeenCalledOnce());
    expect(create).toHaveBeenCalledOnce();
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
    const { result } = setup(create);
    await openCreateWithName(result, 'Weekly Notes');
    act(() => result.current.createDialog.request.submit());

    await waitFor(() =>
      expect(result.current.createDialog.request.failure?.message).toContain(
        `${HOME}/Weekly Notes`,
      ),
    );
    expect(result.current.createDialog.request.existingPath).toBe(`${HOME}/Weekly Notes`);
    expect(result.current.createDialog.request.canSubmit).toBe(false);

    act(() => result.current.createDialog.request.setFolderName('Weekly Notes 2'));
    expect(result.current.createDialog.request.canSubmit).toBe(true);
    expect(result.current.createDialog.request.existingPath).toBeNull();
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
          createProjectApi(),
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
          createProjectApi(),
          { inspectFolder },
          (event) => scopeEvents.push(event),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );

    act(() => result.current.open());
    await waitFor(() => expect(result.current.folderWarningDialog.open).toBe(true));
    expect(result.current.folderWarningDialog.warning).toEqual({ kind: 'broad-root' });
    expect(enterFolder).not.toHaveBeenCalled();

    act(() => result.current.folderWarningDialog.chooseAnother());
    await waitFor(() => {
      expect(enterFolder).toHaveBeenCalledWith(
        '/home/person/Documents/Book',
        expect.any(AbortSignal),
      );
      expect(result.current.folderWarningDialog.open).toBe(false);
    });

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

  it('reports open/new starts and single-shot cancellations without confusing scope retries or successes', async () => {
    const events: unknown[] = [];
    const chooseFolder = vi
      .fn()
      .mockResolvedValueOnce({ status: 'cancelled' as const })
      .mockResolvedValueOnce({ status: 'selected' as const, folderPath: '/home/person' })
      .mockResolvedValueOnce({ status: 'cancelled' as const });
    const inspectFolder = vi
      .fn()
      .mockResolvedValueOnce({ warning: { kind: 'broad-root' as const } });
    const enterFolder = vi.fn(async () => {});
    const create = vi.fn(async (name: string, location: string) => `${location}/${name}`);

    const { result } = renderHook(
      () =>
        useProjectEntry(
          folderPicker({ chooseFolder }),
          projectLifecycle({ enterFolder }),
          createProjectApi({ create }),
          { inspectFolder },
          undefined,
          (event) => events.push(event),
        ),
      { wrapper: queryWrapper(createTestQueryClient()) },
    );

    // Direct Open cancelled in OS folder picker.
    act(() => result.current.open());
    await waitFor(() => expect(result.current.isPending).toBe(false));

    // Open -> broad-root warning -> chooseAnother -> cancelled in picker should NOT emit a second open_folder cancel.
    act(() => result.current.open());
    await waitFor(() => expect(result.current.folderWarningDialog.open).toBe(true));
    act(() => result.current.folderWarningDialog.chooseAnother());
    await waitFor(() => expect(result.current.isPending).toBe(false));

    // New project opened and dismissed via both request.cancel() and close() emits cancelled once.
    act(() => result.current.create());
    act(() => {
      result.current.createDialog.request.cancel();
      result.current.createDialog.close();
    });

    // Template create dialog dismissed reports template_create cancelled once.
    act(() => result.current.createWithModules(['paper-wiki'], 'Paper Wiki'));
    act(() => {
      result.current.createDialog.request.cancel();
      result.current.createDialog.close();
    });

    // Successful New project creation emits started only (never cancelled).
    await openCreateWithName(result, 'Finished');
    act(() => result.current.createDialog.request.submit());
    await waitFor(() => expect(result.current.createDialog.open).toBe(false));

    expect(events).toEqual([
      { kind: 'open_folder', outcome: 'started' },
      { kind: 'open_folder', outcome: 'cancelled' },
      { kind: 'open_folder', outcome: 'started' },
      { kind: 'new_project', outcome: 'started' },
      { kind: 'new_project', outcome: 'cancelled' },
      { kind: 'template_create', outcome: 'cancelled', templateId: 'paper-wiki' },
      { kind: 'new_project', outcome: 'started' },
    ]);
  });
});
