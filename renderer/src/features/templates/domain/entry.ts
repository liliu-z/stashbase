/** One pluggable module in Templates: its cover, introduction, and folder target. */
export interface TemplateEntry {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly about: string | null;
  readonly dir: string;
  /** Already pointed at the daemon proxy or server origin. */
  readonly screenshot: string | null;
  readonly author: string | null;
  readonly authorUrl: string | null;
  readonly sourceUrl: string | null;
}

/** Canonical ID of the meta-template that guides users to build a custom template. */
const CUSTOM_TEMPLATE_ID = 'build-your-own-template';

/** Separates the custom-template builder from the ready-made shelf cards so
 *  Welcome and the Templates dialog surface it consistently in the header row. */
export function splitTemplateShelf(entries: readonly TemplateEntry[]): {
  readonly customEntry: TemplateEntry | null;
  readonly shelfEntries: readonly TemplateEntry[];
} {
  let customEntry: TemplateEntry | null = null;
  const shelfEntries: TemplateEntry[] = [];
  for (const entry of entries) {
    if (customEntry === null && entry.id === CUSTOM_TEMPLATE_ID) {
      customEntry = entry;
    } else {
      shelfEntries.push(entry);
    }
  }
  return { customEntry, shelfEntries };
}

/** Published values win; the bundled introduction and cover fill empty slots. */
export function enrichedFromSnapshot(
  entry: TemplateEntry,
  snapshot: readonly TemplateEntry[],
): TemplateEntry {
  const bundled = snapshot.find((candidate) => candidate.id === entry.id);
  if (!bundled) return entry;
  return {
    ...entry,
    about: entry.about ?? bundled.about,
    author: entry.author ?? bundled.author,
    authorUrl: entry.authorUrl ?? bundled.authorUrl,
    screenshot: entry.screenshot ?? bundled.screenshot,
    sourceUrl: entry.sourceUrl ?? bundled.sourceUrl,
  };
}
