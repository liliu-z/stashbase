import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import {
  DocumentSaveError,
  type DocumentExportPort,
  type DocumentSourcePort,
} from '@/features/documents/application/ports';
import { sourceApi, textSource } from '@/test/fakes/documents';

import { registerSourceCleanup, renderSource } from './document-source.harness';

registerSourceCleanup();

describe('document Markdown export', () => {
  it('flushes the live Markdown buffer before opening native export', async () => {
    const user = userEvent.setup();
    const exportDocument = vi.fn<DocumentExportPort['export']>(async () => ({
      status: 'success',
      name: 'plan.docx',
    }));
    const api = sourceApi({
      load: vi.fn(async () => textSource({ content: '# Saved plan' })),
    });
    const { runtime } = renderSource(api, undefined, {
      exportApi: { export: exportDocument },
    });
    await screen.findByRole('heading', { name: 'Saved plan' }, { timeout: 20_000 });

    const document = runtime.getDocument('tab-1');
    document?.holdEdits(() => document.change('# Unsaved client proposal'));

    await user.click(screen.getByRole('button', { name: 'Export document' }));
    await user.click(screen.getByRole('menuitem', { name: 'Word document (.docx)' }));

    expect(exportDocument).toHaveBeenCalledWith(
      {
        format: 'docx',
        markdown: '# Unsaved client proposal',
        name: 'plan.md',
        source: { folderPath: '/project/notes', path: 'plan.md' },
      },
      expect.any(AbortSignal),
    );
    expect(await screen.findByText('Exported plan.docx')).not.toBeNull();
  }, 40_000);

  it('hides export while a save conflict or merge needs the reader', async () => {
    const exportDocument = vi.fn<DocumentExportPort['export']>(async () => ({
      status: 'success',
      name: 'draft.pdf',
    }));
    const api = sourceApi({
      load: vi
        .fn<DocumentSourcePort['load']>()
        .mockResolvedValueOnce(
          textSource({
            content: '# Draft\n\nLocal paragraph\n',
            format: 'md',
            version: 'v1',
          }),
        )
        .mockResolvedValue(
          textSource({
            content: '# Draft\n\nRemote paragraph\n',
            format: 'md',
            version: 'v2',
          }),
        ),
      save: vi
        .fn<DocumentSourcePort['save']>()
        .mockRejectedValueOnce(
          new DocumentSaveError('conflict', 'changed', { currentVersion: 'v2' }),
        ),
    });
    const { runtime } = renderSource(
      api,
      { folderPath: '/project/notes', path: 'draft.md' },
      { exportApi: { export: exportDocument } },
    );
    await waitFor(
      () =>
        expect(
          screen
            .getByRole('document', { name: 'draft.md Markdown content' })
            .getAttribute('data-markdown-state'),
        ).toBe('ready'),
      { timeout: 20_000 },
    );
    expect(screen.getByRole('button', { name: 'Export document' })).not.toBeNull();

    act(() => {
      runtime.getDocument('tab-1')?.change('# Draft\n\nLocal revision\n');
    });
    await act(async () => {
      await runtime.getDocument('tab-1')?.save(api);
    });

    expect(await screen.findByRole('heading', { name: 'draft.md changed on disk' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Export document' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await screen.findByLabelText('draft.md source');
    expect(screen.queryByRole('button', { name: 'Export document' })).toBeNull();
    expect(exportDocument).not.toHaveBeenCalled();
  }, 30_000);
});
