/**
 * Cross-reference link maintenance: when a file or folder is renamed
 * or moved, walk every other note in the folder and rewrite any link
 * that resolves to the moved item so it still points at the right
 * place. Also handles re-relativising links inside the moved file
 * itself when its parent depth changed.
 *
 * The async planner captures source versions before rename; apply and rollback
 * share the normal save transaction and refuse newer source content.
 *
 * Scope:
 *   - Markdown `[text](url)`, `![alt](url)`, and active `[id]: url` reference definitions.
 *   - HTML anchor hrefs and static image, script and link resource URLs.
 *
 * Out of scope (left untouched):
 *   - CSS and JavaScript URL expressions, srcset, and external resources.
 *   - External URLs, `mailto:`, fragment-only `#anchor`.
 *
 * Path semantics:
 *   - Hrefs starting with `/` are treated as folder-root absolute
 *     (after stripping the leading slash). Anything that resolves
 *     outside the folder root is skipped.
 *   - `?query` and `#anchor` suffixes are preserved verbatim.
 *   - Each path segment is percent-decoded before matching, as the reader
 *     resolves links (`renderer/src/features/documents/domain/link-target.ts`),
 *     so `My%20Note.md` names `My Note.md`. A rewritten path encodes only the
 *     characters that would otherwise break or change the link (spaces, `%`,
 *     `?`, `#`, and the format's own delimiters); other text, including
 *     non-ASCII names, stays as written.
 */
import path from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { decodeHTMLAttribute } from 'entities';
import { Parser } from 'htmlparser2';
import { decodeString } from 'micromark-util-decode-string';
import { replaceMentionTokens } from '../shared/mention-tokens.ts';
import { detectFormat } from './format.ts';
import { listFilesAsync } from './file-listing.ts';
import { logger, errorMessage } from './log.ts';
import { projectOperationError } from './project-operations/errors.ts';
import { fileChanged, readTextSnapshotAsync, replaceTextSnapshotAsync, textVersion, withTextFileTransaction } from './text-file-transaction.ts';

const log = logger('links');

const { posix } = path;

export interface RenameEntry {
  /** `file`: exact path match only. `folder`: also matches paths under `old/`. */
  kind: 'file' | 'folder';
  /** Pre-rename folder-relative POSIX path. */
  old: string;
  /** Post-rename folder-relative POSIX path. */
  new: string;
}

interface CascadeResult {
  /** Files whose contents were rewritten + saved to disk. */
  updated: Array<{ name: string; changes: number }>;
  /** Files that failed to read / write. */
  failed: Array<{ name: string; error: string }>;
}

export interface AppliedRenamePlanAsync extends CascadeResult {
  rollback: () => Promise<void>;
}

export interface PlanEntry {
  /** Path BEFORE the rename. Used to read the source from disk. */
  fromName: string;
  /** Path AFTER the rename. The plan writer saves to this location. */
  toName: string;
  /** Rewritten body. */
  newContent: string;
  /** Exact bytes used to prepare this rewrite. */
  baseVersion: string;
  /** Number of `<a>` hrefs that changed. */
  changes: number;
}

interface LinkMatch {
  /** Inclusive start index of the URL portion within the original content. */
  start: number;
  /** Exclusive end index. */
  end: number;
  /** The raw href text. */
  href: string;
  /** Destination after markup escapes/entities, before URL percent decoding. */
  target: string;
  /** Full markup span, confirmed against CommonMark for Markdown links. */
  markupStart: number;
  markupEnd: number;
  /** How the destination was written, which decides how a rewrite encodes it. */
  style: LinkStyle;
  /** Browser-loaded URLs resolve against the HTML base, unlike app navigation. */
  asset?: true;
}

/** `md-angle` is a Markdown `<destination>`: spaces are literal there, but
 *  `<`, `>` and line breaks are not. */
type LinkStyle = 'md' | 'md-angle' | 'html';

function extractMdLinks(content: string): LinkMatch[] {
  // CommonMark owns recognition and destination token spans: escaped prose and
  // code examples stay literal, wrapped multiline inline links keep their
  // whitespace, and duplicate definitions follow the first-wins rule.
  interface CapturedDestination {
    node: unknown;
    start: number;
    end: number;
    style: 'md' | 'md-angle';
  }
  interface DestinationToken {
    start: { offset: number };
    end: { offset: number };
  }
  interface CompilerThis {
    stack: readonly unknown[];
  }
  const captures: CapturedDestination[] = [];
  const capture = (style: 'md' | 'md-angle', trimDelimiters: number) =>
    function (this: CompilerThis, token: DestinationToken) {
      const node = this.stack.at(-1);
      if (!node) return;
      captures.push({
        node,
        start: token.start.offset + trimDelimiters,
        end: token.end.offset - trimDelimiters,
        style,
      });
    };

  fromMarkdown(content, {
    mdastExtensions: [
      {
        enter: {
          resourceDestinationLiteral: capture('md-angle', 1),
          resourceDestinationRaw: capture('md', 0),
          definitionDestinationLiteral: capture('md-angle', 1),
          definitionDestinationRaw: capture('md', 0),
        } as Record<string, (this: CompilerThis, token: DestinationToken) => undefined>,
      },
    ],
  });

  const activeDefinitions = new Set<string>();
  const matches: LinkMatch[] = [];
  for (const { node, start, end, style } of captures) {
    const candidate = node as {
      type?: unknown;
      url?: unknown;
      identifier?: unknown;
      position?: { start?: { offset?: number }; end?: { offset?: number } };
    };
    const isDefinition = candidate.type === 'definition';
    if (candidate.type !== 'link' && candidate.type !== 'image' && !isDefinition) continue;
    if (typeof candidate.url !== 'string') continue;
    if (isDefinition) {
      if (typeof candidate.identifier !== 'string' || activeDefinitions.has(candidate.identifier)) continue;
      activeDefinitions.add(candidate.identifier);
    }
    const markupStart = candidate.position?.start?.offset;
    const markupEnd = candidate.position?.end?.offset;
    if (markupStart === undefined || markupEnd === undefined) continue;
    matches.push({
      start,
      end,
      href: content.slice(start, end),
      target: candidate.url,
      markupStart,
      markupEnd,
      style,
    });
  }
  return matches.sort((a, b) => a.start - b.start);
}

/** HTML owns tag/attribute recognition, so comments, scripts, data-href and
 * duplicate attributes cannot masquerade as the anchor's actual destination.
 * Keep source offsets: parsing never reserializes the user's HTML. */
function extractHtmlLinks(content: string): { links: LinkMatch[]; base?: string } {
  const links: LinkMatch[] = [];
  let tag = '';
  let seen = false;
  let templateDepth = 0;
  let base: string | undefined;
  const parser = new Parser({
    onopentagname(name) {
      tag = name;
      seen = false;
    },
    onattribute(name, target, quote) {
      const asset = ((tag === 'img' || tag === 'script') && name === 'src') || (tag === 'link' && name === 'href');
      if ((!asset && !(tag === 'a' && name === 'href')) || seen) return;
      seen = true;
      if (quote !== '"' && quote !== "'") return;
      const raw = content.slice(parser.startIndex, parser.endIndex);
      const opening = raw.indexOf(quote, raw.indexOf('=') + 1);
      if (opening < 0 || !raw.endsWith(quote)) return;
      const value = raw.slice(opening + 1, -1);
      const from = asset ? value.match(/^[\t\n\f\r ]*/)?.[0].length ?? 0 : 0;
      const trimmed = asset ? value.slice(from).replace(/[\t\n\f\r ]+$/, '') : value;
      const start = parser.startIndex + opening + 1 + from;
      const end = start + trimmed.length;
      links.push({
        start, end, href: trimmed, target: asset ? target.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '') : target, style: 'html',
        markupStart: parser.startIndex, markupEnd: parser.endIndex,
        ...(asset ? { asset: true as const } : {}),
      });
    },
    onopentag(name, attributes) {
      if (name === 'template') templateDepth++;
      if (name === 'base' && templateDepth === 0 && base === undefined) base = attributes.href;
    },
    onclosetag(name) {
      if (name === 'template') templateDepth--;
    },
  }, { decodeEntities: true });
  parser.end(content);
  return { links, ...(base !== undefined ? { base } : {}) };
}

function assetBaseDirectory(directory: string, base: string | undefined): string | null {
  if (base === undefined) return directory;
  // Root-relative asset URLs belong to the HTTP origin, not the project.
  // The synthetic prefix keeps relative base paths scoped to this project.
  const root = new URL('https://preview.invalid/project/');
  const encoded = directory.split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const parent = new URL(encoded ? `${encoded}/` : './', root);
  try {
    const baseUrl = new URL(base, new URL('document.html', parent));
    if (baseUrl.origin !== root.origin || !baseUrl.pathname.startsWith(root.pathname)) return null;
    const relative = baseUrl.pathname.slice(root.pathname.length);
    const baseDir = relative.endsWith('/') ? relative.slice(0, -1) : posix.dirname(relative);
    return baseDir === '.' ? '' : decodeLinkPath(baseDir);
  } catch {
    return null;
  }
}

/** Percent-decode each `/`-separated segment the way the reader does. A
 *  segment that is not valid percent-encoding is kept as written (a name may
 *  contain a bare `%`). Returns null when decoding would produce a separator
 *  or a dot segment, which the reader refuses to treat as a project link. */
function decodeLinkPath(pathPart: string): string | null {
  const segments: string[] = [];
  for (const raw of pathPart.split('/')) {
    let segment = raw;
    try { segment = decodeURIComponent(raw); } catch { /* keep the literal segment */ }
    if (segment !== raw && (/[\\/]/.test(segment) || segment === '.' || segment === '..')) return null;
    segments.push(segment);
  }
  return segments.join('/');
}

/** Markdown destinations end at whitespace or `)` and treat `<`/`>` as
 *  delimiters; HTML attributes end at their quote. `%`, `?` and `#` would be
 *  read back as an escape, a query or an anchor in either format. */
const LINK_UNSAFE: Record<LinkStyle, RegExp> = {
  md: /[%?&#\s()<>]/gu,
  'md-angle': /[%?&#<>\n\r]/gu,
  html: /[%?&#\s"'<>]/gu,
};

function encodeLinkPath(name: string, style: LinkStyle): string {
  // encodeURIComponent leaves `(`, `)` and `'` as they are, so ASCII is
  // escaped by hand; Unicode whitespace still takes its UTF-8 escape.
  return name.replace(LINK_UNSAFE[style], (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x80 ? `%${code.toString(16).toUpperCase().padStart(2, '0')}` : encodeURIComponent(ch);
  });
}

/** Split a markup-decoded href into its folder-relative path target and any
 *  `?query` / `#anchor` tail. Returns null for external URLs,
 *  anchor-only links, or anything that escapes the folder root. */
function resolveLink(href: string, fileDir: string): { path: string; suffix: string } | null {
  if (!href || href.startsWith('#')) return null;
  // Any explicit scheme — http(s), mailto, data, file, ...
  if (/^[a-z][a-z0-9+.\-]*:/i.test(href)) return null;
  // Protocol-relative links (`//example.com/x`) are external too.
  if (href.startsWith('//')) return null;

  let pathPart = href;
  let suffix = '';
  const hashIdx = pathPart.indexOf('#');
  const queryIdx = pathPart.indexOf('?');
  const cuts: number[] = [];
  if (hashIdx >= 0) cuts.push(hashIdx);
  if (queryIdx >= 0) cuts.push(queryIdx);
  if (cuts.length) {
    const cut = Math.min(...cuts);
    suffix = pathPart.slice(cut);
    pathPart = pathPart.slice(0, cut);
  }
  if (!pathPart) return null;
  const decoded = decodeLinkPath(pathPart);
  if (decoded === null) return null;
  pathPart = decoded;

  let resolved: string;
  if (pathPart.startsWith('/')) {
    resolved = pathPart.slice(1);
  } else {
    resolved = posix.normalize(posix.join(fileDir, pathPart));
  }
  resolved = resolved.replace(/^\/+/, '').replace(/\/+$/, '');
  if (resolved === '..' || resolved.startsWith('../') || resolved === '.') return null;

  return { path: resolved, suffix };
}

/** Forward-map a path through the rename mapping (current → future). */
function applyRenameForward(name: string, renames: RenameEntry[]): string {
  for (const r of renames) {
    if (r.kind === 'file') {
      if (name === r.old) return r.new;
    } else {
      if (name === r.old) return r.new;
      if (name.startsWith(r.old + '/')) return r.new + name.slice(r.old.length);
    }
  }
  return name;
}

/** Keep the original suffix bytes after resolving its markup semantics. A
 * delimiter may itself be an entity or Markdown escape, so find the raw tail
 * whose decoded spelling is the resolved suffix rather than cutting at `#`
 * inside a numeric entity. Never guess when a suffix cannot be retained. */
function originalSuffix(href: string, suffix: string, style: LinkStyle): string | null {
  if (!suffix || href.endsWith(suffix)) return suffix;
  const decode = style === 'html' ? decodeHTMLAttribute : decodeString;
  for (const match of href.matchAll(/[?#&\\]/g)) {
    const candidate = href.slice(match.index);
    if (decode(candidate) === suffix) return candidate;
  }
  return null;
}

/** Decide what the link href should become after the rename. Returns
 *  `null` when the link is untouchable (external, broken, etc.) or
 *  doesn't need rewriting. */
function rewriteOneHref(
  href: string,
  target: string,
  fromDir: string,
  toDir: string,
  renames: RenameEntry[],
  style: LinkStyle,
): string | null {
  const resolved = resolveLink(target, fromDir);
  if (!resolved) return null;
  const newTarget = applyRenameForward(resolved.path, renames);
  // If nothing about the target changed AND the source file didn't
  // move, the relative href is still correct.
  if (newTarget === resolved.path && fromDir === toDir) return null;
  const newPath = toDir
    ? (posix.relative(toDir, newTarget) || '.')
    : newTarget;
  const suffix = originalSuffix(href, resolved.suffix, style);
  if (suffix === null) return null;
  const newHref = encodeLinkPath(newPath, style) + suffix;
  return newHref === href ? null : newHref;
}

/** Pure-string rewrite of every `<a>` / `[..]` href in `content`,
 *  re-relativised from `fromDir` to `toDir` and remapped through
 *  `renames`. Used both during cascade and exposed for tests. */
function rewriteLinks(opts: {
  content: string;
  format: 'md' | 'html';
  fromDir: string;
  toDir: string;
  renames: RenameEntry[];
}): { content: string; changes: number } {
  const { content, format, fromDir, toDir, renames } = opts;
  const { links: matches, base } = format === 'md' ? { links: extractMdLinks(content), base: undefined } : extractHtmlLinks(content);
  if (matches.length === 0) return { content, changes: 0 };

  let changes = 0;
  let result = content;
  const fromAssetDir = assetBaseDirectory(fromDir, base);
  const toAssetDir = assetBaseDirectory(toDir, base);
  // Splice from the back so earlier offsets stay valid.
  for (let i = matches.length - 1; i >= 0; i--) {
    const m = matches[i];
    if (m.asset && (fromAssetDir === null || toAssetDir === null || m.target.startsWith('/'))) continue;
    const newHref = rewriteOneHref(
      m.href, m.target, m.asset ? fromAssetDir! : fromDir, m.asset ? toAssetDir! : toDir, renames, m.style,
    );
    if (newHref == null) continue;
    result = result.slice(0, m.start) + newHref + result.slice(m.end);
    changes++;
  }
  return { content: result, changes };
}

function dirOf(name: string): string {
  const d = posix.dirname(name);
  return d === '.' ? '' : d;
}

/** A file that can't be read as text can't have a link rewritten, so it must
 *  not block a move elsewhere in the project. */
const UNREADABLE_TEXT_CODES = new Set(['UNSUPPORTED_ENCODING', 'UNSUPPORTED_FORMAT', 'FILE_TOO_LARGE', 'EACCES', 'EPERM']);
const LINK_SCAN_BATCH = 8;

/** `skipped` collects the Markdown/HTML files left unchanged because they
 *  can't be read as text (for example a Windows-1252 HTML export). */
export async function planRenameLinksAsync(renames: RenameEntry[], skipped: string[] = [], source?: string): Promise<PlanEntry[]> {
  if (renames.length === 0) return [];
  const out: PlanEntry[] = [];
  const files = new Set((await listFilesAsync()).map((entry) => entry.name));
  const renamesCompanion = source !== undefined && renames.some((entry) =>
    entry.kind === 'folder' && posix.basename(entry.old) !== posix.basename(entry.new));
  // Apply the moved source last so a failed cascade can restore its original
  // file identity. Include explicit sources even when the tree omits them.
  if (source !== undefined) {
    files.delete(source);
    files.add(source);
  }
  const planFile = async (fromName: string): Promise<PlanEntry | 'skipped' | undefined> => {
    const format = detectFormat(fromName);
    if (format !== 'md' && format !== 'html') return;
    let snapshot: Awaited<ReturnType<typeof readTextSnapshotAsync>>;
    try {
      snapshot = await readTextSnapshotAsync(fromName);
    } catch (err: unknown) {
      if (!UNREADABLE_TEXT_CODES.has(String((err as { code?: unknown })?.code))) throw err;
      if (renamesCompanion && fromName === source) {
        throw projectOperationError('The companion folder cannot be renamed because its document links cannot be safely updated.', 409, 'COMPANION_LINKS_UNREADABLE');
      }
      return 'skipped';
    }
    if (!snapshot) return;
    const { content } = snapshot;
    const toName = applyRenameForward(fromName, renames);
    const rewritten = rewriteLinks({
      content,
      format,
      fromDir: dirOf(fromName),
      toDir: dirOf(toName),
      renames,
    });
    if (rewritten.changes === 0) return;
    return { fromName, toName, newContent: rewritten.content, changes: rewritten.changes, baseVersion: snapshot.version };
  };
  const names = [...files];
  // Bound simultaneous reads without changing plan, skip, or error order.
  // Every write still checks the version captured by its own bounded read.
  for (let start = 0; start < names.length; start += LINK_SCAN_BATCH) {
    const batch = names.slice(start, start + LINK_SCAN_BATCH);
    const results = await Promise.allSettled(batch.map(planFile));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value === 'skipped') skipped.push(batch[index]!);
      else if (result.value) out.push(result.value);
    }
  }
  const schedulePlan = await planScheduledTaskRenamesAsync(renames);
  if (schedulePlan) out.push(schedulePlan);
  return out;
}

/** Update structured `files[]` references (and exact `@path` mention tokens)
 *  inside `.schedules.json` when a referenced file or folder is moved/renamed.
 *  Preserves all unknown fields and leaves natural-language prose untouched. */
async function planScheduledTaskRenamesAsync(renames: RenameEntry[]): Promise<PlanEntry | null> {
  let snapshot: Awaited<ReturnType<typeof readTextSnapshotAsync>>;
  try {
    snapshot = await readTextSnapshotAsync('.schedules.json');
  } catch {
    return null;
  }
  if (!snapshot) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(snapshot.content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const tasks = (parsed as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return null;

  const directFileRenames = new Map<string, string>();
  for (const entry of renames) {
    if (entry.kind === 'file' && entry.old !== entry.new) {
      directFileRenames.set(entry.old, entry.new);
    }
  }

  let changes = 0;
  for (const task of tasks) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
    const record = task as { files?: unknown; prompt?: unknown };
    const promptRenames = new Map(directFileRenames);
    let taskFileChanged = false;
    if (Array.isArray(record.files)) {
      const updatedFiles: unknown[] = [];
      for (const entry of record.files) {
        if (typeof entry !== 'string') {
          updatedFiles.push(entry);
          continue;
        }
        const next = applyRenameForward(entry, renames);
        if (next !== entry) {
          changes += 1;
          taskFileChanged = true;
          promptRenames.set(entry, next);
        }
        updatedFiles.push(next);
      }
      record.files = updatedFiles;
    }
    if (typeof record.prompt === 'string' && promptRenames.size > 0) {
      const nextPrompt = replaceMentionTokens(record.prompt, promptRenames);
      if (nextPrompt !== record.prompt) {
        record.prompt = nextPrompt;
        if (!taskFileChanged) changes += 1;
      }
    }
  }
  if (changes === 0) return null;
  return {
    fromName: '.schedules.json',
    toName: '.schedules.json',
    newContent: `${JSON.stringify(parsed, null, 2)}\n`,
    changes,
    baseVersion: snapshot.version,
  };
}

export async function applyRenamePlanAsync(plan: PlanEntry[], stopOnFailure = false): Promise<AppliedRenamePlanAsync> {
  const updated: CascadeResult['updated'] = [];
  const failed: CascadeResult['failed'] = [];
  const originals: Array<{ name: string; content: string; writtenVersion: string }> = [];
  for (const entry of plan) {
    try {
      await withTextFileTransaction(entry.toName, async () => {
        const original = await readTextSnapshotAsync(entry.toName);
        if (!original || original.version !== entry.baseVersion) throw fileChanged(original?.version ?? null);
        await replaceTextSnapshotAsync(entry.toName, entry.newContent, original.version);
        originals.push({ name: entry.toName, content: original.content, writtenVersion: textVersion(entry.newContent) });
        updated.push({ name: entry.toName, changes: entry.changes });
      });
    } catch (err: unknown) {
      failed.push({ name: entry.toName, error: errorMessage(err) });
      if (stopOnFailure) break;
    }
  }
  return {
    updated,
    failed,
    rollback: async () => {
      for (const original of [...originals].reverse()) {
        try {
          await withTextFileTransaction(original.name, () =>
            replaceTextSnapshotAsync(original.name, original.content, original.writtenVersion));
        } catch (err: unknown) {
          log.error(`failed to roll back link rewrite in ${original.name}:`, err);
        }
      }
    },
  };
}
