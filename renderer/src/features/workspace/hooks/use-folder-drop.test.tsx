import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { fireDrag } from '@/test/dom';

import { useFolderDrop } from './use-folder-drop';

afterEach(cleanup);

function transfer(types: string[], files: File[] = []): DataTransfer {
  return { dropEffect: 'none', files, types } as unknown as DataTransfer;
}

function Harness({
  disabled = false,
  onDropFiles,
}: {
  disabled?: boolean;
  onDropFiles: (files: FileList) => void;
}) {
  const drop = useFolderDrop({ disabled, onDropFiles });
  return (
    <div data-testid="surface" {...drop.handlers} ref={drop.surfaceRef}>
      <div data-testid="child" />
      {drop.dragging && <div data-testid="active" />}
    </div>
  );
}

describe('useFolderDrop', () => {
  it('tracks nested drags, sets copy dropEffect, and clears on dragend or blur', () => {
    const onDropFiles = vi.fn();
    render(<Harness onDropFiles={onDropFiles} />);
    const surface = screen.getByTestId('surface');
    const child = screen.getByTestId('child');

    // Non-file drags are ignored.
    fireDrag(surface, 'dragenter', transfer(['text/plain']));
    expect(screen.queryByTestId('active')).toBeNull();

    // Nested dragenter/dragleave keeps dragging true until depth hits 0.
    const fileTransfer = transfer(['Files'], [new File([], 'notes')]);
    fireDrag(surface, 'dragenter', fileTransfer);
    fireDrag(child, 'dragenter', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    expect(fireDrag(surface, 'dragover', fileTransfer)).toBe(false);
    expect(fileTransfer.dropEffect).toBe('copy');

    fireDrag(child, 'dragleave', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    fireDrag(surface, 'dragleave', fileTransfer);
    expect(screen.queryByTestId('active')).toBeNull();

    // Document dragend and window blur clear a stuck drag.
    fireDrag(surface, 'dragenter', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    fireDrag(surface, 'dragend', fileTransfer);
    expect(screen.queryByTestId('active')).toBeNull();

    fireDrag(surface, 'dragenter', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    act(() => {
      document.defaultView?.dispatchEvent(new Event('blur'));
    });
    expect(screen.queryByTestId('active')).toBeNull();
  });

  it('forwards dropped files and ignores drops while disabled', () => {
    const onDropFiles = vi.fn();
    const { rerender } = render(<Harness onDropFiles={onDropFiles} />);
    const surface = screen.getByTestId('surface');
    const folder = new File([], 'notes');

    fireDrag(surface, 'drop', transfer(['Files'], [folder]));
    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(Array.from(onDropFiles.mock.calls[0]?.[0] ?? [])).toEqual([folder]);

    rerender(<Harness disabled onDropFiles={onDropFiles} />);
    fireDrag(surface, 'dragenter', transfer(['Files'], [folder]));
    expect(screen.queryByTestId('active')).toBeNull();
    fireDrag(surface, 'drop', transfer(['Files'], [folder]));
    expect(onDropFiles).toHaveBeenCalledTimes(1);
  });

  it('clears drag state when disabled mid-drag or dropped outside the surface', async () => {
    const onDropFiles = vi.fn();
    const { rerender } = render(<Harness onDropFiles={onDropFiles} />);
    const surface = screen.getByTestId('surface');
    const fileTransfer = transfer(['Files'], [new File([], 'notes')]);

    // Toggling disabled during a drag resets internal depth so re-enabling does not stick.
    fireDrag(surface, 'dragenter', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    rerender(<Harness disabled onDropFiles={onDropFiles} />);
    expect(screen.queryByTestId('active')).toBeNull();
    rerender(<Harness disabled={false} onDropFiles={onDropFiles} />);
    expect(screen.queryByTestId('active')).toBeNull();

    // A drop landing outside the surface still clears the highlight via document capture.
    fireDrag(surface, 'dragenter', fileTransfer);
    expect(screen.getByTestId('active')).not.toBeNull();
    fireDrag(document.body, 'drop', fileTransfer);
    await waitFor(() => expect(screen.queryByTestId('active')).toBeNull());
    expect(onDropFiles).not.toHaveBeenCalled();
  });
});
