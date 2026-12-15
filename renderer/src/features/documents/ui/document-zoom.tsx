import { Maximize2, Minus, Plus } from 'lucide-react';

import { ViewerToolbarButton, ViewerToolbarValue } from '@/components/ui/viewer-toolbar';
import { clamp } from '@/shared/utils/clamp';

export const MIN_SCALE = 0.5;
export const MAX_SCALE = 3;

export function DocumentZoom({
  fit,
  scale,
  onFit,
  onScale,
}: {
  fit: boolean;
  scale: number;
  onFit(): void;
  onScale(value: number): void;
}) {
  const zoomBy = (offset: number) => onScale(clamp(scale + offset, MIN_SCALE, MAX_SCALE));
  return (
    <div aria-label="Zoom controls" className="flex items-center gap-0.5" role="group">
      <ViewerToolbarButton
        disabled={scale <= MIN_SCALE}
        label="Zoom out"
        onClick={() => zoomBy(-0.2)}
      >
        <Minus aria-hidden="true" />
      </ViewerToolbarButton>
      <ViewerToolbarValue
        label="Zoom percentage"
        max={MAX_SCALE * 100}
        min={MIN_SCALE * 100}
        onCommit={(value) => onScale(clamp(value / 100, MIN_SCALE, MAX_SCALE))}
        onSingleClick={() => onScale(1)}
        suffix="%"
        title="Actual size; double-click to set zoom"
        value={Math.round(scale * 100)}
        widthClass="w-12"
      />
      <ViewerToolbarButton
        disabled={scale >= MAX_SCALE}
        label="Zoom in"
        onClick={() => zoomBy(0.2)}
      >
        <Plus aria-hidden="true" />
      </ViewerToolbarButton>
      <ViewerToolbarButton active={fit} aria-pressed={fit} label="Fit to width" onClick={onFit}>
        <Maximize2 aria-hidden="true" />
      </ViewerToolbarButton>
    </div>
  );
}
