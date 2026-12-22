import { Parser } from 'htmlparser2';
import { posix as path } from 'node:path';
import { openOoxmlArchive, type OoxmlArchive } from './ooxml-zip.mjs';

export interface DocxRelationship {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}

interface DocxHeaderFooterReference {
  type: 'header' | 'footer';
  id: string;
  variant: 'default' | 'first' | 'even';
}

export interface DocxSection {
  references: DocxHeaderFooterReference[];
  titlePage: boolean;
}

/** A header or footer together with the (1-based) sections that display it. */
export interface DocxSectionHeaderFooter {
  type: 'header' | 'footer';
  variant: 'default' | 'first' | 'even';
  text: string;
  partPath: string;
  sections: number[];
}

export interface DocxHeaderFooterState {
  headerFooters: DocxSectionHeaderFooter[];
  /** Distinct active header/footer XML part paths referenced by any section,
   *  including parts whose current text is empty or duplicates another part. */
  activePartPaths: string[];
  /** Cached XML strings already read while extracting header/footer text. */
  xmlByPart: Map<string, string | null>;
}

const MAX_DOCX_XML_ENTRY_BYTES = 8 * 1024 * 1024;
const MAX_DOCX_TOTAL_XML_BYTES = 32 * 1024 * 1024;
const MAX_HEADER_FOOTER_CHARS = 32_768;

function localName(tagName: string): string {
  const idx = tagName.indexOf(':');
  return idx >= 0 ? tagName.slice(idx + 1) : tagName;
}

function attrValue(attrs: Record<string, string>, name: string): string | undefined {
  if (Object.hasOwn(attrs, name)) return attrs[name];
  const suffix = `:${name}`;
  for (const key of Object.keys(attrs)) {
    if (key.endsWith(suffix)) return attrs[key];
  }
  return undefined;
}

function clampText(raw: string, maxChars: number): string {
  return raw.length > maxChars ? `${raw.slice(0, maxChars).trimEnd()}...` : raw;
}

export interface DocxPartReader {
  readXml(partPath: string): string | null;
  close(): void;
}

/**
 * Open a DOCX archive for bounded, central-directory-only XML reads.
 * Never inflates unrelated media entries (`word/media/*`).
 */
export function openDocxPartReader(source: string | Uint8Array): DocxPartReader {
  const archive: OoxmlArchive = openOoxmlArchive(source, {
    label: 'document',
    formatName: 'Word (.docx)',
  });
  let totalXmlBytes = 0;

  return {
    readXml(partPath: string): string | null {
      const remaining = MAX_DOCX_TOTAL_XML_BYTES - totalXmlBytes;
      if (remaining <= 0) {
        throw new Error('DOCX XML parts exceed the maximum extraction budget.');
      }
      const bytes = archive.readEntry(partPath, Math.min(MAX_DOCX_XML_ENTRY_BYTES, remaining));
      if (!bytes) return null;
      totalXmlBytes += bytes.length;
      return bytes.toString('utf8');
    },
    close(): void {
      archive.close();
    },
  };
}

export function readDocxPart(
  source: string | Uint8Array,
  partPath: string,
): string | null {
  const reader = openDocxPartReader(source);
  try {
    return reader.readXml(partPath);
  } finally {
    reader.close();
  }
}

/**
 * Resolve active headers and footers as Word displays them, deduplicating
 * shared text across sections while still returning every active part path so
 * callers can inspect pending revisions even in empty or duplicate-text parts.
 */
export function extractDocxHeaderFooterState(
  reader: Pick<DocxPartReader, 'readXml'>,
  documentXml: string,
): DocxHeaderFooterState {
  const xmlByPart = new Map<string, string | null>();
  const relationshipsXml = reader.readXml('word/_rels/document.xml.rels');

  if (!relationshipsXml) {
    return { headerFooters: [], activePartPaths: [], xmlByPart };
  }

  const relationshipMap = new Map(
    extractDocxRelationships(relationshipsXml).map((relationship) => [
      relationship.id,
      relationship,
    ]),
  );
  const sections = resolveDocxSectionReferences(
    extractDocxSections(documentXml),
  );
  const settingsXml = reader.readXml('word/settings.xml');
  const evenAndOdd = settingsXml ? hasEvenAndOddHeaders(settingsXml) : false;

  const textByPart = new Map<string, string>();
  const activeParts = new Set<string>();
  const groups = new Map<string, DocxSectionHeaderFooter>();

  sections.forEach((section, sectionIndex) => {
    for (const reference of section.references) {
      if (reference.variant === 'first' && !section.titlePage) continue;
      if (reference.variant === 'even' && !evenAndOdd) continue;

      const relationship = relationshipMap.get(reference.id);

      if (
        !relationship ||
        !relationship.type.endsWith(`/${reference.type}`) ||
        relationship.targetMode?.toLowerCase() === 'external'
      ) {
        continue;
      }

      const partPath = resolveDocxRelationshipTarget(
        'word/document.xml',
        relationship.target,
      );

      if (!partPath) continue;
      activeParts.add(partPath);

      let text = textByPart.get(partPath);

      if (text === undefined) {
        const xml = reader.readXml(partPath);
        xmlByPart.set(partPath, xml);
        text = xml === null ? '' : clampText(extractXmlText(xml), MAX_HEADER_FOOTER_CHARS);
        textByPart.set(partPath, text);
      }

      if (!text) continue;

      const key = `${reference.type}:${reference.variant}:${text}`;
      const existing = groups.get(key);

      if (existing) {
        if (!existing.sections.includes(sectionIndex + 1)) {
          existing.sections.push(sectionIndex + 1);
        }
      } else {
        groups.set(key, {
          type: reference.type,
          variant: reference.variant,
          text,
          partPath,
          sections: [sectionIndex + 1],
        });
      }
    }
  });

  return {
    headerFooters: Array.from(groups.values()),
    activePartPaths: Array.from(activeParts),
    xmlByPart,
  };
}

/**
 * Headers and footers as Word actually displays them, one entry per distinct
 * text, with the sections that use it.
 */
export function extractDocxSectionHeaderFooters(
  source: string | Uint8Array,
  documentXml: string,
): DocxSectionHeaderFooter[] {
  const reader = openDocxPartReader(source);
  try {
    return extractDocxHeaderFooterState(reader, documentXml).headerFooters;
  } finally {
    reader.close();
  }
}

export function hasEvenAndOddHeaders(settingsXml: string): boolean {
  let enabled = false;

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (localName(name) !== 'evenAndOddHeaders') return;
        enabled = !isOffValue(attrValue(attributes, 'val'));
      },
    },
    { xmlMode: true },
  );

  parser.write(settingsXml);
  parser.end();

  return enabled;
}

function isOffValue(value: string | undefined): boolean {
  const normalized = value?.toLowerCase();
  return normalized === '0' || normalized === 'false' || normalized === 'off';
}

export function extractDocxSections(xml: string): DocxSection[] {
  const sections: DocxSection[] = [];
  let currentSection: DocxSection | null = null;
  // `sectPrChange` and `pPrChange` hold historical section properties (such as
  // a deleted section break); ignore them so they never count as live sections.
  let skippedChangeDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        const tag = localName(name);
        if (tag === 'sectPrChange' || tag === 'pPrChange') {
          skippedChangeDepth += 1;
          return;
        }

        if (skippedChangeDepth > 0) {
          return;
        }

        if (tag === 'sectPr') {
          currentSection = {
            references: [],
            titlePage: false,
          };
          return;
        }

        if (!currentSection) {
          return;
        }

        if (tag === 'titlePg') {
          currentSection.titlePage = !isOffValue(attrValue(attributes, 'val'));
          return;
        }

        if (tag !== 'headerReference' && tag !== 'footerReference') {
          return;
        }

        const id = attributes['r:id'] ?? attrValue(attributes, 'id');
        const variant = attrValue(attributes, 'type');

        if (
          !id ||
          !variant ||
          (variant !== 'default' && variant !== 'first' && variant !== 'even')
        ) {
          return;
        }

        currentSection.references.push({
          type: tag === 'headerReference' ? 'header' : 'footer',
          id,
          variant,
        });
      },

      onclosetag(name) {
        const tag = localName(name);
        if (tag === 'sectPrChange' || tag === 'pPrChange') {
          skippedChangeDepth = Math.max(0, skippedChangeDepth - 1);
          return;
        }

        if (skippedChangeDepth > 0) {
          return;
        }

        if (tag === 'sectPr' && currentSection) {
          sections.push(currentSection);
          currentSection = null;
        }
      },
    },
    { xmlMode: true },
  );

  parser.write(xml);
  parser.end();

  return sections;
}

export function resolveDocxSectionReferences(
  sections: DocxSection[],
): DocxSection[] {
  const inheritedReferences = new Map<string, DocxHeaderFooterReference>();

  return sections.map((section) => {
    for (const reference of section.references) {
      const key = `${reference.type}:${reference.variant}`;
      inheritedReferences.set(key, reference);
    }

    return {
      references: Array.from(inheritedReferences.values()),
      titlePage: section.titlePage,
    };
  });
}

export function resolveDocxRelationshipTarget(
  sourcePart: string,
  target: string,
): string | null {
  const normalizedTarget = target.replace(/\\/g, '/');

  const resolvedPath = path.normalize(
    normalizedTarget.startsWith('/')
      ? normalizedTarget.slice(1)
      : path.join(path.dirname(sourcePart), normalizedTarget),
  );

  // Prevent paths from escaping the DOCX archive.
  if (
    resolvedPath === '..' ||
    resolvedPath.startsWith('../') ||
    path.isAbsolute(resolvedPath)
  ) {
    return null;
  }

  return resolvedPath;
}

export function extractDocxRelationships(xml: string): DocxRelationship[] {
  const relationships: DocxRelationship[] = [];

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (localName(name) !== 'Relationship') {
          return;
        }

        const id = attributes.Id ?? attributes.id;
        const type = attributes.Type ?? attributes.type;
        const target = attributes.Target ?? attributes.target;
        const targetMode = attributes.TargetMode ?? attributes.targetMode;

        if (!id || !type || !target) {
          return;
        }

        relationships.push({
          id,
          type,
          target,
          ...(targetMode ? { targetMode } : {}),
        });
      },
    },
    { xmlMode: true },
  );

  parser.write(xml);
  parser.end();

  return relationships;
}

/**
 * Current text of a WordprocessingML part (insertions kept, deletions and
 * move-sources dropped). Tabs and line breaks inside runs become whitespace,
 * and `mc:Fallback` copies of text boxes are skipped so text is not doubled.
 */
export function extractXmlText(xml: string): string {
  const textParts: string[] = [];
  let currentText = '';
  let insideText = false;
  let runDepth = 0;
  let fallbackDepth = 0;
  let deletedDepth = 0;

  const parser = new Parser(
    {
      onopentag(name) {
        const tag = localName(name);
        if (fallbackDepth > 0) {
          fallbackDepth += 1;
          return;
        }

        if (tag === 'Fallback') {
          fallbackDepth = 1;
          return;
        }

        if (tag === 'del' || tag === 'moveFrom') {
          deletedDepth += 1;
          return;
        }

        if (deletedDepth > 0) {
          return;
        }

        if (tag === 'r') {
          runDepth += 1;
        } else if (tag === 't') {
          insideText = true;
          currentText = '';
        } else if (runDepth > 0 && tag === 'tab') {
          textParts.push('\t');
        } else if (runDepth > 0 && (tag === 'br' || tag === 'cr')) {
          textParts.push('\n');
        }
      },

      ontext(text) {
        if (fallbackDepth === 0 && deletedDepth === 0 && insideText) {
          currentText += text;
        }
      },

      onclosetag(name) {
        const tag = localName(name);
        if (fallbackDepth > 0) {
          fallbackDepth -= 1;
          return;
        }

        if (tag === 'del' || tag === 'moveFrom') {
          deletedDepth = Math.max(0, deletedDepth - 1);
          return;
        }

        if (deletedDepth > 0) {
          return;
        }

        if (tag === 'r') {
          runDepth = Math.max(0, runDepth - 1);
        }

        if (tag === 't') {
          textParts.push(currentText);
          currentText = '';
          insideText = false;
        }

        if (tag === 'p') {
          textParts.push('\n');
        }
      },
    },
    { xmlMode: true },
  );

  parser.write(xml);
  parser.end();

  return textParts.join('').trim();
}

/**
 * Count substantive pending Word tracked changes (`ins`, `del`, `moveTo`,
 * `moveFrom`) in a WordprocessingML part. Formatting-only, paragraph-mark, and
 * `mc:Fallback` revisions are ignored, and nested revisions (such as text
 * inserted then deleted) are counted once.
 */
export function countPendingTrackedRevisions(xml: string): number {
  let count = 0;
  let fallbackDepth = 0;
  let insideText = false;
  let textElement = '';
  const revisionStack: Array<{ kind: 'inserted' | 'deleted'; hasText: boolean }> = [];

  const parser = new Parser(
    {
      onopentag(name) {
        const tag = localName(name);
        if (fallbackDepth > 0) {
          fallbackDepth += 1;
          return;
        }

        if (tag === 'Fallback') {
          fallbackDepth = 1;
          return;
        }

        if (tag === 'ins' || tag === 'moveTo' || tag === 'del' || tag === 'moveFrom') {
          const parent = revisionStack[revisionStack.length - 1];
          const kind =
            parent?.kind === 'deleted' || tag === 'del' || tag === 'moveFrom'
              ? 'deleted'
              : 'inserted';
          revisionStack.push({ kind, hasText: false });
          return;
        }

        if (revisionStack.length === 0) return;

        if (tag === 't') {
          insideText = true;
          textElement = tag;
        } else if (tag === 'delText') {
          const top = revisionStack[revisionStack.length - 1];
          if (top?.kind === 'deleted') {
            insideText = true;
            textElement = tag;
          }
        }
      },

      ontext(text) {
        if (fallbackDepth === 0 && insideText && text.trim()) {
          const top = revisionStack[revisionStack.length - 1];
          if (top) top.hasText = true;
        }
      },

      onclosetag(name) {
        const tag = localName(name);
        if (fallbackDepth > 0) {
          fallbackDepth -= 1;
          return;
        }

        if (insideText && tag === textElement) {
          insideText = false;
          textElement = '';
          return;
        }

        if (tag === 'ins' || tag === 'moveTo' || tag === 'del' || tag === 'moveFrom') {
          const frame = revisionStack.pop();
          if (frame?.hasText) {
            count += 1;
          }
        }
      },
    },
    { xmlMode: true },
  );

  parser.write(xml);
  parser.end();

  return count;
}
