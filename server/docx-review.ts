/**
 * Review context for DOCX search and Agent reads.
 *
 * Mammoth's body Markdown only shows current wording and has no headers,
 * footers or revision history. This builds two extra, clearly labelled
 * Markdown sections that are appended after the body:
 *
 *   ## Headers and footers
 *   ## Pending revisions (tracked changes, not accepted)
 *
 * Both are derived from the original file and never modify it.
 */
import {
  extractDocxSectionHeaderFooters,
  extractTrackedRevisionGroups,
  readDocxPart,
  type DocxRevisionGroup,
  type DocxSectionHeaderFooter,
} from './docx-xml.ts';

const MAX_CONTEXT_CHARS = 500;

const VARIANT_LABEL: Record<DocxSectionHeaderFooter['variant'], string> = {
  default: 'default',
  first: 'first page',
  even: 'even pages',
};

/** [1, 2, 3, 5] -> "sections 1-3, 5" */
export function formatSectionList(sections: readonly number[]): string {
  const sorted = Array.from(new Set(sections)).sort((a, b) => a - b);
  const parts: string[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const start = sorted[i]!;
    let end = start;
    while (sorted[i + 1] === end + 1) {
      end += 1;
      i += 1;
    }
    parts.push(end === start ? `${start}` : `${start}-${end}`);
  }

  const plural = sorted.length > 1 || parts.some((part) => part.includes('-'));
  return `${plural ? 'sections' : 'section'} ${parts.join(', ')}`;
}

function headerFooterLabel(item: DocxSectionHeaderFooter): string {
  const role = item.type === 'header' ? 'Header' : 'Footer';
  return `${role} (${VARIANT_LABEL[item.variant]}), ${formatSectionList(item.sections)}`;
}

function oneLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function shorten(raw: string): string {
  return raw.length > MAX_CONTEXT_CHARS
    ? `${raw.slice(0, MAX_CONTEXT_CHARS).trimEnd()}...`
    : raw;
}

function formatChange(change: DocxRevisionGroup['changes'][number]): string {
  const label = change.kind === 'inserted' ? 'Inserted' : 'Deleted';
  const who = [change.author, change.date?.slice(0, 10)].filter(Boolean).join(', ');
  return `- ${label}: ${oneLine(change.text)}${who ? ` (${who})` : ''}`;
}

export function buildDocxReviewMarkdown(docxBuffer: Buffer): string {
  const documentXml = readDocxPart(docxBuffer, 'word/document.xml');
  if (!documentXml) return '';

  const blocks: string[] = [];
  const headerFooters = extractDocxSectionHeaderFooters(docxBuffer, documentXml);

  if (headerFooters.length > 0) {
    blocks.push('## Headers and footers');
    for (const item of headerFooters) {
      blocks.push(`### ${headerFooterLabel(item)}\n\n${item.text}`);
    }
  }

  const scopes: Array<{ label: string; groups: DocxRevisionGroup[] }> = [
    { label: 'Document body', groups: extractTrackedRevisionGroups(documentXml) },
  ];
  for (const item of headerFooters) {
    const xml = readDocxPart(docxBuffer, item.partPath);
    if (xml === null) continue;
    scopes.push({
      label: headerFooterLabel(item),
      groups: extractTrackedRevisionGroups(xml),
    });
  }

  const revisionBlocks: string[] = [];
  let revisionNumber = 0;
  for (const scope of scopes) {
    for (const group of scope.groups) {
      revisionNumber += 1;
      const lines = [
        `### Revision ${revisionNumber} (${scope.label})`,
        ...group.changes.map(formatChange),
      ];
      const context = shorten(group.currentText);
      if (context) lines.push(`- Current paragraph: ${context}`);
      revisionBlocks.push(lines.join('\n'));
    }
  }

  if (revisionBlocks.length > 0) {
    blocks.push(
      '## Pending revisions (tracked changes, not accepted)',
      'These Word revisions are still pending. The document text above shows the current wording. ' +
        'Deleted text is listed here only as the former wording.',
      ...revisionBlocks,
    );
  }

  return blocks.join('\n\n');
}