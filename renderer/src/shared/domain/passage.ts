/** The most selected text one passage carries: about 1,000 words. Documents
 *  chooses a passage and the Agent sends it, so both read this one limit. */
export const PASSAGE_QUOTE_LIMIT = 6_000;

/** Maximum length for a heading/section label carried beside a quoted passage. */
const PASSAGE_SECTION_MAX = 256;

/** Structured source locator attached to a quoted passage or page citation. */
export interface PassageLocation {
  pdfPage?: number | undefined;
  pdfPageEnd?: number | undefined;
  slide?: number | undefined;
  section?: string | undefined;
}

function positivePage(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 1 && value <= 100_000
    ? value
    : undefined;
}

/** Normalize optional locator fields so invalid or empty values never leak into keys or wire text. */
export function normalizePassageLocation(
  location?: PassageLocation | null,
): PassageLocation | undefined {
  if (!location) return undefined;
  const pdfPage = positivePage(location.pdfPage);
  const rawEnd = positivePage(location.pdfPageEnd);
  const pdfPageEnd =
    pdfPage !== undefined && rawEnd !== undefined && rawEnd > pdfPage ? rawEnd : undefined;
  const slide = positivePage(location.slide);
  const sectionText = location.section
    ?.replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const section = sectionText ? sectionText.slice(0, PASSAGE_SECTION_MAX) : undefined;
  if (pdfPage === undefined && slide === undefined && section === undefined) return undefined;
  return {
    ...(pdfPage !== undefined ? { pdfPage } : {}),
    ...(pdfPageEnd !== undefined ? { pdfPageEnd } : {}),
    ...(slide !== undefined ? { slide } : {}),
    ...(section !== undefined ? { section } : {}),
  };
}

/** Compact chip badge (e.g. `p.4`, `p.4–5`, `Slide 3`, or section name). */
export function formatPassageLocationBadge(location?: PassageLocation): string | null {
  const normalized = normalizePassageLocation(location);
  if (!normalized) return null;
  if (normalized.pdfPage !== undefined) {
    return normalized.pdfPageEnd !== undefined
      ? `p.${normalized.pdfPage}–${normalized.pdfPageEnd}`
      : `p.${normalized.pdfPage}`;
  }
  if (normalized.slide !== undefined) return `Slide ${normalized.slide}`;
  if (normalized.section !== undefined) return normalized.section;
  return null;
}

/** Wire suffix appended to `- <path>` inside `Selected passages:` blocks and parsed on history replay. */
export function formatPassageLocationWire(location?: PassageLocation): string | null {
  const normalized = normalizePassageLocation(location);
  if (!normalized) return null;
  if (normalized.pdfPage !== undefined) {
    return normalized.pdfPageEnd !== undefined
      ? `pages ${normalized.pdfPage}-${normalized.pdfPageEnd}`
      : `page ${normalized.pdfPage}`;
  }
  if (normalized.slide !== undefined) return `slide ${normalized.slide}`;
  if (normalized.section !== undefined) return `section: ${normalized.section}`;
  return null;
}

/** Deterministic key fragment differentiating identical quotes at distinct source locations. */
export function passageLocationKey(location?: PassageLocation): string {
  const normalized = normalizePassageLocation(location);
  if (!normalized) return '';
  if (normalized.pdfPage !== undefined) {
    return normalized.pdfPageEnd !== undefined
      ? `pdf:${normalized.pdfPage}-${normalized.pdfPageEnd}`
      : `pdf:${normalized.pdfPage}`;
  }
  if (normalized.slide !== undefined) return `slide:${normalized.slide}`;
  if (normalized.section !== undefined) return `section:${normalized.section}`;
  return '';
}
