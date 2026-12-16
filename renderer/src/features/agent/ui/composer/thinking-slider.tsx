/** The thinking level as a slider: the levels a model ranks from less
 *  thinking to more, and how each one reads. */
import { SteppedSlider } from '@/shared/ui/stepped-slider';

export function effortLabel(effort: string): string {
  return effort
    .replace(/^xhigh$/u, 'Extra high')
    .replace(/[-_]+/gu, ' ')
    .replace(/^./u, (letter) => letter.toUpperCase());
}

/** Levels that rank from less thinking to more, in that order. A runtime may
 *  also offer a level that does not rank (Auto), which the slider cannot
 *  place; it is offered beside the slider instead. */
const LEVEL_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function rankedLevels(efforts: readonly string[]): {
  ranked: readonly string[];
  unranked: readonly string[];
} {
  const known = efforts.filter((effort) => LEVEL_ORDER.includes(effort.toLowerCase()));
  // One ranked level is no range to slide along; it is offered as a choice.
  if (known.length < 2) return { ranked: [], unranked: efforts };
  return {
    ranked: known.toSorted(
      (a, b) => LEVEL_ORDER.indexOf(a.toLowerCase()) - LEVEL_ORDER.indexOf(b.toLowerCase()),
    ),
    unranked: efforts.filter((effort) => !known.includes(effort)),
  };
}

function effortDescription(effort: string): string | undefined {
  switch (effort.toLowerCase()) {
    case 'low':
      return 'Faster';
    case 'medium':
      return 'Balanced';
    case 'high':
      return 'Deeper reasoning';
    case 'xhigh':
      return 'Deepest reasoning';
    case 'max':
      return 'Maximum reasoning';
    case 'ultra':
      return 'Maximum reasoning with delegation';
    default:
      return undefined;
  }
}

/** The level as a slider of the chosen model's ranked levels: a thin track
 *  with a stop for each, the thumb resting on the chosen one. It stays
 *  slight, so the model above it leads the panel. The
 *  panel above it names where the thumb is, live while it moves. A model
 *  that declares no default leaves the thumb unplaced until a level is
 *  chosen. */
export function ThinkingSlider({
  effort,
  onEffortChange,
  onMove,
  position,
  ranked,
}: {
  /** The level chosen now, or null for the model's default. */
  effort: string | null;
  onEffortChange(effort: string | null): void;
  onMove(position: number | null): void;
  position: number;
  ranked: readonly string[];
}) {
  const placed = position >= 0;
  const last = ranked.length - 1;
  const levelAt = (index: number) => ranked[Math.max(0, Math.min(last, index))];
  return (
    <SteppedSlider
      ariaLabel="Thinking"
      getAriaValueText={(_formatted, value) => {
        const level = levelAt(value);
        if (!placed || level === undefined) return 'Default';
        const description = effortDescription(level);
        return description === undefined
          ? effortLabel(level)
          : `${effortLabel(level)}, ${description}`;
      }}
      max={last}
      min={0}
      onValueChange={(value) => onMove(value)}
      onValueCommitted={(value) => {
        onMove(null);
        const next = levelAt(value);
        if (next !== undefined && next !== effort) onEffortChange(next);
      }}
      placed={placed}
      stops={ranked}
      thumbRadius={9}
      trackHeight="md"
      value={placed ? position : 0}
    />
  );
}
