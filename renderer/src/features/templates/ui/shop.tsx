import { splitTemplateShelf, type TemplateEntry } from '@/features/templates/domain/entry';

import { TemplateCard } from './card';
import { TemplatesIndexRecovery, type TemplatesRecovery } from './index-recovery';

/**
 * The shelf itself, in whichever frame is holding it.
 *
 * The band and the overlay are the same shop at two widths, so the grid is
 * container-driven rather than viewport-driven: a docked band and a
 * near-fullscreen overlay ask the same component for different columns without
 * either knowing about the other.
 */
export function TemplatesShop({
  addedDirs,
  entries,
  onOpen,
  recovery = null,
}: {
  addedDirs?: ReadonlySet<string> | undefined;
  entries: readonly TemplateEntry[];
  onOpen(entry: TemplateEntry): void;
  recovery?: TemplatesRecovery | null;
}) {
  const { shelfEntries } = splitTemplateShelf(entries);
  return (
    <div className="@container">
      <TemplatesIndexRecovery recovery={recovery} />
      <div className="grid grid-cols-1 gap-5 @xs:grid-cols-2 @md:grid-cols-3 @3xl:grid-cols-4">
        {shelfEntries.map((entry) => (
          <TemplateCard
            added={Boolean(addedDirs?.has(entry.dir.toLowerCase()))}
            entry={entry}
            key={entry.id}
            onOpen={onOpen}
          />
        ))}
      </div>
    </div>
  );
}
