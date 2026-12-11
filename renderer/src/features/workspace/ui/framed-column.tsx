/** Titled paper card shared by the Welcome screen's Get started and Recent projects columns. */
import type { ReactNode } from 'react';

import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function FramedColumn({
  action,
  children,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  title: string;
}) {
  const shape = useShape();
  return (
    <div className="flex min-w-0 flex-col">
      <div className="mb-2.5 flex min-h-7 items-center justify-between gap-3">
        <h2 className="text-subtitle font-medium text-foreground">{title}</h2>
        {action}
      </div>
      <div
        className={cn(
          'flex min-w-0 flex-1 flex-col overflow-hidden border border-border bg-surface-3 shadow-surface-2',
          shape.card,
        )}
      >
        {children}
      </div>
    </div>
  );
}
