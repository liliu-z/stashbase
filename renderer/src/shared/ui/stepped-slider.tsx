/** Shared stepped Base UI slider with stop dots and surface-ladder thumb styling. */
import { Slider } from '@base-ui/react/slider';

import { FOCUS_RING_FALLBACK } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function SteppedSlider({
  ariaLabel,
  className,
  disabled = false,
  getAriaValueText,
  max,
  min,
  onValueChange,
  onValueCommitted,
  placed = true,
  stops,
  thumbRadius = 8,
  trackHeight = 'sm',
  value,
}: {
  ariaLabel: string;
  className?: string | undefined;
  disabled?: boolean;
  getAriaValueText?: (formattedValue: string, value: number) => string;
  max: number;
  min: number;
  onValueChange(value: number): void;
  onValueCommitted(value: number): void;
  /** When false, the indicator and thumb stay hidden until focused or dragged. */
  placed?: boolean;
  stops: readonly (string | number)[];
  thumbRadius?: 8 | 9;
  trackHeight?: 'sm' | 'md';
  value: number;
}) {
  const shape = useShape();
  const span = Math.max(1, max - min);
  const trackClass = trackHeight === 'md' ? 'h-2.5' : 'h-1.5';
  const radiusVar = thumbRadius === 9 ? '[--thumb-r:9px]' : '[--thumb-r:8px]';

  return (
    <Slider.Root
      className={className}
      disabled={disabled}
      max={max}
      min={min}
      onValueChange={onValueChange}
      onValueCommitted={onValueCommitted}
      step={1}
      value={value}
    >
      <Slider.Control
        className={cn(
          'relative flex h-6 w-full cursor-pointer touch-none items-center px-(--thumb-r) select-none',
          radiusVar,
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-0 top-1/2 -translate-y-1/2 bg-muted',
            trackClass,
            shape.circle,
          )}
        />
        <Slider.Track className={cn('relative w-full', trackClass)}>
          {placed && (
            <Slider.Indicator
              className={cn(
                '-ml-(--thumb-r) box-content h-full bg-foreground pl-(--thumb-r)',
                shape.circle,
              )}
            />
          )}
          {stops.map((stopKey, index) => {
            const stopValue = min + index;
            return (
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute top-1/2 size-1 -translate-x-1/2 -translate-y-1/2',
                  shape.circle,
                  placed && stopValue <= value ? 'bg-background/60' : 'bg-muted-foreground/45',
                )}
                key={stopKey}
                style={{ left: `${(index / span) * 100}%` }}
              />
            );
          })}
          <Slider.Thumb
            aria-label={ariaLabel}
            className={cn(
              'size-[calc(var(--thumb-r)*2)] bg-card shadow-surface-2 ring-1 ring-border outline-none',
              shape.circle,
              FOCUS_RING_FALLBACK,
              'has-[:focus-visible]:ring-[color:var(--focus-ring,var(--focus-ring-fallback))]',
              !placed && 'opacity-0 has-[:focus-visible]:opacity-100',
            )}
            getAriaValueText={getAriaValueText}
          />
        </Slider.Track>
      </Slider.Control>
    </Slider.Root>
  );
}
