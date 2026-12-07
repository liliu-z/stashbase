import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import { ImageLightbox, imagePreviewFocus } from '@/components/ui/image-lightbox';
import { cn } from '@/lib/utils';
import type { SourceReference } from '@/shared/domain/source-reference';

export type LoadSourceImage = (source: SourceReference, signal: AbortSignal) => Promise<string>;

export const SourceImageLoader = createContext<LoadSourceImage | undefined>(undefined);

/** Resolve the existing source grant only when the reader opens its preview. */
export function SourceImagePreview({
  children,
  name,
  source,
}: {
  children?: ReactNode;
  name: string;
  source: SourceReference;
}) {
  const load = useContext(SourceImageLoader);
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<{
    load: LoadSourceImage;
    source: SourceReference;
    url: string | null;
  }>();
  const image = result?.source === source && result.load === load ? result : undefined;
  useEffect(() => {
    if (!open || !load) return;
    const controller = new AbortController();
    void load(source, controller.signal).then(
      (url) => {
        if (!controller.signal.aborted) setResult({ load, source, url });
      },
      () => {
        if (!controller.signal.aborted) setResult({ load, source, url: null });
      },
    );
    return () => controller.abort();
  }, [load, open, source]);

  if (!load) return children;
  const label = `Preview ${name}`;
  return (
    <ImageLightbox
      alt={name}
      loadFailed={image?.url === null}
      onOpenChange={(next) => {
        if (next) setResult(undefined);
        setOpen(next);
      }}
      open={open}
      src={image?.url ?? null}
      trigger={
        <button
          aria-label={label}
          className={cn(
            imagePreviewFocus,
            'cursor-zoom-in',
            children ? 'flex min-w-0 items-center gap-1.5' : 'absolute inset-0',
          )}
          title={label}
          type="button"
        >
          {children}
        </button>
      }
    />
  );
}
