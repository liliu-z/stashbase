import {
  AlignmentType,
  BorderStyle,
  Document,
  ExternalHyperlink,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  type IParagraphOptions,
  type ParagraphChild,
} from "docx";

import {
  children,
  definitions,
  nodeUrl,
  safeLink,
  type MarkdownNode,
} from "../../shared/markdown-export.ts";

import type { ExportImage } from "./images.ts";

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
] as const;

type Block = Paragraph | Table;

type Marks = {
  bold?: boolean;
  italics?: boolean;
  strike?: boolean;
};

export async function generateDocx(
  root: MarkdownNode,
  images: ReadonlyMap<string, ExportImage>,
) {
  const refs = definitions(root);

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

  function inline(node: MarkdownNode, marks: Marks = {}): ParagraphChild[] {
    const nested = (next = marks) =>
      children(node).flatMap((child) => inline(child, next));

    switch (node.type) {
      case "text":
        return [
          new TextRun({
            text: node.value ?? "",
            ...marks,
          }),
        ];

      case "strong":
        return nested({ ...marks, bold: true });

      case "emphasis":
        return nested({ ...marks, italics: true });

      case "delete":
        return nested({ ...marks, strike: true });

      case "inlineCode":
        return [
          new TextRun({
            text: node.value ?? "",
            font: "Courier New",
            ...marks,
          }),
        ];

      case "break":
        return [new TextRun({ break: 1 })];

      case "link":
      case "linkReference": {
        const href = safeLink(nodeUrl(node, refs));

        const runs = children(node).flatMap((child) => inline(child, marks));

        return href
          ? [
              new ExternalHyperlink({
                link: href,
                children: runs,
              }),
            ]
          : runs;
      }

      case "image":
      case "imageReference": {
        const image = images.get(nodeUrl(node, refs));

        if (!image) {
          throw new Error("Missing export image.");
        }

        const scale = Math.min(1, 560 / image.width, 700 / image.height);

        return [
          new ImageRun({
            type: "png",
            data: image.data,
            transformation: {
              width: Math.max(1, Math.round(image.width * scale)),
              height: Math.max(1, Math.round(image.height * scale)),
            },
            altText: {
              title: node.alt ?? "",
              description: node.alt ?? "",
              name: node.alt ?? "Image",
            },
          }),
        ];
      }

      case "html":
        return [
          new TextRun({
            text: node.value ?? "",
            ...marks,
          }),
        ];

      default:
        return node.children
          ? nested()
          : [
              new TextRun({
                text: node.value ?? "",
                ...marks,
              }),
            ];
    }
  }

  function paragraph(node: MarkdownNode, options: IParagraphOptions = {}) {
    return new Paragraph({
      ...options,
      children: children(node).flatMap((child) => inline(child)),
    });
  }

  function list(node: MarkdownNode, depth: number): Block[] {
    const reference = `export-list-${numbering.length}`;

    numbering.push({
      reference,
      levels: [
        {
          level: 0,
          format: node.ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
          text: node.ordered ? "%1." : "•",
          start: node.start ?? 1,
          alignment: AlignmentType.LEFT,
          style: {
            paragraph: {
              indent: {
                left: 480 + depth * 360,
                hanging: 300,
              },
            },
          },
        },
      ],
    });

    return children(node).flatMap((item) => {
      const blocks: Block[] = [];
      let first = true;

      for (const child of children(item)) {
        if (child.type === "list") {
          blocks.push(...list(child, depth + 1));
          continue;
        }

        if (first && child.type === "paragraph") {
          const prefix =
            item.checked == null
              ? []
              : [new TextRun(item.checked ? "[x] " : "[ ] ")];

          blocks.push(
            new Paragraph({
              numbering: { reference, level: 0 },
              children: [
                ...prefix,
                ...children(child).flatMap((n) => inline(n)),
              ],
            }),
          );
        } else {
          if (first) {
            blocks.push(
              new Paragraph({
                numbering: { reference, level: 0 },
                text: "",
              }),
            );
          }

          blocks.push(...block(child, depth + 1));
        }

        first = false;
      }

      if (first) {
        blocks.push(
          new Paragraph({
            numbering: { reference, level: 0 },
            text: "",
          }),
        );
      }

      return blocks;
    });
  }

  function block(node: MarkdownNode, depth = 0): Block[] {
    switch (node.type) {
      case "definition":
        return [];

      case "heading":
        return [
          paragraph(node, {
            heading: HEADINGS[(node.depth ?? 1) - 1] ?? HeadingLevel.HEADING_1,
            keepNext: true,
          }),
        ];

      case "paragraph":
        return [
          paragraph(node, depth ? { indent: { left: 480 + depth * 360 } } : {}),
        ];

      case "list":
        return list(node, depth);

      case "blockquote":
        return children(node).flatMap((child) =>
          child.type === "paragraph"
            ? [
                paragraph(child, {
                  indent: { left: 420 },
                  border: {
                    left: {
                      style: BorderStyle.SINGLE,
                      size: 10,
                      color: "AEB7C0",
                      space: 8,
                    },
                  },
                }),
              ]
            : block(child, depth + 1),
        );

      case "code":
        return (node.value ?? "").split("\n").map(
          (line) =>
            new Paragraph({
              spacing: { after: 0 },
              shading: { fill: "F2F4F6" },
              children: [
                new TextRun({
                  text: line,
                  font: "Courier New",
                  size: 19,
                }),
              ],
            }),
        );

      case "thematicBreak":
        return [
          new Paragraph({
            border: {
              bottom: {
                style: BorderStyle.SINGLE,
                size: 4,
                color: "BFC5CB",
              },
            },
          }),
        ];

      case "table":
        return [
          new Table({
            width: {
              size: 100,
              type: WidthType.PERCENTAGE,
            },

            rows: children(node).map(
              (row, index) =>
                new TableRow({
                  cantSplit: true,
                  tableHeader: index === 0,

                  children: children(row).map((cell, column) => {
                    const align = node.align?.[column];

                    return new TableCell({
                      children: [
                        new Paragraph({
                          ...(align
                            ? {
                                alignment:
                                  align === "right"
                                    ? AlignmentType.RIGHT
                                    : align === "center"
                                      ? AlignmentType.CENTER
                                      : AlignmentType.LEFT,
                              }
                            : {}),

                          children: children(cell).flatMap((child) =>
                            inline(child, index === 0 ? { bold: true } : {}),
                          ),
                        }),
                      ],

                      ...(index === 0 ? { shading: { fill: "EEF1F4" } } : {}),
                    });
                  }),
                }),
            ),
          }),
        ];

      default:
        return [new Paragraph({ children: inline(node) })];
    }
  }

  const blocks = children(root).flatMap((node) => block(node));

  const document = new Document({
    styles: {
      default: {
        document: {
          run: {
            font: "Arial",
            size: 22,
            color: "222222",
          },
          paragraph: {
            spacing: {
              after: 120,
              line: 336,
            },
          },
        },
        heading1: {
          run: { font: "Arial", size: 34, bold: true, color: "1F2933" },
          paragraph: { spacing: { before: 280, after: 120 }, keepNext: true },
        },
        heading2: {
          run: { font: "Arial", size: 30, bold: true, color: "1F2933" },
          paragraph: { spacing: { before: 240, after: 100 }, keepNext: true },
        },
        heading3: {
          run: { font: "Arial", size: 26, bold: true, color: "263442" },
          paragraph: { spacing: { before: 200, after: 80 }, keepNext: true },
        },
        heading4: {
          run: { font: "Arial", size: 24, bold: true, color: "263442" },
          paragraph: { spacing: { before: 180, after: 60 }, keepNext: true },
        },
        heading5: {
          run: { font: "Arial", size: 22, bold: true, color: "344454" },
          paragraph: { spacing: { before: 160, after: 60 }, keepNext: true },
        },
        heading6: {
          run: { font: "Arial", size: 21, bold: true, color: "344454" },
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
              width: 11906,
              height: 16838,
            },
            margin: {
              top: 1417,
              bottom: 1417,
              left: 1417,
              right: 1417,
            },
          },
        },

        children: blocks.length ? blocks : [new Paragraph("")],
      },
    ],
  });

  return Packer.toBuffer(document);
}
