/** Documents image viewer with zoom, fit, lightbox, and bounded HEIC decoding. */
import { Expand, Maximize2, Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { ImageLightbox } from '@/components/ui/image-lightbox';
import {
  ViewerToolbar,
  ViewerToolbarButton,
  ViewerToolbarValue,
} from '@/components/ui/viewer-toolbar';
import {
  documentFailure,
  IMAGE_PREVIEW_MESSAGES,
} from '@/features/documents/application/failure-messages';
import type { DocumentAsset, DocumentAssetPort } from '@/features/documents/application/ports';
import { needsServerImagePreview } from '@/features/documents/domain/document-format';
import { AssetStatus } from '@/features/documents/ui/source/status';
import { MAX_IMAGE_SCALE, MIN_IMAGE_SCALE } from '@/shared/utils/image-scale';

import { useImageScale } from './use-image-scale';

type ServerPreviewState =
  | { key: string; status: 'ready'; url: string }
  | { key: string; status: 'failed'; error: unknown };

export function ImageDocument({
  loadPreview,
  name,
  resource,
}: {
  loadPreview?: DocumentAssetPort['loadImagePreview'];
  name: string;
  resource: DocumentAsset;
}) {
  const [prevVersion, setPrevVersion] = useState(resource.version);
  const [natural, setNatural] = useState<{ height: number; width: number } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [serverPreview, setServerPreview] = useState<ServerPreviewState | null>(null);
  if (prevVersion !== resource.version) {
    setPrevVersion(resource.version);
    setNatural(null);
    setLoadFailed(false);
    setLightboxOpen(false);
    setAttempt(0);
    setServerPreview(null);
  }
  const viewportRef = useRef<HTMLDivElement>(null);
  const image = useImageScale(viewportRef, natural, resource.version);

  const serverDecoded = needsServerImagePreview(name) && loadPreview !== undefined;
  const requestKey = `${resource.url}\0${resource.version}\0${attempt}`;

  useEffect(() => {
    if (!serverDecoded || !loadPreview) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    void loadPreview(resource.url, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setServerPreview({ key: requestKey, status: 'ready', url: objectUrl });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setServerPreview({ key: requestKey, status: 'failed', error });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [loadPreview, requestKey, resource.url, serverDecoded]);

  const { zoomBy } = image;
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const zoom = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    viewport.addEventListener('wheel', zoom, { passive: false });
    return () => viewport.removeEventListener('wheel', zoom);
  }, [zoomBy]);

  const containerRef = useRef<HTMLDivElement>(null);
  const dpr = globalThis.devicePixelRatio || 1;
  const width = natural ? Math.round((natural.width / dpr) * image.scale) : undefined;

  const activeServerPreview =
    serverDecoded && serverPreview?.key === requestKey ? serverPreview : null;
  const isDecoding = serverDecoded && activeServerPreview === null;
  const imageUrl = serverDecoded
    ? activeServerPreview?.status === 'ready'
      ? activeServerPreview.url
      : null
    : resource.url;
  const failedDetail =
    activeServerPreview?.status === 'failed'
      ? documentFailure(activeServerPreview.error, 'ImagePreviewError', IMAGE_PREVIEW_MESSAGES)
          .message
      : loadFailed
        ? IMAGE_PREVIEW_MESSAGES.unavailable
        : null;
  const retry = () => {
    setLoadFailed(false);
    setNatural(null);
    if (serverDecoded) {
      setServerPreview(null);
      setAttempt((current) => current + 1);
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-surface-2" ref={containerRef}>
      <ViewerToolbar autoHideWithin={containerRef} label="Image controls">
        <ViewerToolbarButton label="Zoom out" onClick={() => image.zoomBy(1 / 1.2)}>
          <Minus aria-hidden="true" />
        </ViewerToolbarButton>
        <ViewerToolbarValue
          label="Zoom percentage"
          max={MAX_IMAGE_SCALE * 100}
          min={MIN_IMAGE_SCALE * 100}
          onCommit={image.setPercentage}
          onSingleClick={image.actual}
          suffix="%"
          title="Actual size; double-click to set zoom"
          value={Math.round(image.scale * 100)}
        />
        <ViewerToolbarButton label="Zoom in" onClick={() => image.zoomBy(1.2)}>
          <Plus aria-hidden="true" />
        </ViewerToolbarButton>
        <ViewerToolbarButton
          active={image.mode === 'fit'}
          aria-pressed={image.mode === 'fit'}
          label="Fit to view"
          onClick={image.fit}
        >
          <Maximize2 aria-hidden="true" />
        </ViewerToolbarButton>
        <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
        <ViewerToolbarButton label="Enlarge image" onClick={() => setLightboxOpen(true)}>
          <Expand aria-hidden="true" />
        </ViewerToolbarButton>
      </ViewerToolbar>
      <div className="min-h-0 flex-1 overflow-auto" data-document-scroller ref={viewportRef}>
        {isDecoding ? (
          <AssetStatus name={name} />
        ) : failedDetail !== null || imageUrl === null ? (
          <AssetStatus
            detail={failedDetail ?? IMAGE_PREVIEW_MESSAGES.unavailable}
            failed
            name={name}
            retry={retry}
          />
        ) : (
          <div className="flex min-h-full w-max min-w-full items-center justify-center px-6 pt-16 pb-6">
            <img
              alt={name}
              className="block h-auto max-w-none flex-none shadow-surface-3"
              draggable={false}
              onError={() => setLoadFailed(true)}
              onLoad={(event) =>
                setNatural({
                  height: event.currentTarget.naturalHeight,
                  width: event.currentTarget.naturalWidth,
                })
              }
              src={imageUrl}
              style={width ? { width } : undefined}
            />
          </div>
        )}
      </div>
      {failedDetail === null && imageUrl !== null && (
        <ImageLightbox
          alt={name}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={imageUrl}
        />
      )}
    </div>
  );
}
