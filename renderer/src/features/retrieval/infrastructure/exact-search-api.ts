import { ExactSearchError, type ExactSearchPort } from '@/features/retrieval/application/ports';
import {
  exactSearchFileId,
  type ExactSearchResult,
} from '@/features/retrieval/domain/exact-search';
import { request, type TransportFailure } from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  exactSearchFailureSchema,
  exactSearchRequestSchema,
  exactSearchResponseSchema,
  MAX_EXACT_SEARCH_QUERY_CHARS,
  type ExactSearchResponseWire,
} from '@/protocols/http/search';

function mapResult(result: ExactSearchResponseWire): ExactSearchResult {
  return {
    files: result.files.map((file) => {
      const source = { folderPath: file.folder, path: file.path };
      return {
        id: exactSearchFileId(source),
        matches: file.matches.map((match) => ({
          line: match.line,
          ...(match.pdfPage === undefined ? {} : { pdfPage: match.pdfPage }),
          ...(match.slide === undefined ? {} : { slide: match.slide }),
          ...(match.column === undefined ? {} : { column: match.column }),
          ...(match.sheet === undefined ? {} : { sheet: match.sheet }),
          ...(match.timestampMs === undefined ? {} : { timestampMs: match.timestampMs }),
          ranges: match.ranges.map(([start, end]) => ({ end, start })),
          text: match.text,
        })),
        source,
        totalMatches: file.totalMatches,
      };
    }),
    ...(result.skippedUnpreparedCount === undefined
      ? {}
      : { skippedUnpreparedCount: result.skippedUnpreparedCount }),
    totalMatches: result.totalMatches,
    truncated: result.truncated,
  };
}

function searchFailure({ response, serverMessage }: TransportFailure): ExactSearchError | null {
  const failure = exactSearchFailureSchema.safeParse(response.body);
  if (response.status === 400 && failure.success && failure.data.code === 'QUERY_TOO_LONG') {
    return new ExactSearchError(
      'query-too-long',
      `Search query must be at most ${MAX_EXACT_SEARCH_QUERY_CHARS} characters.`,
      serverMessage === null ? undefined : { cause: new Error(serverMessage) },
    );
  }
  return null;
}

export function createExactSearchAdapter(client: HttpClient): ExactSearchPort {
  return {
    async search(search, signal) {
      if (search.query.trim().length > MAX_EXACT_SEARCH_QUERY_CHARS) {
        throw new ExactSearchError(
          'query-too-long',
          `Search query must be at most ${MAX_EXACT_SEARCH_QUERY_CHARS} characters.`,
        );
      }
      const parsed = exactSearchRequestSchema.safeParse({
        case_strict: search.caseSensitive,
        folder: search.folderPath,
        query: search.query,
        whole_word: search.wholeWord,
      });
      if (!parsed.success) {
        throw new ExactSearchError('unavailable', 'The search request is invalid.');
      }
      return mapResult(
        await request(client, {
          body: parsed.data,
          error: ExactSearchError,
          failure: searchFailure,
          failureSchema: exactSearchFailureSchema,
          method: 'POST',
          path: '/api/project/keyword-search',
          schema: exactSearchResponseSchema,
          signal,
        }),
      );
    },
  };
}
