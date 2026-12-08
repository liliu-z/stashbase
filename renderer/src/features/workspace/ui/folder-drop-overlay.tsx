/** Neutral drop target shown over Welcome while dragging a local folder. */
import { DROP_TARGET } from '@/lib/local/drop-target';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function FolderDropOverlay() {
  const shape = useShape();
  return (
    <div
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute inset-2 z-40 flex items-center justify-center p-4',
        DROP_TARGET,
        shape.card,
      )}
      data-testid="welcome-drop-veil"
    >
      <div
        className={cn(
          'flex flex-col items-center gap-1 border border-border bg-surface-2 px-5 py-3.5 text-center shadow-surface-3',
          shape.card,
        )}
      >
        <p className="text-title font-medium text-foreground">Drop a folder to open it</p>
        <p className="text-caption text-muted-foreground">
          Release to open this local directory as a StashBase project.
        </p>
      </div>
    </div>
  );
}
