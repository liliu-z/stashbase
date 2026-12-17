/** Neutral drop target shown over Welcome while dragging a local folder. */
import { Elevated } from '@/components/ui/elevated';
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
      <Elevated
        className={cn('flex flex-col items-center gap-1 px-5 py-3.5 text-center', shape.card)}
        offset={2}
        shadowLevel={3}
      >
        <p className="text-title font-medium text-foreground">Drop a folder to open it</p>
        <p className="text-caption text-muted-foreground">
          Release to open this local directory as a StashBase project.
        </p>
      </Elevated>
    </div>
  );
}
