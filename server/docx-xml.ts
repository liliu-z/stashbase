import * as XLSX from "xlsx";
import { Parser } from "htmlparser2";
import { posix as path } from "node:path";

export interface DocxRelationship {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}
interface DocxHeaderFooterReference {
  type: "header" | "footer";
  id: string;
  variant: "default" | "first" | "even";
}
interface DocxHeaderFooterContent {
  type: "header" | "footer";
  variant: "default" | "first" | "even";
  text: string;
  partPath: string;
}
export interface DocxSection {
  references: DocxHeaderFooterReference[];
  titlePage: boolean;
}
/** A header or footer together with the (1-based) sections that display it. */
export interface DocxSectionHeaderFooter extends DocxHeaderFooterContent {
  sections: number[];
}
interface DocxTrackedRevision {
  kind: "inserted" | "deleted";
  text: string;
  author?: string;
  date?: string;
  id?: string;
}
/** All pending revisions found inside one paragraph, plus the paragraph's current text. */
export interface DocxRevisionGroup {
  /** 1-based position of the paragraph in the XML part (document order). */
  paragraph: number;
  /** Current wording of the paragraph (insertions kept, deletions removed). */
  currentText: string;
  changes: DocxTrackedRevision[];
}

type ZipContainer = ReturnType<typeof XLSX.CFB.read>;

// Parsing the zip is the expensive part, so do it once per buffer.
const zipCache = new WeakMap<Buffer, ZipContainer>();

function openDocxZip(docxBuffer: Buffer): ZipContainer {
  let zip = zipCache.get(docxBuffer);
  if (!zip) {
    zip = XLSX.CFB.read(docxBuffer, { type: "buffer" });
    zipCache.set(docxBuffer, zip);
  }
  return zip;
}

export function readDocxPart(
  docxBuffer: Buffer,
  partPath: string,
): string | null {
  const zip = openDocxZip(docxBuffer);

  const normalizedPath = partPath.replace(/\\/g, "/").replace(/^\/+/, "");

  const index = zip.FullPaths.findIndex((zipPath: string) => {
    const normalizedZipPath = zipPath.replace(/\\/g, "/").replace(/^\/+/, "");

    return (
      normalizedZipPath === normalizedPath ||
      normalizedZipPath.endsWith(`/${normalizedPath}`)
    );
  });

  if (index === -1) {
    return null;
  }

  const content = zip.FileIndex[index]?.content;

  if (!content) {
    return null;
  }

  return Buffer.isBuffer(content)
    ? content.toString("utf8")
    : Buffer.from(content).toString("utf8");
}

/**
 * Headers and footers as Word actually displays them, one entry per distinct
 * text, with the sections that use it. Handles inheritance between sections,
 * the "different first page" flag and the "different odd & even" setting, and
 * merges identical text that Word stores in several header parts.
 */
export function extractDocxSectionHeaderFooters(
  docxBuffer: Buffer,
  documentXml: string,
): DocxSectionHeaderFooter[] {
  const relationshipsXml = readDocxPart(
    docxBuffer,
    "word/_rels/document.xml.rels",
  );

  if (!relationshipsXml) {
    return [];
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
  const settingsXml = readDocxPart(docxBuffer, "word/settings.xml");
  const evenAndOdd = settingsXml ? hasEvenAndOddHeaders(settingsXml) : false;

  const textByPart = new Map<string, string>();
  const groups = new Map<string, DocxSectionHeaderFooter>();

  sections.forEach((section, sectionIndex) => {
    for (const reference of section.references) {
      if (reference.variant === "first" && !section.titlePage) continue;
      if (reference.variant === "even" && !evenAndOdd) continue;

      const relationship = relationshipMap.get(reference.id);

      if (
        !relationship ||
        !relationship.type.endsWith(`/${reference.type}`) ||
        relationship.targetMode === "External"
      ) {
        continue;
      }

      const partPath = resolveDocxRelationshipTarget(
        "word/document.xml",
        relationship.target,
      );

      if (!partPath) continue;

      let text = textByPart.get(partPath);

      if (text === undefined) {
        const xml = readDocxPart(docxBuffer, partPath);
        text = xml === null ? "" : extractXmlText(xml);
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

  return Array.from(groups.values());
}

export function hasEvenAndOddHeaders(settingsXml: string): boolean {
  let enabled = false;

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (name !== "w:evenAndOddHeaders") return;
        enabled = !isOffValue(attributes["w:val"]);
      },
    },
    { xmlMode: true },
  );

  parser.write(settingsXml);
  parser.end();

  return enabled;
}

function isOffValue(value: string | undefined): boolean {
  return value === "0" || value === "false" || value === "off";
}

export function extractDocxSections(xml: string): DocxSection[] {
  const sections: DocxSection[] = [];
  let currentSection: DocxSection | null = null;
  // `w:sectPrChange` holds the *old* section properties, which must not
  // replace the real ones (it even contains a nested `w:sectPr`).
  let sectionChangeDepth = 0;

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (name === "w:sectPrChange") {
          sectionChangeDepth += 1;
          return;
        }

        if (sectionChangeDepth > 0) {
          return;
        }

        if (name === "w:sectPr") {
          currentSection = {
            references: [],
            titlePage: false,
          };
          return;
        }

        if (!currentSection) {
          return;
        }

        if (name === "w:titlePg") {
          currentSection.titlePage = !isOffValue(attributes["w:val"]);
          return;
        }

        if (name !== "w:headerReference" && name !== "w:footerReference") {
          return;
        }

        const id = attributes["r:id"];
        const variant = attributes["w:type"];

        if (
          !id ||
          !variant ||
          !["default", "first", "even"].includes(variant)
        ) {
          return;
        }

        currentSection.references.push({
          type: name === "w:headerReference" ? "header" : "footer",
          id,
          variant: variant as "default" | "first" | "even",
        });
      },

      onclosetag(name) {
        if (name === "w:sectPrChange") {
          sectionChangeDepth = Math.max(0, sectionChangeDepth - 1);
          return;
        }

        if (sectionChangeDepth > 0) {
          return;
        }

        if (name === "w:sectPr" && currentSection) {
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
  const normalizedTarget = target.replace(/\\/g, "/");

  const resolvedPath = path.normalize(
    normalizedTarget.startsWith("/")
      ? normalizedTarget.slice(1)
      : path.join(path.dirname(sourcePart), normalizedTarget),
  );

  // Prevent paths from escaping the DOCX archive.
  if (
    resolvedPath === ".." ||
    resolvedPath.startsWith("../") ||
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
        if (name !== "Relationship") {
          return;
        }

        const { Id, Type, Target, TargetMode } = attributes;

        if (!Id || !Type || !Target) {
          return;
        }

        relationships.push({
          id: Id,
          type: Type,
          target: Target,
          ...(TargetMode ? { targetMode: TargetMode } : {}),
        });
      },
    },
    {
      xmlMode: true,
    },
  );

  parser.write(xml);
  parser.end();

  return relationships;
}

/**
 * Current text of a WordprocessingML part (insertions kept, deletions
 * dropped). Tabs and line breaks inside runs become whitespace, and the
 * `mc:Fallback` copy of text boxes is skipped so their text is not doubled.
 */
export function extractXmlText(xml: string): string {
  const textParts: string[] = [];
  let currentText = "";
  let insideText = false;
  let runDepth = 0;
  let fallbackDepth = 0;

  const parser = new Parser(
    {
      onopentag(name) {
        if (fallbackDepth > 0) {
          fallbackDepth += 1;
          return;
        }

        if (name === "mc:Fallback") {
          fallbackDepth = 1;
          return;
        }

        if (name === "w:r") {
          runDepth += 1;
        } else if (name === "w:t") {
          insideText = true;
          currentText = "";
        } else if (runDepth > 0 && name === "w:tab") {
          textParts.push("\t");
        } else if (runDepth > 0 && (name === "w:br" || name === "w:cr")) {
          textParts.push("\n");
        }
      },

      ontext(text) {
        if (fallbackDepth === 0 && insideText) {
          currentText += text;
        }
      },

      onclosetag(name) {
        if (fallbackDepth > 0) {
          fallbackDepth -= 1;
          return;
        }

        if (name === "w:r") {
          runDepth = Math.max(0, runDepth - 1);
        }

        if (name === "w:t") {
          textParts.push(currentText);
          currentText = "";
          insideText = false;
        }

        if (name === "w:p") {
          textParts.push("\n");
        }
      },
    },
    {
      xmlMode: true,
    },
  );

  parser.write(xml);
  parser.end();

  return textParts.join("").trim();
}

/**
 * Pending tracked changes grouped by paragraph, so a reader can see the
 * deleted and inserted wording next to the paragraph it belongs to.
 * Moves (`w:moveFrom` / `w:moveTo`) count as a deletion and an insertion.
 */
export function extractTrackedRevisionGroups(xml: string): DocxRevisionGroup[] {
  const groups: DocxRevisionGroup[] = [];

  type RevisionFrame = DocxTrackedRevision;
  type ParagraphFrame = {
    index: number;
    text: string;
    changes: DocxTrackedRevision[];
  };

  const paragraphs: ParagraphFrame[] = [];
  const revisionStack: RevisionFrame[] = [];
  let paragraphCount = 0;
  let insideText = false;
  let textElement = "";
  let runDepth = 0;
  let fallbackDepth = 0;

  // Text goes to the innermost open revision. Only insertions (and plain
  // text outside any revision) are part of the paragraph's current wording.
  const addText = (chunk: string) => {
    const revision = revisionStack[revisionStack.length - 1];
    const paragraph = paragraphs[paragraphs.length - 1];

    if (revision) {
      revision.text += chunk;
      if (revision.kind === "inserted" && paragraph) paragraph.text += chunk;
      return;
    }

    if (paragraph) paragraph.text += chunk;
  };

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (fallbackDepth > 0) {
          fallbackDepth += 1;
          return;
        }

        if (name === "mc:Fallback") {
          fallbackDepth = 1;
          return;
        }

        if (name === "w:p") {
          paragraphCount += 1;
          paragraphs.push({ index: paragraphCount, text: "", changes: [] });
          return;
        }

        if (name === "w:r") {
          runDepth += 1;
          return;
        }

        const kind =
          name === "w:ins" || name === "w:moveTo"
            ? "inserted"
            : name === "w:del" || name === "w:moveFrom"
              ? "deleted"
              : null;

        if (kind) {
          const parent = revisionStack[revisionStack.length - 1];
          const author = attributes["w:author"];
          const date = attributes["w:date"];
          const id = attributes["w:id"];

          revisionStack.push({
            // Inserted and then deleted again counts as deleted.
            kind: parent?.kind === "deleted" ? "deleted" : kind,
            text: "",
            ...(author ? { author } : {}),
            ...(date ? { date } : {}),
            ...(id ? { id } : {}),
          });
          return;
        }

        if (name === "w:t") {
          insideText = true;
          textElement = name;
          return;
        }

        if (name === "w:delText") {
          const top = revisionStack[revisionStack.length - 1];

          if (top?.kind === "deleted") {
            insideText = true;
            textElement = name;
          }
          return;
        }

        if (runDepth > 0 && name === "w:tab") {
          addText(" ");
        } else if (runDepth > 0 && (name === "w:br" || name === "w:cr")) {
          addText(" ");
        }
      },

      ontext(text) {
        if (fallbackDepth === 0 && insideText) {
          addText(text);
        }
      },

      onclosetag(name) {
        if (fallbackDepth > 0) {
          fallbackDepth -= 1;
          return;
        }

        if (name === textElement) {
          insideText = false;
          textElement = "";
          return;
        }

        if (name === "w:r") {
          runDepth = Math.max(0, runDepth - 1);
          return;
        }

        if (
          name === "w:ins" ||
          name === "w:del" ||
          name === "w:moveTo" ||
          name === "w:moveFrom"
        ) {
          const revision = revisionStack.pop();
          const paragraph = paragraphs[paragraphs.length - 1];

          // Paragraph-mark and table-row revisions carry no text; skip them.
          if (revision && revision.text.trim()) {
            if (paragraph) {
              paragraph.changes.push(revision);
            } else {
              groups.push({
                paragraph: 0,
                currentText: "",
                changes: [revision],
              });
            }
          }
          return;
        }

        if (name === "w:p") {
          const paragraph = paragraphs.pop();

          if (paragraph && paragraph.changes.length > 0) {
            groups.push({
              paragraph: paragraph.index,
              currentText: paragraph.text.replace(/\s+/g, " ").trim(),
              changes: paragraph.changes,
            });
          }
        }
      },
    },
    { xmlMode: true },
  );

  parser.write(xml);
  parser.end();

  // Nested paragraphs close before their parents, so restore document order.
  return groups.sort((a, b) => a.paragraph - b.paragraph);
}
