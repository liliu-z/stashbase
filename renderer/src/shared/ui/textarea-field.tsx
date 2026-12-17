/** Outline multi-line text field matching `InputField` (`resting="outline"`). */
import { forwardRef, type TextareaHTMLAttributes } from 'react';

import { FOCUS_RING_FALLBACK, FOCUS_RING_TINT } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export interface TextareaFieldProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Highlights the outline in the destructive tone when a field error stands. */
  invalid?: boolean;
  /** Optional class name for the outer frame (width, padding, background). */
  frameClassName?: string | undefined;
}

export const TextareaField = forwardRef<HTMLTextAreaElement, TextareaFieldProps>(
  ({ className, frameClassName, invalid = false, ...props }, ref) => {
    const shape = useShape();
    return (
      <div
        className={cn(
          'relative w-full bg-transparent ring-1 transition-all duration-fast focus-within:bg-card',
          shape.input,
          FOCUS_RING_FALLBACK,
          invalid
            ? 'ring-destructive focus-within:ring-destructive'
            : cn('ring-border hover:ring-foreground/25', FOCUS_RING_TINT),
          frameClassName,
        )}
      >
        <textarea
          ref={ref}
          aria-invalid={invalid || undefined}
          className={cn(
            'block w-full resize-none bg-transparent px-3 py-2 text-body text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-50',
            className,
          )}
          {...props}
        />
      </div>
    );
  },
);

TextareaField.displayName = 'TextareaField';
