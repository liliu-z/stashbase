/** Seasonal Holiday Card entry rendered in the Welcome screen's Start a project
 *  column: the traditional red-and-green watercolor greeting card cover with a
 *  gentle levitating float and quiet italic invitation while unopened. */
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

import './holiday-card.css';
import holidayCardIllustration from './holiday-card-illustration.webp';

export function HolidayCardEntry({
  disabled,
  name,
  onOpen,
  unopened,
}: {
  disabled: boolean;
  name: string;
  onOpen: (() => void) | undefined;
  unopened: boolean;
}) {
  const shape = useShape();

  return (
    <button
      aria-label={`Create ${name} project`}
      className={cn(
        'holiday-card-trigger relative inline-flex shrink-0 cursor-pointer items-center justify-center self-start outline-none disabled:pointer-events-none disabled:opacity-50 @min-[24rem]:mr-5 @min-[24rem]:self-center @min-[28rem]:mr-12',
        shape.panel,
        focusRing(),
      )}
      disabled={disabled || !onOpen}
      onClick={onOpen}
      type="button"
    >
      <span className="holiday-card-wrap" data-unopened={unopened}>
        <span className="holiday-card-float-shell">
          <img
            alt=""
            aria-hidden="true"
            className="holiday-card-art pointer-events-none select-none"
            decoding="async"
            draggable={false}
            src={holidayCardIllustration}
          />
        </span>
        <span aria-hidden="true" className="holiday-card-ground" />
        {unopened && (
          <span aria-hidden="true" className="holiday-card-caption">
            A card for you
          </span>
        )}
      </span>
    </button>
  );
}
