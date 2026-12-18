/**
 * Client-ready OOXML (.docx) generator from the shared Markdown Export IR.
 *
 * Produces clean, readable business deliverables:
 * - Modern sans-serif typography with East Asian font fallback
 * - Styled hyperlinks (`Hyperlink` style + blue underline)
 * - Full-width DXA tables with balanced column widths, subtle borders, and cell padding
 * - Bordered/shaded code containers and cleanly indented nested lists & blockquotes
 * - Native PNG/JPEG/GIF embedding with EXIF-aware dimensions and alt-text fallback
 * - Subtle right-aligned page numbers in the section footer
 */
import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  Footer,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageNumber,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  UnderlineType,
  WidthType,
  type IParagraphOptions,
  type ParagraphChild,
} from 'docx';

import type { ResolvedExportImage } from './assets.ts';
import {
  nodeChildren,
  resolveNodeUrl,
  safeExternalHref,
  type ExportDocument,
  type ExportMarkdownNode,
} from './markdown-ir.ts';

const A4_WIDTH_TWIPS = 11906;
const A4_HEIGHT_TWIPS = 16838;
const PAGE_MARGIN_TWIPS = 1247; // ~22 mm
const CONTENT_WIDTH_TWIPS = A4_WIDTH_TWIPS - PAGE_MARGIN_TWIPS * 2; // 9412 twips (~166 mm)

const BODY_FONT = {
  ascii: 'Calibri',
  hAnsi: 'Calibri',
  cs: 'Calibri',
  eastAsia: 'PingFang SC',
} as const;

const CODE_FONT = {
  ascii: 'Courier New',
  hAnsi: 'Courier New',
  cs: 'Courier New',
  eastAsia: 'PingFang SC',
} as const;

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

const SUBTLE_TABLE_BORDERS = {
  top: { style: BorderStyle.SINGLE, size: 4, color: 'D0D7DE' },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: 'D0D7DE' },
  left: { style: BorderStyle.SINGLE, size: 4, color: 'D0D7DE' },
  right: { style: BorderStyle.SINGLE, size: 4, color: 'D0D7DE' },
  insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
  insideVertical: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
} as const;

const CODE_BOX_BORDERS = {
  top: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
  left: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
  right: { style: BorderStyle.SINGLE, size: 4, color: 'E5E7EB' },
} as const;

type Block = Paragraph | Table;

type Marks = {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
  hyperlink?: boolean;
  muted?: boolean;
};

function textRun(text: string, marks: Marks, extra: Record<string, unknown> = {}): TextRun {
  return new TextRun({
    text,
    ...(marks.bold ? { bold: true } : {}),
    ...(marks.italics ? { italics: true } : {}),
    ...(marks.strike ? { strike: true } : {}),
    ...(marks.hyperlink
      ? {
          style: 'Hyperlink',
          color: '1D4ED8',
          underline: { type: UnderlineType.SINGLE },
        }
      : marks.muted
        ? { color: '4B5563' }
        : {}),
    ...extra,
  });
}

function imagePlaceholderRun(alt: string | null | undefined, url: string): TextRun {
  const label = (alt ?? '').trim() || url.trim() || 'image';
  return new TextRun({
    text: `[Image: ${label}]`,
    italics: true,
    color: '6B7280',
  });
}

export async function generateExportDocx(
  doc: ExportDocument,
  images: ReadonlyMap<string, ResolvedExportImage>,
): Promise<Buffer> {
  const refs = doc.definitions;

  const numbering: Array<{
    reference: string;
    levels: Array<{
      level: number;
      format: typeof LevelFormat.DECIMAL | typeof LevelFormat.BULLET;
      text: string;
      start: number;
      alignment: typeof AlignmentType.LEFT;
      style: {
        paragraph: {
          indent: { left: number; hanging: number };
        };
      };
    }>;
  }> = [];

  function inline(node: ExportMarkdownNode, marks: Marks = {}): ParagraphChild[] {
    const nested = (next: Marks = marks) =>
      nodeChildren(node).flatMap((child) => inline(child, next));

    switch (node.type) {
      case 'text':
        return [textRun(node.value ?? '', marks)];

      case 'strong':
        return nested({ ...marks, bold: true });

      case 'emphasis':
        return nested({ ...marks, italics: true });

      case 'delete':
        return nested({ ...marks, strike: true });

      case 'inlineCode':
        return [
          textRun(node.value ?? '', marks, {
            font: CODE_FONT,
            size: 19,
            shading: { fill: 'F3F4F6' },
          }),
        ];

      case 'math':
        return [
          textRun(node.value ?? '', { ...marks, italics: true }, {
            font: CODE_FONT,
            size: 20,
          }),
        ];

      case 'break':
        return [new TextRun({ break: 1 })];

      case 'link':
      case 'linkReference': {
        const href = safeExternalHref(resolveNodeUrl(node, refs));
        const linkMarks = href ? { ...marks, hyperlink: true } : marks;
        const runs = nodeChildren(node).flatMap((child) => inline(child, linkMarks));
        return href
          ? [
              new ExternalHyperlink({
                link: href,
                children: runs,
              }),
            ]
          : runs;
      }

      case 'image':
      case 'imageReference': {
        const url = resolveNodeUrl(node, refs);
        const image = images.get(url);
        if (!image || image.kind === 'webp') {
          return [imagePlaceholderRun(node.alt, url)];
        }

        const scale = Math.min(1, 560 / image.width, 680 / image.height);
        return [
          new ImageRun({
            type: image.kind,
            data: image.data,
            transformation: {
              width: Math.max(1, Math.round(image.width * scale)),
              height: Math.max(1, Math.round(image.height * scale)),
            },
            altText: {
              title: node.alt ?? '',
              description: node.alt ?? '',
              name: node.alt ?? 'Image',
            },
          }),
        ];
      }

      case 'html':
        return [textRun(node.value ?? '', marks)];

      default:
        return node.children ? nested() : [textRun(node.value ?? '', marks)];
    }
  }

  function paragraph(
    node: ExportMarkdownNode,
    options: IParagraphOptions = {},
    marks: Marks = {},
  ): Paragraph {
    return new Paragraph({
      ...options,
      children: nodeChildren(node).flatMap((child) => inline(child, marks)),
    });
  }

  function list(node: ExportMarkdownNode, depth: number, marks: Marks = {}): Block[] {
    const reference = `export-list-${numbering.length}`;
    const textIndent = 480 + depth * 360;

    numbering.push({
      reference,
      levels: [
        {
          level: 0,
          format: node.ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
          text: node.ordered ? '%1.' : '•',
          start: node.start ?? 1,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: {
                left: textIndent,
                hanging: 300,
              },
            },
          },
        },
      ],
    });

    return nodeChildren(node).flatMap((item) => {
      const blocks: Block[] = [];
      let needsBullet = true;

      for (const child of nodeChildren(item)) {
        if (child.type === 'list') {
          if (needsBullet) {
            blocks.push(
              new Paragraph({
                numbering: { reference, level: 0 },
                spacing: { after: 60 },
                text: '',
              }),
            );
            needsBullet = false;
          }
          blocks.push(...list(child, depth + 1, marks));
          continue;
        }

        if (needsBullet && child.type === 'paragraph') {
          const prefix =
            item.checked == null
              ? []
              : [textRun(item.checked ? '☑ ' : '☐ ', marks)];

          blocks.push(
            new Paragraph({
              numbering: { reference, level: 0 },
              spacing: { after: 80 },
              children: [
                ...prefix,
                ...nodeChildren(child).flatMap((n) => inline(n, marks)),
              ],
            }),
          );
          needsBullet = false;
        } else {
          if (needsBullet) {
            blocks.push(
              new Paragraph({
                numbering: { reference, level: 0 },
                spacing: { after: 60 },
                text: '',
              }),
            );
            needsBullet = false;
          }
          // Align continuation paragraphs with the list item's text column (`textIndent`),
          // rather than over-indenting to `depth + 1`.
          if (child.type === 'paragraph') {
            blocks.push(
              paragraph(child, { indent: { left: textIndent }, spacing: { after: 80 } }, marks),
            );
          } else {
            blocks.push(...block(child, depth + 1, marks));
          }
        }
      }

      if (needsBullet) {
        blocks.push(
          new Paragraph({
            numbering: { reference, level: 0 },
            spacing: { after: 80 },
            text: '',
          }),
        );
      }

      return blocks;
    });
  }

  function codeBox(text: string, depth: number): Table {
    const lines = text.replace(/\r\n/gu, '\n').split('\n');
    const boxWidth = Math.max(3000, CONTENT_WIDTH_TWIPS - depth * 360);
    return new Table({
      width: { size: boxWidth, type: WidthType.DXA },
      columnWidths: [boxWidth],
      borders: CODE_BOX_BORDERS,
      ...(depth > 0 ? { indent: { size: depth * 360, type: WidthType.DXA } } : {}),
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: boxWidth, type: WidthType.DXA },
              shading: { fill: 'F6F8FA' },
              margins: { top: 120, bottom: 120, left: 160, right: 160 },
              children: lines.map(
                (line, idx) =>
                  new Paragraph({
                    spacing: { before: 0, after: idx === lines.length - 1 ? 0 : 20, line: 276 },
                    children: [
                      new TextRun({
                        text: line || ' ',
                        font: CODE_FONT,
                        size: 19,
                        color: '1F2937',
                      }),
                    ],
                  }),
              ),
            }),
          ],
        }),
      ],
    });
  }

  function tableBlock(node: ExportMarkdownNode): Table {
    const rows = nodeChildren(node);
    const colCount = Math.max(
      1,
      ...rows.map((row) => nodeChildren(row).length),
    );
    const colWidth = Math.floor(CONTENT_WIDTH_TWIPS / colCount);
    const columnWidths = Array.from({ length: colCount }, (_, i) =>
      i === colCount - 1 ? CONTENT_WIDTH_TWIPS - colWidth * (colCount - 1) : colWidth,
    );

    return new Table({
      width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
      columnWidths,
      borders: SUBTLE_TABLE_BORDERS,
      rows: rows.map((row, rowIndex) => {
        const rawCells = nodeChildren(row);
        const cells = Array.from({ length: colCount }, (_, colIndex) => {
          const cell = rawCells[colIndex];
          const align = node.align?.[colIndex];
          return new TableCell({
            width: { size: columnWidths[colIndex]!, type: WidthType.DXA },
            margins: { top: 100, bottom: 100, left: 140, right: 140 },
            ...(rowIndex === 0 ? { shading: { fill: 'F3F4F6' } } : {}),
            children: [
              new Paragraph({
                spacing: { before: 0, after: 0, line: 288 },
                ...(align
                  ? {
                      alignment:
                        align === 'right'
                          ? AlignmentType.RIGHT
                          : align === 'center'
                            ? AlignmentType.CENTER
                            : AlignmentType.LEFT,
                    }
                  : {}),
                children: cell
                  ? nodeChildren(cell).flatMap((child) =>
                      inline(child, rowIndex === 0 ? { bold: true } : {}),
                    )
                  : [new TextRun('')],
              }),
            ],
          });
        });

        return new TableRow({
          cantSplit: true,
          tableHeader: rowIndex === 0,
          children: cells,
        });
      }),
    });
  }

  function block(node: ExportMarkdownNode, depth = 0, marks: Marks = {}): Block[] {
    switch (node.type) {
      case 'definition':
        return [];

      case 'heading':
        return [
          paragraph(
            node,
            {
              heading: HEADINGS[(node.depth ?? 1) - 1] ?? HeadingLevel.HEADING_1,
              keepNext: true,
            },
            marks,
          ),
        ];

      case 'paragraph':
        return [
          paragraph(
            node,
            depth > 0 ? { indent: { left: 420 + (depth - 1) * 320 } } : {},
            marks,
          ),
        ];

      case 'math':
        return [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { before: 120, after: 140 },
            children: [
              new TextRun({
                text: node.value ?? '',
                font: CODE_FONT,
                italics: true,
                size: 21,
                color: '1F2937',
              }),
            ],
          }),
        ];

      case 'list':
        return list(node, depth, marks);

      case 'blockquote': {
        const quoteIndent = 400 + depth * 320;
        const quoteMarks: Marks = { ...marks, muted: true };
        return nodeChildren(node).flatMap((child) =>
          child.type === 'paragraph'
            ? [
                paragraph(
                  child,
                  {
                    indent: { left: quoteIndent },
                    border: {
                      left: {
                        style: BorderStyle.SINGLE,
                        size: 12,
                        color: 'CBD5E1',
                        space: 10,
                      },
                    },
                  },
                  quoteMarks,
                ),
              ]
            : block(child, depth + 1, quoteMarks),
        );
      }

      case 'code':
        return [codeBox(node.value ?? '', depth), new Paragraph({ spacing: { before: 0, after: 80 } })];

      case 'thematicBreak':
        return [
          new Paragraph({
            spacing: { before: 120, after: 160 },
            border: {
              bottom: {
                style: BorderStyle.SINGLE,
                size: 6,
                color: 'D1D5DB',
              },
            },
          }),
        ];

      case 'table':
        return [tableBlock(node), new Paragraph({ spacing: { before: 0, after: 80 } })];

      default:
        return [new Paragraph({ children: inline(node, marks) })];
    }
  }

  const blocks = nodeChildren(doc.root).flatMap((node) => block(node));

  const document = new Document({
    ...(doc.metadata.title ? { title: doc.metadata.title } : {}),
    ...(doc.metadata.author ? { creator: doc.metadata.author } : {}),
    styles: {
      default: {
        document: {
          run: {
            font: BODY_FONT,
            size: 22, // 11 pt
            color: '18181B',
          },
          paragraph: {
            spacing: {
              after: 140,
              line: 324, // 1.35x
            },
          },
        },
        heading1: {
          run: { font: BODY_FONT, size: 36, bold: true, color: '111827' },
          paragraph: { spacing: { before: 300, after: 140 }, keepNext: true },
        },
        heading2: {
          run: { font: BODY_FONT, size: 30, bold: true, color: '111827' },
          paragraph: { spacing: { before: 260, after: 110 }, keepNext: true },
        },
        heading3: {
          run: { font: BODY_FONT, size: 26, bold: true, color: '1F2937' },
          paragraph: { spacing: { before: 220, after: 90 }, keepNext: true },
        },
        heading4: {
          run: { font: BODY_FONT, size: 24, bold: true, color: '1F2937' },
          paragraph: { spacing: { before: 180, after: 70 }, keepNext: true },
        },
        heading5: {
          run: { font: BODY_FONT, size: 22, bold: true, color: '374151' },
          paragraph: { spacing: { before: 160, after: 60 }, keepNext: true },
        },
        heading6: {
          run: { font: BODY_FONT, size: 21, bold: true, color: '4B5563' },
          paragraph: { spacing: { before: 140, after: 60 }, keepNext: true },
        },
      },
    },
    numbering: {
      config: numbering,
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: A4_WIDTH_TWIPS,
              height: A4_HEIGHT_TWIPS,
            },
            margin: {
              top: PAGE_MARGIN_TWIPS,
              bottom: PAGE_MARGIN_TWIPS,
              left: PAGE_MARGIN_TWIPS,
              right: PAGE_MARGIN_TWIPS,
            },
          },
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    children: [PageNumber.CURRENT, ' / ', PageNumber.TOTAL_PAGES],
                    font: BODY_FONT,
                    size: 18,
                    color: '71717A',
                  }),
                ],
              }),
            ],
          }),
        },
        children: blocks.length > 0 ? blocks : [new Paragraph('')],
      },
    ],
  });

  return Packer.toBuffer(document);
}
