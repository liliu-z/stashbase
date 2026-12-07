/** Full-pane neutral drop veil shown while dragging a local folder over Welcome. */
import { FolderUp } from 'lucide-react';

import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function FolderDropOverlay() {
  const shape = useShape();
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-50 bg-surface-1/90 p-4 backdrop-blur-[2px]"
      data-testid="welcome-drop-veil"
    >
      <div
        className={cn(
          'flex h-full w-full flex-col items-center justify-center gap-3 border border-dashed border-border bg-hover text-center',
          shape.card,
        )}
      >
        <div
          className={cn(
            'flex size-12 items-center justify-center border border-border bg-surface-2 text-muted-foreground',
            shape.card,
          )}
        >
          <FolderUp className="size-6" strokeWidth={1.5} />
        </div>
        <div className="flex flex-col gap-1">
          <p className="text-title font-semibold text-foreground">Drop a folder to open it</p>
          <p className="text-caption text-muted-foreground">
            Release to open this local directory as a StashBase project.
          </p>
        </div>
      </div>
    </div>
  );
}
