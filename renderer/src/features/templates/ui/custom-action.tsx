import { ArrowRight } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { TemplateEntry } from '@/features/templates/domain/entry';

/** Right-aligned header link for the custom-template builder, keeping the
 *  card grid focused on ready-made workflows. */
export function CustomTemplateAction({
  added = false,
  entry,
  onOpen,
}: {
  added?: boolean;
  entry: TemplateEntry;
  onOpen(entry: TemplateEntry): void;
}) {
  return (
    <Button
      className="shrink-0 px-1.5"
      onClick={() => onOpen(entry)}
      size="compact"
      title={entry.description}
      trailingIcon={ArrowRight}
      variant="ghost"
    >
      Build your own
      {added && <span className="ml-1.5 text-caption text-muted-foreground">Added</span>}
    </Button>
  );
}
