/** One cover with the same frame in loaded, missing, and retry states. */
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

import { TemplateImage } from './image';

export function TemplateScreenshot({
  name,
  screenshot,
}: {
  name: string;
  screenshot: string | null;
}) {
  const shape = useShape();
  return (
    <div
      className={cn(
        // Covers are drawn at 16:9, the same frame as the shelf's cards.
        'relative flex aspect-video w-full items-center justify-center overflow-hidden border border-border',
        screenshot ? 'bg-template-cover-top' : 'border-dashed bg-surface-3',
        shape.panel,
      )}
    >
      {screenshot ? (
        <TemplateImage
          key={screenshot}
          retryable
          alt={`${name} cover`}
          className="absolute inset-0 size-full object-cover"
          src={screenshot}
        />
      ) : (
        <p className="m-0 max-w-xs text-center text-caption text-muted-foreground">
          The cover for this project isn’t published yet.
        </p>
      )}
    </div>
  );
}
