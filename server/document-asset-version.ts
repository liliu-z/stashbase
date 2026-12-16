import crypto from 'node:crypto';
import path from 'node:path';
import { Parser } from 'htmlparser2';
import { fileStatVersionAsync, readFileBytesBoundedAsync, resolveAssetAsync } from './active-file-operations.ts';
import { decodeReadableTextBytes } from './text-decoding.ts';

const LOCAL_ROOT = new URL('http://preview.invalid/__project__/');
const MAX_DEPENDENCIES = 256;

/** HTML dashboards often keep their data in a sibling script. The frame's
 * reload identity includes directly declared local scripts and stylesheets;
 * source/write versions remain independent of these preview dependencies. */
export async function documentAssetInfoAsync(name: string): Promise<{ version: string; encoding?: string } | null> {
  const sourceVersion = await fileStatVersionAsync(name);
  if (!sourceVersion) return null;
  if (!['.html', '.htm'].includes(path.extname(name).toLowerCase())) return { version: sourceVersion };
  const absolute = await resolveAssetAsync(name);
  if (!absolute) return null;
  const bytes = await readFileBytesBoundedAsync(absolute);
  const { content: html, encoding } = decodeReadableTextBytes(name, bytes);
  const documentUrl = new URL(name.split('/').map(encodeURIComponent).join('/'), LOCAL_ROOT);
  let base = documentUrl;
  let hasBase = false;
  const references: string[] = [];
  // Like link maintenance, ignore inert template content. A base element
  // inside a template does not establish the active document's base URL.
  let templateDepth = 0;
  const parser = new Parser({
    onopentag(tag, attributes) {
      if (tag === 'template') templateDepth++;
      if (templateDepth > 0) return;
      if (tag === 'base' && attributes.href !== undefined && !hasBase) {
        hasBase = true;
        try { base = new URL(attributes.href, documentUrl); } catch { /* invalid base leaves the document URL */ }
      }
      if (tag === 'script' && attributes.src) references.push(attributes.src);
      if (tag === 'link' && attributes.rel?.toLowerCase().split(/\s+/).includes('stylesheet') && attributes.href) {
        references.push(attributes.href);
      }
    },
    onclosetag(tag) {
      if (tag === 'template' && templateDepth > 0) templateDepth--;
    },
  }, { decodeEntities: true });
  parser.end(html);
  const dependencies = new Set<string>();
  for (const reference of references) {
    let url: URL;
    try { url = new URL(reference, base); } catch { continue; }
    if (url.origin !== LOCAL_ROOT.origin || !url.pathname.startsWith(LOCAL_ROOT.pathname)) continue;
    let relative: string;
    try { relative = decodeURIComponent(url.pathname.slice(LOCAL_ROOT.pathname.length)); } catch { continue; }
    dependencies.add(relative);
    if (dependencies.size > MAX_DEPENDENCIES) {
      throw Object.assign(new Error('HTML preview has too many local script and stylesheet references'), { status: 413 });
    }
  }
  const versions = await Promise.all([...dependencies].sort().map(async (relative) =>
    // Existing path authority rejects escapes and symlinks outside this
    // project. Missing resources participate so creation/deletion reloads.
    [relative, await fileStatVersionAsync(relative)],
  ));
  return {
    version: `html:${crypto.createHash('sha256').update(JSON.stringify([sourceVersion, versions])).digest('hex')}`,
    ...(encoding ? { encoding } : {}),
  };
}
