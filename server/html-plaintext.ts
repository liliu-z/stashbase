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

/** A tag of an inline element, or a comment. */
const INLINE_MARKUP = new RegExp(`^<(?:/?(?:${INLINE_ELEMENTS})[\\s/>]|!--.*-->$)`, 'is');

export function htmlToPlaintext(html: string): string {
  // Single combined regex walks heading elements and skips non-indexable
  // blocks (script/style/noscript/template) in one pass, so each heading
  // starts a section of the plaintext.
  const tokenRe = /<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>|<h([1-6])\b[^>]*>([\s\S]*?)<\/h\2\s*>/gi;

  const indexableSegments: string[] = [];
  const plaintextParts: string[] = [];
  let indexableCursor = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(html))) {
    const [, skipTag, level, headingInner] = m;
    indexableSegments.push(html.slice(indexableCursor, m.index));
    indexableCursor = m.index + m[0].length;
    if (skipTag) continue;
    const bodyText = collapseWhitespace(htmlToText(indexableSegments.join('')));
    indexableSegments.length = 0;
    if (bodyText) plaintextParts.push(bodyText, '');
    const headingText = collapseWhitespace(htmlToText(headingInner));
    plaintextParts.push(`${'#'.repeat(Number(level))} ${headingText}`, '');
  }
  indexableSegments.push(html.slice(indexableCursor));
  const tailText = collapseWhitespace(htmlToText(indexableSegments.join('')));
  if (tailText) plaintextParts.push(tailText);

  return plaintextParts.join('\n').trim();
}

function htmlToText(html: string): string {
  const withBreaks = html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(p|div|section|article|li|tr|h[1-6])\s*>/gi, '\n');
  return decodeEntities(withBreaks.replace(/<[^>]+>/g, (tag) => (INLINE_MARKUP.test(tag) ? '' : ' ')));
}

/** Decode the HTML entities we care about for preview / chunking —
 *  the named-entity short list (`&nbsp;`, `&amp;`, …) plus numeric
 *  refs (`&#8217;`, `&#x2014;`). Not exhaustive (no `&hellip;`, no
 *  full HTML 5 named-entity table) but covers what arxiv / Wikipedia
 *  exports and hand-written notes use in practice. */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n: string) => {
      const code = Number(n);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => {
      const code = Number.parseInt(n, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    });
}

function collapseWhitespace(s: string): string {
  return s.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
