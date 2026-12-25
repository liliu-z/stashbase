/** Shared progress timer and expandable diagnostic disclosure for setup dialogs. */
import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import { Disclosure } from '@/components/ui/disclosure';
import { durationLabel } from '@/features/agent/domain/time';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureLine } from '@/shared/ui/failure-notice';

export function SetupElapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span className="shrink-0 text-muted-foreground tabular-nums">
      {durationLabel(now - since)}
    </span>
  );
}

export function useResettableToggle(resetKey: string): [boolean, () => void] {
  const [prevKey, setPrevKey] = useState(resetKey);
  const [expanded, setExpanded] = useState(false);
  if (prevKey !== resetKey) {
    setPrevKey(resetKey);
    setExpanded(false);
  }
  return [expanded, () => setExpanded((current) => !current)];
}

export function SetupFailureDetails({
  details,
  expanded,
  onToggle,
}: {
  details: string;
  expanded: boolean;
  onToggle(): void;
}) {
  const shape = useShape();
  const detailsId = useId();
  return (
    <>
      <button
        aria-controls={detailsId}
        aria-expanded={expanded}
        className={focusRing(
          cn(
            'flex cursor-pointer items-center gap-1 self-start text-caption text-muted-foreground outline-none hover:text-foreground',
            shape.item,
          ),
        )}
        onClick={onToggle}
        type="button"
      >
        <ChevronRight
          aria-hidden
          className={cn('size-3.5 transition-transform duration-fast', expanded && 'rotate-90')}
        />
        <span>{expanded ? 'Hide details' : 'Show details'}</span>
      </button>
      <Disclosure id={detailsId} open={expanded}>
        <FailureLine
          announce={false}
          className="wrap-anywhere whitespace-pre-wrap"
          tone="capability"
        >
          {details}
        </FailureLine>
      </Disclosure>
    </>
  );
}
