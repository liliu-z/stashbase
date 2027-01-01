import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { FolderScopeDialog } from './folder-scope-dialog';

afterEach(cleanup);

describe('FolderScopeDialog', () => {
  it('presents broad-root guidance and routes Choose another folder and Open anyway', async () => {
    const cancel = vi.fn();
    const chooseAnother = vi.fn();
    const openAnyway = vi.fn();
    render(
      <FolderScopeDialog
        dialog={{
          cancel,
          chooseAnother,
          failure: null,
          folderPath: '/Users/person/Documents',
          open: true,
          openAnyway,
          pending: false,
          warning: { kind: 'broad-root' },
        }}
        homeDirectory="/Users/person"
      />,
    );

    expect(
      await screen.findByRole('heading', { name: 'Open Documents as a project?' }),
    ).not.toBeNull();
    expect(screen.getByText('~/Documents')).not.toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Choose another folder' }));
    expect(chooseAnother).toHaveBeenCalledOnce();

    await user.click(screen.getByRole('button', { name: 'Open anyway' }));
    expect(openAnyway).toHaveBeenCalledOnce();
  });

  it('presents threshold-backed large-folder guidance', async () => {
    render(
      <FolderScopeDialog
        dialog={{
          cancel: vi.fn(),
          chooseAnother: vi.fn(),
          failure: null,
          folderPath: '/Users/person/Projects/Archive',
          open: true,
          openAnyway: vi.fn(),
          pending: false,
          warning: { entryThreshold: 3000, kind: 'large-folder' },
        }}
        homeDirectory="/Users/person"
      />,
    );

    expect(
      await screen.findByRole('heading', { name: 'This folder has over 3,000 items' }),
    ).not.toBeNull();
  });

  it('presents slow-folder guidance with Choose another folder and Open anyway', async () => {
    render(
      <FolderScopeDialog
        dialog={{
          cancel: vi.fn(),
          chooseAnother: vi.fn(),
          failure: null,
          folderPath: '/Users/person/OneDrive - Acme',
          open: true,
          openAnyway: vi.fn(),
          pending: false,
          warning: { kind: 'slow-folder' },
        }}
        homeDirectory="/Users/person"
      />,
    );

    expect(
      await screen.findByRole('heading', { name: 'This folder is slow to scan or very large' }),
    ).not.toBeNull();
  });

  it('offers one-click suggested folder shortcuts for broad system-or-home roots', async () => {
    const openSuggested = vi.fn();
    render(
      <FolderScopeDialog
        dialog={{
          cancel: vi.fn(),
          chooseAnother: vi.fn(),
          failure: null,
          folderPath: '/Users/person',
          open: true,
          openAnyway: vi.fn(),
          openSuggested,
          pending: false,
          warning: {
            kind: 'broad-root',
            suggestedFolders: [
              { name: 'Downloads', path: '/Users/person/Downloads' },
              { name: 'Documents', path: '/Users/person/Documents' },
            ],
          },
        }}
        homeDirectory="/Users/person"
      />,
    );

    const downloadsButton = await screen.findByRole('button', { name: 'Downloads' });
    const user = userEvent.setup();
    await user.click(downloadsButton);
    expect(openSuggested).toHaveBeenCalledWith('/Users/person/Downloads');
  });
});
