import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { HEIC_IMAGE_MESSAGES } from '@/features/documents/application/failure-messages';
import { HeicImageError } from '@/features/documents/application/ports';
import { pressKey } from '@/test/dom';

import { ImageDocument } from './document';

afterEach(() => {
  cleanup();
});

describe('image document', () => {
  it('uses compact viewer controls and opens the shared dialog lightbox', async () => {
    const user = userEvent.setup();
    render(
      <ImageDocument
        name="diagram.png"
        resource={{
          kind: 'source',
          url: 'http://127.0.0.1/asset/diagram.png?v=1',
          version: 'v1',
        }}
      />,
    );
    const image = screen.getByRole('img', { name: 'diagram.png' });
    Object.defineProperties(image, {
      naturalHeight: { configurable: true, value: 800 },
      naturalWidth: { configurable: true, value: 1200 },
    });
    fireEvent.load(image);

    expect(screen.getByRole('toolbar', { name: 'Image controls' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Fit to view' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    fireEvent.doubleClick(screen.getByRole('button', { name: 'Zoom percentage' }));
    const zoomInput = screen.getByRole('textbox', { name: 'Zoom percentage' });
    fireEvent.change(zoomInput, { target: { value: '150' } });
    pressKey(zoomInput, 'Enter');
    expect(screen.getByRole('button', { name: 'Zoom percentage' }).textContent).toBe('150%');

    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByRole('button', { name: 'Zoom percentage' }).textContent).toBe('180%');
    await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(screen.getByRole('button', { name: 'Zoom percentage' }).textContent).toBe('150%');
    await user.click(screen.getByRole('button', { name: 'Fit to view' }));
    expect(screen.getByRole('button', { name: 'Fit to view' }).getAttribute('aria-pressed')).toBe(
      'true',
    );

    await user.click(screen.getByRole('button', { name: 'Enlarge image' }));
    expect(await screen.findByRole('dialog', { name: /enlarged preview/ })).not.toBeNull();
    expect(screen.getByRole('toolbar', { name: 'Image zoom controls' })).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('decodes HEIC images into an ephemeral object URL, revokes on unmount, and retries errors cleanly', async () => {
    const user = userEvent.setup();
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:decoded-heic-1');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    try {
      const decodeHeic = vi
        .fn<(url: string, signal: AbortSignal) => Promise<Blob>>()
        .mockRejectedValueOnce(
          new HeicImageError('missing-codec', HEIC_IMAGE_MESSAGES['missing-codec']),
        )
        .mockResolvedValueOnce(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }));

      const { unmount } = render(
        <ImageDocument
          decodeHeic={decodeHeic}
          name="receipt.HEIC"
          resource={{
            kind: 'source',
            url: 'http://127.0.0.1/asset/receipt.HEIC?v=1',
            version: 'v1',
          }}
        />,
      );

      expect(await screen.findByText('Could not open receipt.HEIC')).not.toBeNull();
      expect(screen.getByRole('alert').textContent).toBe(HEIC_IMAGE_MESSAGES['missing-codec']);

      await user.click(screen.getByRole('button', { name: 'Retry' }));
      const image = await screen.findByRole('img', { name: 'receipt.HEIC' });
      await waitFor(() => expect(image.getAttribute('src')).toBe('blob:decoded-heic-1'));
      expect(createObjectURL).toHaveBeenCalledTimes(1);

      unmount();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:decoded-heic-1');
    } finally {
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    }
  });
});
