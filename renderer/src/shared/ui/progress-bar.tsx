/** Shared horizontal progress bar for standing usage meters and live downloads. */
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { clamp } from '@/shared/utils/clamp';

export function ProgressBar({
  className,
  label,
  live = false,
  value,
}: {
  className?: string | undefined;
  /** Accessible name when the bar announces itself as a progressbar. */
  label?: string | undefined;
  /** In-progress work takes the focus accent; a standing measure stays neutral. */
  live?: boolean;
  value: number;
}) {
  const shape = useShape();
  const percent = clamp(Math.round(value), 0, 100);
  return (
    <div
      aria-label={label}
      aria-valuemax={label ? 100 : undefined}
      aria-valuemin={label ? 0 : undefined}
      aria-valuenow={label ? percent : undefined}
      className={cn('h-1.5 overflow-hidden bg-active', shape.circle, className)}
      role={label ? 'progressbar' : undefined}
    >
      <div
        className={cn(
          'h-full transition-[width] duration-slow ease-out motion-reduce:transition-none',
          shape.circle,
          live ? 'bg-[color:var(--focus-ring)]' : 'bg-foreground/70',
        )}
        style={{ width: `${percent}%` }}
      />
    </div>
  );
}
