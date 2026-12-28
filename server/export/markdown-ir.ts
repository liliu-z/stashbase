/**
 * Shared Markdown Export IR parser (server-owned).
 *
 * Strips leading YAML frontmatter into optional document metadata (title/author),
 * parses GFM Markdown with bounded node/depth guards, recognizes `<br>` tags
 * inside table cells and paragraphs, and extracts StashBase-compatible TeX math
 * delimiters without hijacking currency prices like `$5 and $10`.
 */
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import YAML from 'yaml';

const MAX_EXPORT_AST_NODES = 40_000;
const MAX_EXPORT_AST_DEPTH = 64;

export interface ExportMarkdownNode {
  type: string;
  children?: ExportMarkdownNode[];
  value?: string;
  lang?: string | null;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  url?: string;
  identifier?: string;
  alt?: string | null;
  align?: Array<'left' | 'right' | 'center' | null> | null;
  display?: boolean;
}

interface ExportDocumentMetadata {
  title?: string;
  author?: string;
}

export interface ExportDocument {
  root: ExportMarkdownNode;
  metadata: ExportDocumentMetadata;
  definitions: Map<string, string>;
  imageUrls: string[];
}

export class MarkdownExportComplexityError extends Error {
  constructor() {
    super('Markdown is too complex to export.');
    this.name = 'MarkdownExportComplexityError';
  }
}

const BR_HTML_TAG = /^<br\s*\/?>$/iu;
const HTML_COMMENT = /<!--(?:-?>|[\s\S]*?-->)/gu;
const MATH_CODE_LANG = /^(?:math|latex)$/iu;

// The same delimiters the editor accepts in `splitLeadingYamlFrontmatter`.
const FRONTMATTER_OPENING = /^\uFEFF?---[\t ]*(?:\r\n?|\n)/u;
const FRONTMATTER_CLOSING = /^(?:---|\.\.\.)[\t ]*(?:\r\n?|\n|$)/gmu;

/** Extract optional leading YAML frontmatter (`--- ... ---`), keeping body intact.
 *  Text between two rules that is not a set of YAML fields stays in the body. */
function splitExportFrontmatter(source: string): {
  body: string;
  metadata: ExportDocumentMetadata;
} {
  const metadata: ExportDocumentMetadata = {};
  const opening = FRONTMATTER_OPENING.exec(source);
  if (!opening) return { body: source, metadata };
  FRONTMATTER_CLOSING.lastIndex = opening[0].length;
  const closing = FRONTMATTER_CLOSING.exec(source);
  if (!closing) return { body: source, metadata };

  const parsed = YAML.parseDocument(source.slice(opening[0].length, closing.index));
  const isFields = parsed.contents === null || YAML.isMap(parsed.contents);
  if (parsed.errors.length > 0 || !isFields) return { body: source, metadata };

  const title = parsed.get('title');
  if (typeof title === 'string' && title.trim()) metadata.title = title.trim().slice(0, 300);
  const author = parsed.get('author');
  if (typeof author === 'string' && author.trim()) metadata.author = author.trim().slice(0, 200);
  return { body: source.slice(FRONTMATTER_CLOSING.lastIndex), metadata };
}

function isSpaceChar(ch: string | undefined): boolean {
  return !ch || /\s/u.test(ch);
}

/** Split inline TeX formulas (`$x^2$`, `$$E=mc^2$$`, `\(x\)`, `\[x\]`) out of a
 *  plain text node while preserving currency amounts like `$5 and $10`. */
function splitInlineMath(text: string): ExportMarkdownNode[] {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) {
    return [{ type: 'text', value: text }];
  }

  const out: ExportMarkdownNode[] = [];
  let cursor = 0;
  let plainStart = 0;

  const flushPlain = (end: number) => {
    if (end > plainStart) {
      out.push({ type: 'text', value: text.slice(plainStart, end) });
    }
  };

  while (cursor < text.length) {
    const ch = text[cursor];

    // Escaped dollar `\$` stays literal.
    if (ch === '\\' && text[cursor + 1] === '$') {
      cursor += 2;
      continue;
    }

    // `\( ... \)` or `\[ ... \]`
    if (ch === '\\' && (text[cursor + 1] === '(' || text[cursor + 1] === '[')) {
      const display = text[cursor + 1] === '[';
      const closer = display ? '\\]' : '\\)';
      const end = text.indexOf(closer, cursor + 2);
      if (end > cursor + 2) {
        const inner = text.slice(cursor + 2, end).trim();
        if (inner) {
          flushPlain(cursor);
          out.push({ type: 'math', value: inner, display });
          cursor = end + 2;
          plainStart = cursor;
          continue;
        }
      }
      cursor += 2;
      continue;
    }

    // `$$ ... $$`
    if (ch === '$' && text[cursor + 1] === '$') {
      const end = text.indexOf('$$', cursor + 2);
      if (end > cursor + 2) {
        const inner = text.slice(cursor + 2, end).trim();
        if (inner) {
          flushPlain(cursor);
          out.push({ type: 'math', value: inner, display: true });
          cursor = end + 2;
          plainStart = cursor;
          continue;
        }
      }
      cursor += 2;
      continue;
    }

    // Single `$ ... $` (Pandoc / StashBase price-safe rule)
    if (ch === '$') {
      const next = text[cursor + 1];
      if (!isSpaceChar(next) && next !== '$') {
        let search = cursor + 1;
        let found = -1;
        while (search < text.length) {
          if (text[search] === '\\' && search + 1 < text.length) {
            search += 2;
            continue;
          }
          if (text[search] === '\n') break;
          if (text[search] === '$') {
            const prev = text[search - 1];
            const after = text[search + 1];
            const afterIsDigit = after !== undefined && after >= '0' && after <= '9';
            if (!isSpaceChar(prev) && !afterIsDigit) {
              found = search;
            }
            break;
          }
          search += 1;
        }
        if (found > cursor + 1) {
          const inner = text.slice(cursor + 1, found);
          flushPlain(cursor);
          out.push({ type: 'math', value: inner, display: false });
          cursor = found + 1;
          plainStart = cursor;
          continue;
        }
      }
    }

    cursor += 1;
  }

  flushPlain(text.length);
  return out;
}

/** Normalize AST nodes:
 *  - Convert `<br>` / `<br/>` raw HTML nodes into proper `break` nodes.
 *  - Drop HTML comments: they are the writer's private notes, not document text.
 *  - Convert fenced `math` / `latex` code blocks into display `math` nodes.
 *  - Convert standalone `$$...$$` paragraphs and inline math into `math` nodes.
 */
function normalizeNode(node: ExportMarkdownNode): ExportMarkdownNode {
  if (node.type === 'html' && BR_HTML_TAG.test((node.value ?? '').trim())) {
    return { type: 'break' };
  }

  if (node.type === 'code' && MATH_CODE_LANG.test((node.lang ?? '').trim())) {
    return { type: 'math', value: (node.value ?? '').trim(), display: true };
  }

  if (!node.children || node.children.length === 0) return node;

  const nextChildren: ExportMarkdownNode[] = [];
  for (const child of node.children) {
    if (child.type === 'text' && child.value) {
      nextChildren.push(...splitInlineMath(child.value));
    } else if (child.type === 'html' && child.value?.includes('<!--')) {
      // An HTML block can hold a comment and visible text on the same line.
      const visible = child.value.replace(HTML_COMMENT, '').trim();
      if (visible) nextChildren.push(normalizeNode({ ...child, value: visible }));
    } else {
      nextChildren.push(normalizeNode(child));
    }
  }

  // Promote a paragraph containing only a single display math node into a block math node.
  if (
    node.type === 'paragraph' &&
    nextChildren.length === 1 &&
    nextChildren[0]?.type === 'math' &&
    nextChildren[0].display === true
  ) {
    return nextChildren[0];
  }

  return { ...node, children: nextChildren };
}

export function nodeChildren(node: ExportMarkdownNode): ExportMarkdownNode[] {
  return node.children ?? [];
}

function collectDefinitions(root: ExportMarkdownNode): Map<string, string> {
  const result = new Map<string, string>();
  const stack: ExportMarkdownNode[] = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (
      current.type === 'definition' &&
      current.identifier &&
      current.url &&
      !result.has(current.identifier)
    ) {
      result.set(current.identifier, current.url);
    }
    const list = nodeChildren(current);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      stack.push(list[i]!);
    }
  }
  return result;
}

export function resolveNodeUrl(
  node: ExportMarkdownNode,
  refs: ReadonlyMap<string, string>,
): string {
  return node.url ?? refs.get(node.identifier ?? '') ?? '';
}

export function safeExternalHref(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    return ['https:', 'http:', 'mailto:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
      ? parsed.href
      : null;
  } catch {
    return null;
  }
}

export function parseExportMarkdown(rawMarkdown: string): ExportDocument {
  const { body, metadata } = splitExportFrontmatter(rawMarkdown);
  const parsed = fromMarkdown(body, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as ExportMarkdownNode;

  const stack = [{ node: parsed, depth: 0 }];
  let count = 0;
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (++count > MAX_EXPORT_AST_NODES || item.depth > MAX_EXPORT_AST_DEPTH) {
      throw new MarkdownExportComplexityError();
    }
    for (const child of nodeChildren(item.node)) {
      stack.push({ node: child, depth: item.depth + 1 });
    }
  }

  const root = normalizeNode(parsed);
  const definitions = collectDefinitions(root);
  const seenImages = new Set<string>();
  const imageUrls: string[] = [];

  const imgStack: ExportMarkdownNode[] = [root];
  while (imgStack.length > 0) {
    const current = imgStack.pop()!;
    if (current.type === 'image' || current.type === 'imageReference') {
      const url = resolveNodeUrl(current, definitions);
      if (!seenImages.has(url)) {
        seenImages.add(url);
        imageUrls.push(url);
      }
    }
    const list = nodeChildren(current);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      imgStack.push(list[i]!);
    }
  }

  return { root, metadata, definitions, imageUrls };
}
