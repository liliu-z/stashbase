type TemplatePlacement = 'shelf' | 'welcome-card';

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
  /** Where the template appears (`welcome-card` puts it in Start a project instead of the shelf). */
  readonly placement?: TemplatePlacement | undefined;
  /** Optional relative HTML dashboard inside the module folder (e.g. `index.html`). */
  readonly dashboard?: string | null | undefined;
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
    dashboard: entry.dashboard ?? bundled.dashboard,
    placement: entry.placement ?? bundled.placement,
    screenshot: entry.screenshot ?? bundled.screenshot,
    sourceUrl: entry.sourceUrl ?? bundled.sourceUrl,
  };
}
