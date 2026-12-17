/**
 * The shared image preview for Documents and chat attachments. Zoom is
 * relative to the fitted image, and each input updates the same view state.
 */
import { Minus, Plus } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactElement,
} from 'react';

import { cn } from '@/lib/utils';
import { clamp } from '@/shared/utils/clamp';
import { clampImageScale, MAX_IMAGE_SCALE, MIN_IMAGE_SCALE } from '@/shared/utils/image-scale';

import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './dialog';
import { ViewerToolbar, ViewerToolbarButton, ViewerToolbarValue } from './viewer-toolbar';

const FIT = { scale: 1, offset: { x: 0, y: 0 } };
export const imagePreviewFocus =
  'focus-visible:outline-2 focus-visible:-outline-offset-3 focus-visible:outline-[var(--focus-ring)]';

export function ImageLightbox({
  alt,
  onOpenChange,
  open,
  src,
  trigger,
  loadFailed = false,
}: {
  alt: string;
  onOpenChange(open: boolean): void;
  open: boolean;
  src: string | null;
  trigger?: ReactElement;
  loadFailed?: boolean;
}) {
  const [{ scale, offset }, setView] = useState(FIT);
  const [failedSrc, setFailedSrc] = useState<string>();
  const unavailable = loadFailed || failedSrc === src;
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);

  const resetKey = `${open ? '1' : '0'}:${src ?? ''}`;
  const [prevResetKey, setPrevResetKey] = useState(resetKey);
  if (prevResetKey !== resetKey) {
    setPrevResetKey(resetKey);
    setView(FIT);
    setFailedSrc(undefined);
  }
  const reset = useCallback(() => {
    drag.current = null;
    setView(FIT);
  }, []);
  useEffect(() => {
    drag.current = null;
  }, [open, src]);

  const changeScale = useCallback((update: (scale: number) => number) => {
    setView((current) => {
      const next = clampImageScale(update(current.scale));
      if (!Number.isFinite(next)) return current;
      return { scale: next, offset: next <= FIT.scale ? FIT.offset : current.offset };
    });
  }, []);
  const zoomBy = useCallback(
    (factor: number) => changeScale((currentScale) => currentScale * factor),
    [changeScale],
  );
  useEffect(() => {
    if (!open || !stage || unavailable || !src) return;
    const zoom = (event: WheelEvent) => {
      const pixels =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? event.deltaY * 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? event.deltaY * stage.clientHeight
            : event.deltaY;
      if (pixels === 0) return;
      event.preventDefault();
      zoomBy(1.2 ** clamp(-pixels / 120, -1, 1));
    };
    stage.addEventListener('wheel', zoom, { passive: false });
    return () => stage.removeEventListener('wheel', zoom);
  }, [open, src, stage, unavailable, zoomBy]);

  const panBy = (x: number, y: number) => {
    setView((current) =>
      current.scale > FIT.scale
        ? { ...current, offset: { x: current.offset.x + x, y: current.offset.y + y } }
        : current,
    );
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (scale <= 1) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!drag.current || drag.current.id !== event.pointerId) return;
    const x = event.clientX - drag.current.x;
    const y = event.clientY - drag.current.y;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    panBy(x, y);
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === event.pointerId) drag.current = null;
  };

  return (
    <Dialog modal onOpenChange={onOpenChange} open={open}>
      {trigger && <DialogTrigger render={trigger} />}
      <DialogContent
        className="flex h-[calc(100%-2rem)] max-w-[calc(100%-2rem)] flex-col overflow-hidden p-0"
        initialFocus="panel"
        onDragOver={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onDrop={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
        onKeyDown={(event) => {
          if (unavailable || !src) return;
          if (event.key === '+' || event.key === '=') zoomBy(1.2);
          else if (event.key === '-') zoomBy(1 / 1.2);
          else if (event.key === '0') reset();
          else if (scale > 1 && event.key.startsWith('Arrow')) {
            event.preventDefault();
            const step = 48;
            panBy(
              event.key === 'ArrowLeft' ? step : event.key === 'ArrowRight' ? -step : 0,
              event.key === 'ArrowUp' ? step : event.key === 'ArrowDown' ? -step : 0,
            );
          }
        }}
      >
        <DialogTitle className="sr-only">{alt} enlarged preview</DialogTitle>
        <DialogDescription className="sr-only">
          {unavailable
            ? 'The image could not be opened.'
            : 'At 100%, the image fits the window. When zoomed in, drag the image or use the arrow keys to pan.'}
        </DialogDescription>
        <div
          className={cn(
            'grid min-h-0 flex-1 touch-none place-items-center overflow-hidden bg-surface-1',
            scale > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
          )}
          onPointerCancel={onPointerUp}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          ref={setStage}
        >
          {unavailable ? (
            <p role="status">Preview unavailable</p>
          ) : src ? (
            <img
              alt={alt}
              className="max-h-[calc(100vh-7rem)] max-w-[calc(100vw-4rem)] origin-center object-contain shadow-surface-4 select-none"
              draggable={false}
              src={src}
              onError={() => setFailedSrc(src)}
              style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
            />
          ) : (
            <p role="status">Loading preview…</p>
          )}
        </div>
        {src && !unavailable && (
          <ViewerToolbar className="px-1.5" label="Image zoom controls">
            <ViewerToolbarButton label="Zoom out" onClick={() => zoomBy(1 / 1.2)}>
              <Minus aria-hidden="true" />
            </ViewerToolbarButton>
            <ViewerToolbarValue
              label="Zoom percentage"
              max={MAX_IMAGE_SCALE * 100}
              min={MIN_IMAGE_SCALE * 100}
              onCommit={(percentage) => changeScale(() => percentage / 100)}
              onSingleClick={reset}
              suffix="%"
              title="Reset to fit; double-click to set zoom relative to fit"
              value={Math.round(scale * 100)}
            />
            <ViewerToolbarButton label="Zoom in" onClick={() => zoomBy(1.2)}>
              <Plus aria-hidden="true" />
            </ViewerToolbarButton>
          </ViewerToolbar>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** A thumbnail opens the same viewer used by a document, with focus restored
 * to the thumbnail on dismissal. */
export function ImagePreviewThumbnail({
  name,
  onError,
  src,
}: {
  name: string;
  onError: () => void;
  src: string;
}) {
  const [open, setOpen] = useState(false);
  const label = `Preview ${name}`;
  return (
    <ImageLightbox
      alt={name}
      onOpenChange={setOpen}
      open={open}
      src={src}
      trigger={
        <button
          aria-label={label}
          className={cn('absolute inset-0 cursor-zoom-in', imagePreviewFocus)}
          title={label}
          type="button"
        >
          <img alt={name} className="h-full w-full object-cover" onError={onError} src={src} />
        </button>
      }
    />
  );
}
