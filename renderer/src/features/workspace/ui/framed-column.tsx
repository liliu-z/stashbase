/** Twin paper card shared by the Welcome screen's Get started and Recent projects columns. */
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
  /** Optional custom header row (e.g., inline filter) replacing the default title row. */
  header?: ReactNode;
  title: string;
}) {
  const shape = useShape();
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col overflow-hidden border border-border bg-surface-3 shadow-surface-2',
        shape.panel,
      )}
    >
      {header ?? (
        <div className="flex h-10 shrink-0 items-center justify-between gap-3 px-5 pt-2">
          <h2 className="text-caption font-medium text-muted-foreground">{title}</h2>
          {action && <div className="-mr-1.5 flex items-center">{action}</div>}
        </div>
      )}
      {children}
    </div>
  );
}
