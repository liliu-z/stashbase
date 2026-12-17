/**
 * A reply's link to a passage in a project file.
 *
 * The Agent is asked to cite with a text fragment, `path#:~:text=phrase`, the
 * browser's own syntax for "scroll to this text". A line number would drift
 * with every edit the Agent itself makes; a phrase survives them, and the
 * document's Find locates it. Anything else after the path is dropped, so a
 * plain file link still opens its file.
 */
import { parseTextFragmentPhrase } from '@/shared/domain/text-fragment';

export interface CitationHref {
  /** The decoded path before any `?` or `#`. */
  path: string;
  /** The phrase to locate, or null to open the file at the top. */
  phrase: string | null;
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** Splits a local link into its path and cited phrase. Null for a malformed
 *  path, which the transcript leaves as text. */
export function parseCitationHref(href: string): CitationHref | null {
  const hash = href.indexOf('#');
  const beforeHash = hash < 0 ? href : href.slice(0, hash);
  const path = decode(beforeHash.split('?')[0] ?? '');
  if (path === null) return null;
  return { path, phrase: hash < 0 ? null : parseTextFragmentPhrase(href.slice(hash + 1)) };
}
