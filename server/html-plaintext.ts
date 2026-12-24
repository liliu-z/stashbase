/**
 * Pure HTML → Markdown-shaped plaintext extraction (`# Heading\n\nbody…`).
 *
 * Shared by keyword retrieval, DOCX preparation validation, indexability
 * checks, and agent attachments without pulling in iframe preview chrome.
 */

/** Elements inside running text: the reader sees the text on both sides joined
 *  (`<b>Acme</b>, Inc.`). These are HTML's text-level elements, edits and their
 *  obsolete forms. Ruby annotations (`rt`, `rp`), images, controls, cells and
 *  unknown elements are left out, so they still separate text. */
export const INLINE_ELEMENTS = 'a|abbr|acronym|b|bdi|bdo|big|cite|code|data|del|dfn|em|font|i|ins|kbd|mark|nobr|q|ruby|s|samp|small|span|strike|strong|sub|sup|time|tt|u|var|wbr';

/** HTML5 comment: abbreviated empty forms (`<!-->`, `<!--->`), normal or
 *  `--!>`-terminated comments, and an unclosed `<!--` running to EOF (which
 *  matches browsers and prevents repeated unclosed `<!--` from backtracking). */
const HTML_COMMENT_SOURCE = '<!--(?:-?>|[\\s\\S]*?(?:--!?>|$))';

/** A tag of an inline element, or a comment. */
const INLINE_MARKUP = new RegExp(`^(?:</?(?:${INLINE_ELEMENTS})[\\s/>]|${HTML_COMMENT_SOURCE}$)`, 'i');

const BLOCK_BREAK_TAG = /^<\s*(?:br\s*\/?|\/\s*(?:p|div|section|article|li|tr|h[1-6])\s*)>$/i;
/** A whole comment, a tag, or a line break. As in browsers, `<` only opens markup
 *  before a letter, `/`, `!` or `?`, so `p < 0.05` stays text. */
const TOKEN_OR_BREAK = new RegExp(`${HTML_COMMENT_SOURCE}|<[a-z/!?][^>]*>|\\r\\n|\\r|\\n`, 'gi');

export interface HtmlPlaintextWithLines {
  /** Extracted visible text, identical to `htmlToPlaintext(html)`. */
  text: string;
  /** 1-based line number in the original HTML for each line of `text`. */
  sourceLines: number[];
}

function buildLineStarts(html: string): number[] {
  const starts = [0];
  for (let i = 0; i < html.length; i += 1) {
    const ch = html.charCodeAt(i);
    if (ch === 13) {
      if (html.charCodeAt(i + 1) === 10) i += 1;
      starts.push(i + 1);
    } else if (ch === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineNumberAt(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, lo);
}

interface RawSegment {
  text: string;
  offset: number;
}

interface ExtractedLine {
  text: string;
  sourceLine: number;
}

function extractBodyLines(
  segments: readonly RawSegment[],
  lineStarts: readonly number[],
): ExtractedLine[] {
  const rawLines: Array<{ text: string; sourceLine: number | null }> = [];
  let current = '';
  let currentLine: number | null = null;

  const pushText = (chunk: string, chunkOffset: number) => {
    if (!chunk) return;
    const decoded = decodeEntities(chunk);
    if (currentLine === null) {
      const nonWs = chunk.search(/\S/);
      if (nonWs !== -1 && /\S/.test(decoded)) {
        currentLine = lineNumberAt(lineStarts, chunkOffset + nonWs);
      }
    }
    current += decoded;
  };

  const flushLine = (fallbackOffset: number) => {
    const collapsed = current.replace(/[ \t]+/g, ' ').trim();
    rawLines.push({
      text: collapsed,
      sourceLine: collapsed ? (currentLine ?? lineNumberAt(lineStarts, fallbackOffset)) : null,
    });
    current = '';
    currentLine = null;
  };

  for (const segment of segments) {
    let cursor = 0;
    TOKEN_OR_BREAK.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TOKEN_OR_BREAK.exec(segment.text))) {
      pushText(segment.text.slice(cursor, match.index), segment.offset + cursor);
      const token = match[0];
      cursor = match.index + token.length;
      if (token.startsWith('<')) {
        if (BLOCK_BREAK_TAG.test(token)) {
          flushLine(segment.offset + match.index);
        } else if (!INLINE_MARKUP.test(token)) {
          current += ' ';
        }
      } else {
        flushLine(segment.offset + match.index);
      }
    }
    pushText(segment.text.slice(cursor), segment.offset + cursor);
  }
  if (current) {
    const last = segments.at(-1);
    flushLine(last ? last.offset + last.text.length : 0);
  }

  // Mirror collapseWhitespace: trim leading/trailing blank lines and collapse
  // consecutive blank lines to at most one.
  let start = 0;
  while (start < rawLines.length && rawLines[start]!.text === '') start += 1;
  let end = rawLines.length;
  while (end > start && rawLines[end - 1]!.text === '') end -= 1;

  const result: ExtractedLine[] = [];
  let prevBlank = false;
  for (let i = start; i < end; i += 1) {
    const entry = rawLines[i]!;
    if (entry.text === '') {
      if (!prevBlank) {
        result.push({ text: '', sourceLine: result.at(-1)?.sourceLine ?? 1 });
        prevBlank = true;
      }
    } else {
      result.push({ text: entry.text, sourceLine: entry.sourceLine ?? 1 });
      prevBlank = false;
    }
  }
  return result;
}

/**
 * Extracts visible Markdown-shaped plaintext from HTML along with the 1-based
 * source line number in the original HTML for every output line, so search
 * locators align with `read_file` offsets on `.html` and derived `.docx` HTML.
 */
export function htmlToPlaintextWithLines(html: string): HtmlPlaintextWithLines {
  const lineStarts = buildLineStarts(html);
  // Comments come first so a heading or script inside one is not picked up.
  const tokenRe = new RegExp(
    `${HTML_COMMENT_SOURCE}|<(script|style|noscript|template)\\b[\\s\\S]*?<\\/\\1\\s*>|<h([1-6])\\b[^>]*>([\\s\\S]*?)<\\/h\\2\\s*>`,
    'gi',
  );

  const indexableSegments: RawSegment[] = [];
  const out: ExtractedLine[] = [];
  let indexableCursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html))) {
    const [, , level, headingInner] = m;
    indexableSegments.push({ text: html.slice(indexableCursor, m.index), offset: indexableCursor });
    indexableCursor = m.index + m[0].length;
    if (!level) continue;
    const bodyLines = extractBodyLines(indexableSegments, lineStarts);
    indexableSegments.length = 0;
    if (bodyLines.length > 0) {
      out.push(...bodyLines, { text: '', sourceLine: bodyLines.at(-1)!.sourceLine });
    }
    const openEnd = m[0].indexOf('>') + 1;
    const headingOffset = m.index + openEnd;
    const headingLines = extractBodyLines([{ text: headingInner ?? '', offset: headingOffset }], lineStarts);
    const headingSourceLine = headingLines[0]?.sourceLine ?? lineNumberAt(lineStarts, m.index);
    const headingText = headingLines.map((entry) => entry.text).join('\n');
    const headingSplit = `${'#'.repeat(Number(level))} ${headingText}`.split('\n');
    for (let i = 0; i < headingSplit.length; i += 1) {
      out.push({
        text: headingSplit[i]!,
        sourceLine: headingLines[i]?.sourceLine ?? headingSourceLine,
      });
    }
    out.push({ text: '', sourceLine: headingSourceLine });
  }
  indexableSegments.push({ text: html.slice(indexableCursor), offset: indexableCursor });
  const tailLines = extractBodyLines(indexableSegments, lineStarts);
  if (tailLines.length > 0) out.push(...tailLines);

  // Mirror `.join('\n').trim()` at the ends.
  let start = 0;
  while (start < out.length && out[start]!.text === '') start += 1;
  let end = out.length;
  while (end > start && out[end - 1]!.text === '') end -= 1;
  const trimmed = out.slice(start, end);
  if (trimmed.length === 0) return { text: '', sourceLines: [] };
  // Also trim leading/trailing whitespace on the very first and last lines like String.prototype.trim().
  trimmed[0] = { ...trimmed[0]!, text: trimmed[0]!.text.trimStart() };
  trimmed[trimmed.length - 1] = {
    ...trimmed[trimmed.length - 1]!,
    text: trimmed[trimmed.length - 1]!.text.trimEnd(),
  };
  return {
    text: trimmed.map((entry) => entry.text).join('\n'),
    sourceLines: trimmed.map((entry) => entry.sourceLine),
  };
}

export function htmlToPlaintext(html: string): string {
  return htmlToPlaintextWithLines(html).text;
}

/** Decode the HTML entities we care about for preview / chunking —
 *  the named-entity short list (`&nbsp;`, `&amp;`, …) plus numeric
 *  refs (`&#8217;`, `&#x2014;`). Not exhaustive (no `&hellip;`, no
 *  full HTML 5 named-entity table) but covers what arxiv / Wikipedia
 *  exports and hand-written notes use in practice. */
function decodeEntities(text: string): string {
  // Decode source references once, not references introduced by another one.
  return text.replace(/&(?:nbsp|amp|lt|gt|quot|apos|#(?:\d+|x[0-9a-f]+));/gi, (entity) => {
    const name = entity.slice(1, -1).toLowerCase();
    switch (name) {
      case 'nbsp': return ' ';
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: {
        const code = name.startsWith('#x') ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
        // Invalid Unicode scalar values render as replacement characters in HTML.
        if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\uFFFD';
        return String.fromCodePoint(code);
      }
    }
  });
}
