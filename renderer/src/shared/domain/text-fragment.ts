/**
 * Shared URL text-fragment (`#:~:text=phrase`) parsing used by Chat citations
 * and Documents link navigation so clicking the same evidence link from either
 * surface locates the same passage.
 */

/** The longest phrase handed to Find; a citation names a spot, not a page. */
const CITED_PHRASE_LIMIT = 300;

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Markdown syntax the author or Agent may have copied with the words, which
 *  the rendered document does not show: emphasis, inline code, and links. */
function visibleText(phrase: string): string {
  return phrase
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/(\*\*|__|[*`])/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** Extracts the `start` phrase from a raw fragment's `:~:text=` directive. */
export function parseTextFragmentPhrase(fragment: string): string | null {
  const directiveIndex = fragment.indexOf(':~:');
  if (directiveIndex < 0) return null;
  const directives = fragment.slice(directiveIndex + 3).split('&');
  const directive = directives.find((part) => part.startsWith('text='))?.slice('text='.length);
  if (!directive) return null;
  const parts = directive.split(',');
  const start = parts.find((part, index) =>
    index === 0 ? !part.endsWith('-') : !part.startsWith('-'),
  );
  if (!start) return null;
  const decoded = decode(start);
  if (decoded === null) return null;
  const phrase = visibleText(decoded).slice(0, CITED_PHRASE_LIMIT).trim();
  return phrase || null;
}

/** Splits a URL fragment (after `#`) into any leading element anchor and any
 *  `:~:text=` citation phrase, without letting a malformed `: ~:` directive
 *  masquerade as an HTML element ID. */
export function splitTextFragment(fragment: string): {
  anchorFragment: string;
  phrase: string | null;
} {
  const directiveIndex = fragment.indexOf(':~:');
  if (directiveIndex < 0) {
    return { anchorFragment: fragment, phrase: null };
  }
  return {
    anchorFragment: fragment.slice(0, directiveIndex),
    phrase: parseTextFragmentPhrase(fragment),
  };
}
