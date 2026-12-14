import { LoaderCircle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { SignInPageLink } from '@/shared/ui/sign-in-page-link';

/** The browser half of a sign-in: centered waiting surface matching the modal
 *  header, the fallback page link, and a full-width action to stop waiting. */
export function BrowserWait({
  url,
  onOpen,
  onStop,
}: {
  url: string | null;
  onOpen(url: string): void;
  onStop: (() => void) | null;
}) {
  const shape = useShape();
  return (
    <div className="flex flex-col gap-3">
      <div
        className={cn(
          'flex flex-col items-center gap-2 border border-border bg-surface-3 px-4 py-5 text-center',
          shape.input,
        )}
      >
        <LoaderCircle
          aria-hidden="true"
          className="size-5 text-muted-foreground motion-safe:animate-spin"
        />
        <p className="text-body font-medium text-foreground" role="status">
          Finish signing in to StashBase in your browser.
        </p>
        {url && <SignInPageLink url={url} onOpen={onOpen} />}
      </div>
      {onStop && (
        <Button className="w-full" onClick={onStop} variant="tertiary">
          Cancel
        </Button>
      )}
    </div>
  );
}
