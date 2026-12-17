/**
 * Convert Mammoth's semantic DOCX HTML into clean, searchable Markdown.
 *
 * Preserves document structure (headings, lists, tables, blockquotes, code
 * blocks, external links, and Word comments) while keeping inline prose runs
 * free of formatting punctuation so literal keyword search matches across
 * bold/italic boundaries without reparsing HTML.
 */
import { Parser } from 'htmlparser2';

interface ListFrame {
  ordered: boolean;
  index: number;
}

interface TableState {
  rows: Array<{ cells: string[]; isHeader: boolean }>;
  currentRow: { cells: string[]; isHeader: boolean } | null;
  currentCell: string[] | null;
}

const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'img']);

function collapseInlineSpaces(raw: string): string {
  return raw.replace(/[ \t\r\n]+/g, ' ');
}

function escapeTableCell(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .replace(/\|/g, '\\|');
}

function formatTable(table: TableState): string {
  const rows = table.rows.filter((row) => row.cells.length > 0);
  if (rows.length === 0) return '';
  const colCount = Math.max(...rows.map((row) => row.cells.length));
  if (colCount === 0) return '';
  const normalizeRow = (cells: readonly string[]): string[] => {
    const out = cells.map(escapeTableCell);
    while (out.length < colCount) out.push('');
    return out;
  };
  const header = normalizeRow(rows[0]!.cells);
  const lines = [
    `| ${header.join(' | ')} |`,
    `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`,
  ];
  for (let i = 1; i < rows.length; i += 1) {
    lines.push(`| ${normalizeRow(rows[i]!.cells).join(' | ')} |`);
  }
  return lines.join('\n');
}

function isExternalHref(href: string | undefined): href is string {
  return typeof href === 'string' && /^(?:https?:|mailto:)/i.test(href.trim());
}

export function docxHtmlToMarkdown(html: string): string {
  const blocks: string[] = [];
  let currentBlock: string[] = [];
  let skipDepth = 0;
  let preDepth = 0;
  let blockquoteDepth = 0;
  let headingLevel = 0;
  let inDefinitionTerm = false;
  let pendingCommentLabel: string | null = null;
  const listStack: ListFrame[] = [];
  const tableStack: TableState[] = [];
  const activeTable = (): TableState | null => tableStack.at(-1) ?? null;
  let activeLink: { href: string; text: string[]; isCommentBackref: boolean } | null = null;

  const pushText = (chunk: string) => {
    if (!chunk) return;
    if (activeLink) {
      activeLink.text.push(chunk);
      return;
    }
    const table = activeTable();
    if (table?.currentCell) {
      table.currentCell.push(chunk);
      return;
    }
    currentBlock.push(chunk);
  };

  const flushBlock = () => {
    if (currentBlock.length === 0) return;
    const raw = currentBlock.join('');
    currentBlock = [];
    const lines = raw
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim())
      .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1));
    let text = lines.join('\n').trim();
    if (!text) return;

    if (inDefinitionTerm) {
      pendingCommentLabel = text;
      return;
    }

    if (pendingCommentLabel) {
      text = `${pendingCommentLabel}: ${text}`;
      pendingCommentLabel = null;
    }

    if (headingLevel > 0) {
      text = `${'#'.repeat(Math.min(6, headingLevel))} ${text.replace(/\n+/g, ' ')}`;
    } else if (listStack.length > 0) {
      const top = listStack[listStack.length - 1]!;
      const indent = '  '.repeat(Math.max(0, listStack.length - 1));
      const marker = top.ordered ? `${top.index}. ` : '- ';
      const indented = text.replace(/\n/g, `\n${indent}  `);
      text = `${indent}${marker}${indented}`;
    }

    if (blockquoteDepth > 0) {
      const prefix = '> '.repeat(blockquoteDepth);
      text = text.split('\n').map((line) => `${prefix}${line}`).join('\n');
    }

    blocks.push(text);
  };

  const parser = new Parser(
    {
      onopentag(rawName, attribs) {
        const name = rawName.toLowerCase();
        if (skipDepth > 0 || SKIP_TAGS.has(name)) {
          skipDepth += 1;
          return;
        }
        if (name === 'pre') {
          flushBlock();
          preDepth += 1;
          return;
        }
        if (name === 'blockquote') {
          flushBlock();
          blockquoteDepth += 1;
          return;
        }
        if (name === 'hr') {
          flushBlock();
          blocks.push('---');
          return;
        }
        if (name === 'br') {
          pushText('\n');
          return;
        }
        if (/^h[1-6]$/.test(name)) {
          flushBlock();
          headingLevel = Number(name[1]);
          return;
        }
        if (name === 'p' || name === 'div' || name === 'section' || name === 'article') {
          const table = activeTable();
          if (table?.currentCell) {
            if (table.currentCell.length > 0) table.currentCell.push(' ');
          } else {
            flushBlock();
          }
          return;
        }
        if (name === 'ul' || name === 'ol') {
          flushBlock();
          listStack.push({ ordered: name === 'ol', index: 0 });
          return;
        }
        if (name === 'li') {
          flushBlock();
          const top = listStack[listStack.length - 1];
          if (top) top.index += 1;
          return;
        }
        if (name === 'dl') {
          flushBlock();
          return;
        }
        if (name === 'dt') {
          flushBlock();
          inDefinitionTerm = true;
          return;
        }
        if (name === 'dd') {
          flushBlock();
          inDefinitionTerm = false;
          return;
        }
        if (name === 'table') {
          if (tableStack.length === 0) flushBlock();
          tableStack.push({ rows: [], currentRow: null, currentCell: null });
          return;
        }
        const openTable = activeTable();
        if (name === 'tr' && openTable) {
          openTable.currentRow = { cells: [], isHeader: false };
          return;
        }
        if ((name === 'th' || name === 'td') && openTable?.currentRow) {
          if (name === 'th') openTable.currentRow.isHeader = true;
          openTable.currentCell = [];
          return;
        }
        if (name === 'a') {
          const href = attribs.href?.trim() ?? '';
          const isCommentBackref = /^#comment-ref-/i.test(href);
          activeLink = { href, text: [], isCommentBackref };
          return;
        }
        if (name === 'code' && preDepth === 0) {
          pushText('`');
        }
      },

      ontext(text) {
        if (skipDepth > 0) return;
        if (preDepth > 0) {
          currentBlock.push(text);
          return;
        }
        pushText(collapseInlineSpaces(text));
      },

      onclosetag(rawName) {
        const name = rawName.toLowerCase();
        if (skipDepth > 0) {
          skipDepth -= 1;
          return;
        }
        if (name === 'pre') {
          preDepth = Math.max(0, preDepth - 1);
          const raw = currentBlock.join('').replace(/^\n+|\n+$/g, '');
          currentBlock = [];
          if (raw.trim()) {
            blocks.push(`\`\`\`\n${raw}\n\`\`\``);
          }
          return;
        }
        if (name === 'code' && preDepth === 0) {
          pushText('`');
          return;
        }
        if (name === 'a' && activeLink) {
          const link = activeLink;
          activeLink = null;
          if (link.isCommentBackref) return;
          const label = link.text.join('').replace(/\s+/g, ' ').trim();
          if (!label) return;
          if (isExternalHref(link.href) && label !== link.href) {
            pushText(`[${label}](${link.href})`);
          } else {
            pushText(label);
          }
          return;
        }
        const closeTable = activeTable();
        if ((name === 'th' || name === 'td') && closeTable?.currentRow && closeTable.currentCell) {
          closeTable.currentRow.cells.push(closeTable.currentCell.join(''));
          closeTable.currentCell = null;
          return;
        }
        if (name === 'tr' && closeTable?.currentRow) {
          closeTable.rows.push(closeTable.currentRow);
          closeTable.currentRow = null;
          return;
        }
        if (name === 'table' && closeTable) {
          const finished = tableStack.pop()!;
          const parentTable = activeTable();
          if (parentTable?.currentCell) {
            const inline = finished.rows
              .map((row) => row.cells.map((cell) => cell.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | '))
              .filter(Boolean)
              .join('; ');
            if (inline) parentTable.currentCell.push(parentTable.currentCell.length > 0 ? ` ${inline}` : inline);
          } else {
            const rendered = formatTable(finished);
            if (rendered) blocks.push(rendered);
          }
          return;
        }
        if (/^h[1-6]$/.test(name)) {
          flushBlock();
          headingLevel = 0;
          return;
        }
        if (name === 'dt') {
          flushBlock();
          inDefinitionTerm = false;
          return;
        }
        if (name === 'dd') {
          flushBlock();
          if (pendingCommentLabel) {
            blocks.push(pendingCommentLabel);
            pendingCommentLabel = null;
          }
          return;
        }
        if (name === 'li') {
          flushBlock();
          return;
        }
        if (name === 'ul' || name === 'ol') {
          flushBlock();
          listStack.pop();
          return;
        }
        if (name === 'blockquote') {
          flushBlock();
          blockquoteDepth = Math.max(0, blockquoteDepth - 1);
          return;
        }
        if (name === 'p' || name === 'div' || name === 'section' || name === 'article') {
          if (!activeTable()?.currentCell) flushBlock();
        }
      },
    },
    { decodeEntities: true },
  );

  parser.write(html);
  parser.end();
  flushBlock();
  if (pendingCommentLabel) blocks.push(pendingCommentLabel);

  return blocks.join('\n\n').trim();
}
