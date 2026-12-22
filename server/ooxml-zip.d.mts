export const DEFAULT_MAX_OOXML_FILE_BYTES: number;

export interface OoxmlArchiveOptions {
  label?: string;
  formatName?: string;
  maxFileBytes?: number;
  tooLargeMessage?: string;
  legacyMessage?: string;
}

export interface OoxmlArchive {
  readonly size: number;
  hasEntry(entryName: string): boolean;
  listEntries(): string[];
  readEntry(entryName: string, maxBytes: number): Buffer | null;
  close(): void;
}

export function normalizeZipEntryName(raw: string): string;
export function openOoxmlArchive(source: string | Uint8Array, options?: OoxmlArchiveOptions): OoxmlArchive;
