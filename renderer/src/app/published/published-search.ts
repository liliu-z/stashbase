/**
 * Read-only ExactSearchPort + IndexDecisionPort for reusing ProjectSearch in the
 * Published Web Edition.
 *
 * Uses `POST <base>/__search` when the host provides it (local mock), and
 * transparently falls back to in-browser keyword search over published text
 * files when the host only serves manifest + raw files (hosted Worker).
 */
import type { PublishedManifestFile } from '@/features/documents/public';
import type { ExactSearchPort, IndexDecisionPort } from '@/features/retrieval/public';

interface PublishedSearchWireResponse {
  files: Array<{
    id: string;
    path: string;
    totalMatches: number;
    matches: Array<{
      line: number;
      text: string;
      ranges: Array<{ start: number; end: number }>;
    }>;
  }>;
  totalMatches: number;
  truncated: boolean;
}

const MAX_CLIENT_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_CLIENT_SEARCH_FILES = 100;
const MAX_MATCHES_PER_FILE = 40;
const MAX_TOTAL_MATCHES = 200;

function encodeSegments(filePath: string): string {
  return filePath.split('/').map(encodeURIComponent).join('/');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function decodeTextIfUtf8(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function createPublishedSearchAdapters(
  baseUrl: string,
  files: readonly PublishedManifestFile[] = [],
  preferClientSearch = false,
  readBytes?: (filePath: string, signal?: AbortSignal) => Promise<Uint8Array>,
): {
  decisionApi: IndexDecisionPort;
  exactApi: ExactSearchPort;
} {
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  let useClientSearch = preferClientSearch;
  const textCache = new Map<string, string | null>();

  async function loadText(
    file: PublishedManifestFile,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (textCache.has(file.path)) return textCache.get(file.path) ?? null;
    if (file.size > MAX_CLIENT_SEARCH_FILE_BYTES) {
      textCache.set(file.path, null);
      return null;
    }
    let bytes: Uint8Array;
    if (readBytes) {
      try {
        bytes = await readBytes(file.path, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        return null;
      }
    } else {
      const response = await fetch(`${normalizedBase}/__raw/${encodeSegments(file.path)}`, {
        signal,
      });
      if (!response.ok) return null;
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    const decoded = decodeTextIfUtf8(bytes);
    textCache.set(file.path, decoded);
    return decoded;
  }

  async function searchInBrowser(
    request: Parameters<ExactSearchPort['search']>[0],
    signal: AbortSignal,
  ): Promise<ReturnType<ExactSearchPort['search']>> {
    const query = request.query.trim();
    if (!query) return { files: [], totalMatches: 0, truncated: false };
    const escaped = escapeRegExp(query);
    const pattern = request.wholeWord
      ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`
      : escaped;
    const regex = new RegExp(pattern, request.caseSensitive ? 'gu' : 'giu');

    const candidateFiles = files
      .filter((file) => !file.path.split('/').some((part) => part.startsWith('.')))
      .slice(0, MAX_CLIENT_SEARCH_FILES);

    const matchedFiles: Array<Awaited<ReturnType<ExactSearchPort['search']>>['files'][number]> = [];
    let totalMatches = 0;
    let truncated = false;

    for (const file of candidateFiles) {
      signal.throwIfAborted();
      const text = await loadText(file, signal);
      if (!text) continue;
      const lines = text.split(/\r?\n/u);
      const matches: Array<{
        line: number;
        text: string;
        ranges: Array<{ start: number; end: number }>;
      }> = [];
      let fileMatches = 0;

      for (let i = 0; i < lines.length; i += 1) {
        const lineText = lines[i] ?? '';
        regex.lastIndex = 0;
        const ranges: Array<{ start: number; end: number }> = [];
        for (let hit = regex.exec(lineText); hit !== null; hit = regex.exec(lineText)) {
          if (hit[0].length === 0) break;
          ranges.push({ start: hit.index, end: hit.index + hit[0].length });
          fileMatches += 1;
          totalMatches += 1;
          if (totalMatches >= MAX_TOTAL_MATCHES) {
            truncated = true;
            break;
          }
        }
        if (ranges.length > 0 && matches.length < MAX_MATCHES_PER_FILE) {
          matches.push({ line: i + 1, text: lineText, ranges });
        }
        if (truncated) break;
      }

      if (matches.length > 0) {
        matchedFiles.push({
          id: file.path,
          source: { folderPath: request.folderPath, path: file.path },
          totalMatches: fileMatches,
          matches,
        });
      }
      if (truncated) break;
    }

    return { files: matchedFiles, totalMatches, truncated };
  }

  const exactApi: ExactSearchPort = {
    async search(request, signal) {
      if (!useClientSearch) {
        const response = await fetch(`${normalizedBase}/__search`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: request.query,
            caseSensitive: request.caseSensitive,
            wholeWord: request.wholeWord,
          }),
          signal,
        });
        if (response.status === 404 || response.status === 405) {
          useClientSearch = true;
          return searchInBrowser(request, signal);
        }
        if (!response.ok) {
          return { files: [], totalMatches: 0, truncated: false };
        }
        const data = (await response.json()) as PublishedSearchWireResponse;
        return {
          files: data.files.map((file) => ({
            id: file.id,
            source: { folderPath: request.folderPath, path: file.path },
            totalMatches: file.totalMatches,
            matches: file.matches,
          })),
          totalMatches: data.totalMatches,
          truncated: data.truncated,
        };
      }
      return searchInBrowser(request, signal);
    },
  };

  const decisionApi: IndexDecisionPort = {
    async dismissWarning() {},
    async resync() {},
  };

  return { decisionApi, exactApi };
}
