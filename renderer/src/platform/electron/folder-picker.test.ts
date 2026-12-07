import { describe, expect, it, vi } from 'vite-plus/test';

import { createFolderPicker, mapDroppedFolder, mapFolderSelection } from './folder-picker';

describe('project folder picker adapter', () => {
  it('maps selected, cancelled, and classified failure responses', () => {
    expect(mapFolderSelection({ ok: true, folderPath: '/project/notes' })).toEqual({
      status: 'selected',
      folderPath: '/project/notes',
    });
    expect(mapFolderSelection({ ok: true, folderPath: null })).toEqual({
      status: 'cancelled',
    });
    expect(
      mapFolderSelection({
        ok: false,
        failure: { kind: 'unavailable', message: 'Folder picker unavailable.' },
      }),
    ).toEqual({
      status: 'failed',
      failure: { kind: 'unavailable', message: 'Folder picker unavailable.' },
    });
    expect(mapDroppedFolder({ ok: true, folderPath: '/project/dropped' })).toEqual({
      status: 'selected',
      folderPath: '/project/dropped',
    });
    expect(
      mapDroppedFolder({
        ok: false,
        failure: { kind: 'not-directory', message: 'Drop a folder, not a file.' },
      }),
    ).toEqual({
      status: 'failed',
      failure: { kind: 'not-directory', message: 'Drop a folder, not a file.' },
    });
  });
});

it('reports native failures while preserving cancellation and the original result', async () => {
  const report = vi.fn();
  const chooseFolder = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, folderPath: null })
    .mockResolvedValueOnce({
      ok: false,
      failure: { kind: 'unavailable', message: 'Private project failed' },
    })
    .mockRejectedValueOnce(new Error('IPC failed'));
  const resolveDroppedFolder = vi
    .fn()
    .mockResolvedValueOnce({
      ok: false,
      failure: { kind: 'not-directory', message: 'Drop a folder, not a file.' },
    })
    .mockResolvedValueOnce({
      ok: false,
      failure: { kind: 'unavailable', message: 'Private drop failed' },
    });
  const picker = createFolderPicker({ chooseFolder, resolveDroppedFolder }, report);
  expect(await picker.chooseFolder()).toEqual({ status: 'cancelled' });
  expect(report).not.toHaveBeenCalled();
  expect(await picker.chooseFolder()).toMatchObject({ status: 'failed' });
  expect(report.mock.calls[0]?.[0].message).not.toContain('Private project');
  await expect(picker.chooseFolder()).rejects.toThrow('IPC failed');
  expect(report).toHaveBeenCalledTimes(2);
  expect(await picker.resolveDroppedFolder(new File(['x'], 'note.md'))).toMatchObject({
    status: 'failed',
    failure: { kind: 'not-directory' },
  });
  expect(report).toHaveBeenCalledTimes(2);
  expect(await picker.resolveDroppedFolder(new File([], 'missing'))).toMatchObject({
    status: 'failed',
    failure: { kind: 'unavailable' },
  });
  expect(report).toHaveBeenCalledTimes(3);
});
