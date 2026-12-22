/**
 * Review context for DOCX search and Agent reads.
 *
 * Mammoth's body Markdown only shows current wording and omits headers,
 * footers, and whether unaccepted tracked changes remain in the document.
 * This builds optional labelled Markdown sections appended after the body:
 *
 *   ## Headers and footers
 *   ## Review notice
 *
 * Deleted tracked-change wording is intentionally omitted so former text does
 * not pollute ordinary keyword search; the review notice alerts readers and
 * Agents that unaccepted Word revisions exist. Original files are never altered.
 */
import {
  countPendingTrackedRevisions,
  extractDocxHeaderFooterState,
  openDocxPartReader,
  type DocxSectionHeaderFooter,
} from './docx-xml.ts';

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

export function buildDocxReviewMarkdown(source: string | Uint8Array): string {
  const reader = openDocxPartReader(source);
  try {
    const documentXml = reader.readXml('word/document.xml');
    if (!documentXml) return '';

    const blocks: string[] = [];
    const { headerFooters, activePartPaths, xmlByPart } = extractDocxHeaderFooterState(
      reader,
      documentXml,
    );

    if (headerFooters.length > 0) {
      blocks.push('## Headers and footers');
      for (const item of headerFooters) {
        blocks.push(`### ${headerFooterLabel(item)}\n\n${item.text}`);
      }
    }

    let pendingRevisions = countPendingTrackedRevisions(documentXml);
    for (const partPath of activePartPaths) {
      const xml = xmlByPart.has(partPath) ? xmlByPart.get(partPath) : reader.readXml(partPath);
      if (xml) {
        pendingRevisions += countPendingTrackedRevisions(xml);
      }
    }

    if (pendingRevisions > 0) {
      const countLabel =
        pendingRevisions === 1
          ? '1 pending tracked change'
          : `${pendingRevisions} pending tracked changes`;
      blocks.push(
        '## Review notice',
        `This document has ${countLabel} in Word (not yet accepted). ` +
          'The text above shows the current wording; review or accept changes in Word before treating it as final.',
      );
    }

    return blocks.join('\n\n');
  } finally {
    reader.close();
  }
}
