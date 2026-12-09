/** Framed card shared by the Welcome screen's Get started and Recent projects columns. */
import type { ReactNode } from 'react';

import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function FramedColumn({
  action,
  children,
  header,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  /** Optional custom header row (exact h-11 height) replacing the default title row. */
  header?: ReactNode;
  title: string;
}) {
  const shape = useShape();
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col border border-border bg-surface-2 shadow-surface-2',
        shape.card,
      )}
    >
      {header ?? (
        <div className="flex min-h-11 items-center justify-between gap-3 border-b border-border px-4 py-2">
          <h2 className="text-caption font-medium tracking-wide text-muted-foreground uppercase">
            {title}
          </h2>
          {action}
        </div>
      )}
      {children}
    </div>
  );
}
