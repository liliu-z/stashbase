/**
 * Documents image viewer with zoom, lightbox preview, and ephemeral worker-based
 * decoding for HEIC photos while keeping the original source untouched.
 */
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
  HEIC_IMAGE_MESSAGES,
} from '@/features/documents/application/failure-messages';
import type { DocumentAsset } from '@/features/documents/application/ports';
import { isHeicSourceName } from '@/features/documents/domain/document-format';
import { AssetStatus } from '@/features/documents/ui/source/status';
import { MAX_IMAGE_SCALE, MIN_IMAGE_SCALE } from '@/shared/utils/image-scale';

import { useImageScale } from './use-image-scale';

export function ImageDocument({
  decodeHeic,
  name,
  resource,
}: {
  decodeHeic?: ((url: string, signal: AbortSignal) => Promise<Blob>) | undefined;
  name: string;
  resource: DocumentAsset;
}) {
  const heic = isHeicSourceName(name, resource.url);
  const [prevVersion, setPrevVersion] = useState(resource.version);
  const [natural, setNatural] = useState<{ height: number; width: number } | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryToken, setRetryToken] = useState(0);
  const [heicResult, setHeicResult] = useState<{
    errorDetail?: string | undefined;
    forKey: string;
    status: 'error' | 'ready';
    url?: string | undefined;
  } | null>(null);
  if (prevVersion !== resource.version) {
    setPrevVersion(resource.version);
    setNatural(null);
    setLoadFailed(false);
    setLightboxOpen(false);
  }
  const heicKey = `${resource.version}:${resource.url}:${retryToken}`;
  useEffect(() => {
    if (!heic || !decodeHeic) return;
    const controller = new AbortController();
    let objectUrl: string | undefined;
    void decodeHeic(resource.url, controller.signal).then(
      (blob) => {
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setHeicResult({ forKey: heicKey, status: 'ready', url: objectUrl });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setHeicResult({
          errorDetail: documentFailure(error, 'HeicImageError', HEIC_IMAGE_MESSAGES).message,
          forKey: heicKey,
          status: 'error',
        });
      },
    );
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [decodeHeic, heic, heicKey, resource.url]);

  const activeHeic = heic && heicResult?.forKey === heicKey ? heicResult : null;
  const heicPending = heic && Boolean(decodeHeic) && activeHeic === null && !loadFailed;
  const heicFailed = heic && (!decodeHeic || activeHeic?.status === 'error');
  const displayUrl = heic
    ? activeHeic?.status === 'ready'
      ? activeHeic.url
      : undefined
    : resource.url;
  const failed = loadFailed || heicFailed;
  const failureDetail = loadFailed
    ? 'The image may have moved, changed, or become unavailable.'
    : !decodeHeic
      ? HEIC_IMAGE_MESSAGES.unavailable
      : activeHeic?.errorDetail;

  const viewportRef = useRef<HTMLDivElement>(null);
  const image = useImageScale(viewportRef, natural, resource.version);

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
        {failed ? (
          <AssetStatus
            detail={failureDetail}
            failed
            name={name}
            retry={() => {
              setLoadFailed(false);
              if (heic) setRetryToken((count) => count + 1);
            }}
          />
        ) : heicPending || !displayUrl ? (
          <AssetStatus name={name} />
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
              src={displayUrl}
              style={width ? { width } : undefined}
            />
          </div>
        )}
      </div>
      {!failed && displayUrl && (
        <ImageLightbox
          alt={name}
          onOpenChange={setLightboxOpen}
          open={lightboxOpen}
          src={displayUrl}
        />
      )}
    </div>
  );
}
