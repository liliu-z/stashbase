import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { SystemTextPort } from '@/features/settings/application/ports';
import { applyAppearanceSurface } from '@/shared/runtime/appearance-surface';
import { appearancePort, appearanceSurface } from '@/test/fakes/settings';
import { withQueryClient } from '@/test/query';

import { EditorPanel } from './editor-panel';

afterEach(() => {
  cleanup();
  applyAppearanceSurface(appearanceSurface());
});

const group = (name: string) => screen.getByRole('radiogroup', { name });

async function loaded() {
  await waitFor(() =>
    expect(within(group('Document font')).getByRole('radio', { name: 'Serif' })).toHaveProperty(
      'checked',
      true,
    ),
  );
}

const systemText = (languages: string[] = ['en-US', 'fr']): SystemTextPort => ({
  spellcheckLanguages: async () => languages,
});

describe('EditorPanel', () => {
  it('saves the reading font and writing toggles independently', async () => {
    const port = appearancePort();
    withQueryClient(<EditorPanel appearanceApi={port} />);
    await loaded();
    const user = userEvent.setup();

    await user.click(within(group('Document font')).getByRole('radio', { name: 'Sans' }));
    await user.click(screen.getByRole('switch', { name: 'Focus mode' }));

    await waitFor(() =>
      expect(port.update).toHaveBeenCalledWith({ readingFont: 'sans' }, expect.any(AbortSignal)),
    );
    await waitFor(() =>
      expect(port.update).toHaveBeenCalledWith({ focusMode: true }, expect.any(AbortSignal)),
    );
    expect(document.documentElement.dataset.readingFont).toBe('sans');
    expect(document.documentElement.dataset.focusMode).toBe('on');
  });

  it('offers the spellcheck languages the system knows', async () => {
    withQueryClient(<EditorPanel appearanceApi={appearancePort()} systemTextApi={systemText()} />);
    expect(await screen.findByRole('combobox', { name: 'Spelling language' })).toBeTruthy();
  });
});
