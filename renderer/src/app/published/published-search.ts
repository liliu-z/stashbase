/** Read-only ExactSearchPort + IndexDecisionPort for reusing ProjectSearch in the Published Web Edition. */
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

export function createPublishedSearchAdapters(baseUrl: string): {
  decisionApi: IndexDecisionPort;
  exactApi: ExactSearchPort;
} {
  const normalizedBase = baseUrl.replace(/\/+$/, '');

  const exactApi: ExactSearchPort = {
    async search(request, signal) {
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
    },
  };

  const decisionApi: IndexDecisionPort = {
    async dismissWarning() {},
    async resync() {},
  };

  return { decisionApi, exactApi };
}
