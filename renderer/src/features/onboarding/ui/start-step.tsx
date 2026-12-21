/**
 * Step 1: Ask whether the user wants to create a new project or open an
 * existing folder.
 */
import { ChevronRight, FolderOpen, FolderPlus, LoaderCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { Logo } from '@/shared/brand/logo';
import { FailureLine } from '@/shared/ui/failure-notice';

export interface StartStepProps {
  readonly openingExisting: boolean;
  readonly openFailure: string | null;
  onOpenExisting(): void;
  onCreateNew(): void;
  onSkip(): void;
}

export function StartStep({
  openingExisting,
  openFailure,
  onOpenExisting,
  onCreateNew,
  onSkip,
}: StartStepProps) {
  const shape = useShape();

  return (
    <div className="flex flex-col">
      <div className="pr-8">
        <div className="flex items-center gap-2">
          <Logo
            aria-hidden="true"
            className="h-4 w-auto shrink-0"
            strokeScale={1.1}
            viewBox="88 47 352 392"
          />
          <DialogTitle>Welcome to StashBase</DialogTitle>
        </div>
        <DialogDescription className="mt-1">How would you like to start?</DialogDescription>
      </div>

      <div
        className={cn(
          'mt-5 flex flex-col divide-y divide-border overflow-hidden border border-border bg-surface-1',
          shape.panel,
        )}
      >
        <button
          className={cn(
            'group flex w-full cursor-pointer items-center gap-3.5 px-4 py-3.5 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-60',
            focusRing(),
          )}
          disabled={openingExisting}
          onClick={onCreateNew}
          type="button"
        >
          <span
            className={cn(
              'flex size-8 shrink-0 items-center justify-center bg-hover text-foreground',
              shape.chip,
            )}
          >
            <FolderPlus aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-body font-medium text-foreground">
              Create a new project
            </span>
            <span className="mt-0.5 block text-caption text-muted-foreground">
              Set up a new workspace, with optional templates.
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground/60 transition-[color,transform] duration-fast group-hover:translate-x-0.5 group-hover:text-foreground"
            strokeWidth={1.75}
          />
        </button>

        <button
          className={cn(
            'group flex w-full cursor-pointer items-center gap-3.5 px-4 py-3.5 text-left transition-colors duration-fast outline-none hover:bg-hover disabled:pointer-events-none disabled:opacity-60',
            focusRing(),
          )}
          disabled={openingExisting}
          onClick={onOpenExisting}
          type="button"
        >
          <span
            className={cn(
              'flex size-8 shrink-0 items-center justify-center bg-hover text-foreground',
              shape.chip,
            )}
          >
            {openingExisting ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-4 motion-safe:animate-spin"
                strokeWidth={1.75}
              />
            ) : (
              <FolderOpen aria-hidden="true" className="size-4" strokeWidth={1.75} />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-body font-medium text-foreground">
              Open an existing folder
            </span>
            <span className="mt-0.5 block text-caption text-muted-foreground">
              Jump right into a folder you already have.
            </span>
          </span>
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground/60 transition-[color,transform] duration-fast group-hover:translate-x-0.5 group-hover:text-foreground"
            strokeWidth={1.75}
          />
        </button>
      </div>

      {openFailure && (
        <FailureLine className="mt-3" tone="capability">
          {openFailure}
        </FailureLine>
      )}

      <div className="mt-4 flex items-center justify-end">
        <Button
          disabled={openingExisting}
          onClick={onSkip}
          size="compact"
          type="button"
          variant="ghost"
        >
          Skip
        </Button>
      </div>
    </div>
  );
}
