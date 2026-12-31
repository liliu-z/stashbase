import path from 'node:path';
import { attachmentImageContentType, VIEWABLE_FILE_EXTENSIONS } from '../shared/file-formats.ts';
import { AGENT_SESSION_QUOTE_MAX, type PassageLocationWire } from '../shared/protocols/http/agent-sessions.ts';
import { isTransientAttachmentPath, transientAttachmentPreviewPath, transientAttachmentPreviewUrl } from './transient-attachments.ts';

export interface RestoredAttachment {
  path: string;
  name: string;
  /** Present only for a transient image restored as a thumbnail. A non-image
   * document card carries no preview URL — it displays a name and grants no
   * read access. */
  previewUrl?: string;
  /** The passage a `Selected passages:` entry quoted from this document. */
  quote?: string;
  /** Structured source location parsed from the passage header when present. */
  location?: PassageLocationWire;
}

/** Rehydrate the generated `Attached files:` suffix into UI attachment data
 * when replaying either supported Agent runtime's persisted transcript, so a
 * file the user attached reads as ONE chip rather than a chip PLUS its raw
 * path leaking back into the shown message. Images become transient
 * thumbnails (transient-only, so an arbitrary image path never gains a preview
 * URL); known documents and other absolute file paths become plain name-only
 * cards, including code, configuration and extensionless sources. These cards grant
 * no read access. A `Selected passages:` block ahead of the suffix becomes
 * quoted document cards. */
export function restoreHistoryAttachments(text: string): { text: string; attachments: RestoredAttachment[] } {
  const marker = '\n\nAttached files:\n';
  const offset = text.lastIndexOf(marker);
  if (offset < 0) return restorePassages(text);
  const before = text.slice(0, offset);
  const attachments: RestoredAttachment[] = [];
  const remaining = text.slice(offset + marker.length).split('\n').filter((line) => {
    if (!line.startsWith('- ')) return true;
    const attachment = historyAttachment(line.slice(2));
    if (!attachment) return true;
    attachments.push(attachment);
    return false;
  });
  const passages = restorePassages(before);
  return {
    text: remaining.length ? `${passages.text}${marker}${remaining.join('\n')}` : passages.text,
    attachments: [...passages.attachments, ...attachments],
  };
}

const PASSAGES_MARKER = 'Selected passages:\n';

const PASSAGE_HEADER_PAGE_RANGE_RE = /^(.+) \(pages (\d+)-(\d+)\)$/u;
const PASSAGE_HEADER_PAGE_RE = /^(.+) \(page (\d+)\)$/u;
const PASSAGE_HEADER_SLIDE_RE = /^(.+) \(slide (\d+)\)$/u;
const PASSAGE_HEADER_SECTION_RE = /^(.+) \(section: ([^\n]+)\)$/u;

function positiveLocationIndex(raw: string): number | null {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value <= 100_000 ? value : null;
}

/** Parse a `- <path>` passage header with an optional trailing `(page N)`,
 * `(pages M-N)`, `(slide N)`, or `(section: …)` locator. Only strips a suffix
 * when the preceding path is itself a known document, so literal filenames
 * containing parentheses stay intact. */
function parsePassageHeader(raw: string): { path: string; location?: PassageLocationWire } {
  const pageRange = PASSAGE_HEADER_PAGE_RANGE_RE.exec(raw);
  if (pageRange) {
    const [, candidate = '', startRaw = '', endRaw = ''] = pageRange;
    const pdfPage = positiveLocationIndex(startRaw);
    const pdfPageEnd = positiveLocationIndex(endRaw);
    if (isKnownDocument(candidate) && pdfPage !== null && pdfPageEnd !== null) {
      return {
        path: candidate,
        location: pdfPageEnd > pdfPage ? { pdfPage, pdfPageEnd } : { pdfPage },
      };
    }
  }
  const singlePage = PASSAGE_HEADER_PAGE_RE.exec(raw);
  if (singlePage) {
    const [, candidate = '', pageRaw = ''] = singlePage;
    const pdfPage = positiveLocationIndex(pageRaw);
    if (isKnownDocument(candidate) && pdfPage !== null) {
      return { path: candidate, location: { pdfPage } };
    }
  }
  const slideMatch = PASSAGE_HEADER_SLIDE_RE.exec(raw);
  if (slideMatch) {
    const [, candidate = '', slideRaw = ''] = slideMatch;
    const slide = positiveLocationIndex(slideRaw);
    if (isKnownDocument(candidate) && slide !== null) {
      return { path: candidate, location: { slide } };
    }
  }
  const sectionMatch = PASSAGE_HEADER_SECTION_RE.exec(raw);
  if (sectionMatch) {
    const [, candidate = '', sectionRaw = ''] = sectionMatch;
    const section = sectionRaw.trim();
    if (isKnownDocument(candidate) && section.length > 0 && section.length <= 256) {
      return { path: candidate, location: { section } };
    }
  }
  return { path: raw };
}

/** Lift the `Selected passages:` block that ends `text` (it precedes any
 * `Attached files:` suffix) into quoted attachments. Each entry is a `- path`
 * line (optionally followed by a `(page N)` / `(pages M-N)` / `(slide N)` /
 * `(section: …)` locator) and its quote, one `  > ` line per quoted line and a
 * bare `  >` for a blank one. A block with any other line is prose someone
 * typed and stays whole; an entry whose path is not a known document, or whose
 * quote is too long to replay, stays in the prose on its own. */
function restorePassages(text: string): { text: string; attachments: RestoredAttachment[] } {
  const found = text.lastIndexOf(`\n\n${PASSAGES_MARKER}`);
  const offset = found < 0 && text.startsWith(PASSAGES_MARKER) ? 0 : found;
  if (offset < 0) return { text, attachments: [] };
  const head = offset === 0 ? 0 : offset + 2;
  const entries: Array<{ path: string; location?: PassageLocationWire; lines: string[]; quote: string[] }> = [];
  for (const line of text.slice(head + PASSAGES_MARKER.length).replace(/\n+$/u, '').split('\n')) {
    const entry = entries.at(-1);
    if (line.startsWith('- ')) {
      const parsed = parsePassageHeader(line.slice(2).trim());
      entries.push({
        path: parsed.path,
        ...(parsed.location ? { location: parsed.location } : {}),
        lines: [line],
        quote: [],
      });
    } else if (entry && (line === '  >' || line.startsWith('  > '))) {
      entry.lines.push(line);
      entry.quote.push(line.slice(4));
    } else return { text, attachments: [] };
  }
  const passages: RestoredAttachment[] = [];
  const kept: string[] = [];
  for (const entry of entries) {
    const quote = entry.quote.join('\n');
    if (quote && quote.length <= AGENT_SESSION_QUOTE_MAX && isKnownDocument(entry.path)) {
      passages.push({
        path: entry.path,
        name: path.basename(entry.path),
        quote,
        ...(entry.location ? { location: entry.location } : {}),
      });
    } else kept.push(...entry.lines);
  }
  const before = text.slice(0, offset);
  return {
    text: kept.length ? `${text.slice(0, head)}${PASSAGES_MARKER}${kept.join('\n')}` : before,
    attachments: passages,
  };
}

/** Classify one `- ` line of the attachment suffix. A derived-file line carries
 * a trailing `(for text context, …)` hint after the path, so read the path up
 * to that. Returns null for a line we should leave in the prose. */
function historyAttachment(rest: string): RestoredAttachment | null {
  // Parentheses and whitespace belong to filenames too. Strip only the
  // generated representation hint, leaving the source spelling untouched.
  const candidate = rest.replace(
    / \((?:for text context, use (?:mcp__stashbase__read_file|stashbase_read_file|StashBase MCP read_file|read_file) with path .*; it returns the derived text representation for this (?:pdf|docx|pptx|xlsx|ods|audio)|derived text is not available yet; .*|StashBase text extraction is not ready; .*)\)$/u,
    '',
  );
  // Prepared-document hints name a folder-relative source. Keep that
  // established document vocabulary; other formats must carry an absolute path.
  if (!path.isAbsolute(candidate) && !isKnownDocument(candidate)) return null;
  // Images are preview-capable and therefore require the stronger transient
  // path check before any broader document-card classification.
  if (attachmentImageContentType(candidate)) return historyImageAttachment(candidate);
  return { path: candidate, name: path.basename(candidate) };
}

/** Build a preview only for an image written by StashBase's transient upload
 * route. Transcript text must never grant read access to arbitrary paths. */
export function historyImageAttachment(candidate: string): RestoredAttachment | null {
  if (!isTransientAttachmentPath(candidate) || !attachmentImageContentType(candidate)) return null;
  return {
    path: candidate,
    name: path.basename(candidate),
    ...(transientAttachmentPreviewPath(candidate) ? { previewUrl: transientAttachmentPreviewUrl(candidate) } : {}),
  };
}

/** Passages retain the document vocabulary of the selection surfaces that
 * create them; explicit file attachments do not require a known extension. */
function isKnownDocument(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
  return ext.length > 0 && (VIEWABLE_FILE_EXTENSIONS as readonly string[]).includes(ext);
}
