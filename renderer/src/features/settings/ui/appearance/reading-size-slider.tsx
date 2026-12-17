/** Document text size as an e-reader offers it: a slider of steps between a
 *  small A and a large A. The pick lands on release, so a drag across several
 *  steps is one saved change. */
import { useState } from 'react';

import {
  DEFAULT_READING_TEXT_SIZE,
  READING_TEXT_SIZE_STEPS,
} from '@/features/settings/domain/appearance';
import type { AppearanceViewModel } from '@/features/settings/hooks/use-appearance';
import { cn } from '@/lib/utils';
import { SteppedSlider } from '@/shared/ui/stepped-slider';

const STEPS = Array.from({ length: READING_TEXT_SIZE_STEPS }, (_, index) => index + 1);

export function ReadingSizeSlider({
  appearance,
  className,
}: {
  appearance: AppearanceViewModel;
  className?: string | undefined;
}) {
  const saved = appearance.preferences?.readingTextSize ?? null;
  const [moving, setMoving] = useState<number | null>(null);
  const value = moving ?? saved ?? DEFAULT_READING_TEXT_SIZE;
  return (
    <div className={cn('flex items-center gap-3', className)}>
      <span aria-hidden="true" className="text-ui-11 leading-none text-muted-foreground">
        A
      </span>
      <SteppedSlider
        ariaLabel="Text size"
        className="min-w-0 flex-1"
        disabled={saved === null}
        getAriaValueText={(_formatted, step) =>
          `${step} of ${READING_TEXT_SIZE_STEPS}${
            step === DEFAULT_READING_TEXT_SIZE ? ', default' : ''
          }`
        }
        max={READING_TEXT_SIZE_STEPS}
        min={1}
        onValueChange={(next) => setMoving(next)}
        onValueCommitted={(next) => {
          setMoving(null);
          if (next !== saved) appearance.change({ readingTextSize: next });
        }}
        stops={STEPS}
        thumbRadius={8}
        trackHeight="sm"
        value={value}
      />
      <span aria-hidden="true" className="text-ui-17 leading-none text-muted-foreground">
        A
      </span>
    </div>
  );
}
