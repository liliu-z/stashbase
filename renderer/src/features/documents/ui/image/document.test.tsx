import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { IMAGE_PREVIEW_MESSAGES } from '@/features/documents/application/failure-messages';
import { ImagePreviewError } from '@/features/documents/application/ports';
import { pressKey } from '@/test/dom';

import { ImageDocument } from './document';

afterEach(() => {
  vi.restoreAllMocks();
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

  it('decodes HEIC images through loadPreview, renders the decoded blob URL, and revokes it on unmount', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:heic-preview');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const loadPreview = vi.fn(async () => new Blob(['jpeg-bytes'], { type: 'image/jpeg' }));

    const view = render(
      <ImageDocument
        loadPreview={loadPreview}
        name="whiteboard.heic"
        resource={{
          kind: 'source',
          url: 'http://127.0.0.1/asset/whiteboard.heic?v=1',
          version: 'v1',
        }}
      />,
    );

    expect(screen.getByText('Loading whiteboard.heic')).not.toBeNull();
    const image = await screen.findByRole('img', { name: 'whiteboard.heic' });
    expect(image.getAttribute('src')).toBe('blob:heic-preview');
    expect(loadPreview).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    view.unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:heic-preview');
  });

  it('shows actionable HEIC failure messages for missing codecs, corrupt files, and oversized images and supports Retry', async () => {
    const user = userEvent.setup();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovered-heic');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const loadPreview = vi
      .fn<() => Promise<Blob>>()
      .mockRejectedValueOnce(new ImagePreviewError('missing-codec', 'codec missing'))
      .mockResolvedValueOnce(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }));

    render(
      <ImageDocument
        loadPreview={loadPreview}
        name="receipt.heic"
        resource={{
          kind: 'source',
          url: 'http://127.0.0.1/asset/receipt.heic?v=1',
          version: 'v1',
        }}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(IMAGE_PREVIEW_MESSAGES['missing-codec']);

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const image = await screen.findByRole('img', { name: 'receipt.heic' });
    expect(image.getAttribute('src')).toBe('blob:recovered-heic');
    expect(loadPreview).toHaveBeenCalledTimes(2);
  });

  it('distinguishes corrupt and oversized HEIC decode errors', async () => {
    const { rerender } = render(
      <ImageDocument
        loadPreview={async () => {
          throw new ImagePreviewError('corrupt', 'corrupt');
        }}
        name="broken.heic"
        resource={{
          kind: 'source',
          url: 'http://127.0.0.1/asset/broken.heic?v=1',
          version: 'v1',
        }}
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toBe(IMAGE_PREVIEW_MESSAGES.corrupt);

    rerender(
      <ImageDocument
        loadPreview={async () => {
          throw new ImagePreviewError('too-large', 'too large');
        }}
        name="huge.heic"
        resource={{
          kind: 'source',
          url: 'http://127.0.0.1/asset/huge.heic?v=2',
          version: 'v2',
        }}
      />,
    );
    expect((await screen.findByRole('alert')).textContent).toBe(
      IMAGE_PREVIEW_MESSAGES['too-large'],
    );
  });
});
