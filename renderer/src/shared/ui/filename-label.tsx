import type { HTMLAttributes } from 'react';

import { cn } from '@/lib/utils';
import { splitFilenameTail } from '@/shared/utils/filename-display';

/**
 * Single-line filename or folder label that keeps both the start and the
 * distinguishing suffix (such as `-2026-v2.pdf`) visible when constrained.
 * All characters remain in the DOM for assistive tech, copy, and find-in-page.
 */
export function FilenameLabel({
  className,
  name,
  ...props
}: HTMLAttributes<HTMLSpanElement> & { name: string }) {
  const parts = splitFilenameTail(name);
  if (!parts) {
    return (
      <span {...props} className={cn('block min-w-0 truncate', className)}>
        {name}
      </span>
    );
  }
  return (
    <span {...props} className={cn('flex min-w-0 whitespace-nowrap', className)}>
      <span className="min-w-0 truncate">{parts.head}</span>
      <span className="shrink-0">{parts.tail}</span>
    </span>
  );
}
