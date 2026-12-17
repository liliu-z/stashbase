/**
 * One reader-facing sentence per retrieval refusal.
 *
 * Keyword search and the index decisions report on one ladder, so a surface
 * selects by kind instead of repeating whatever sentence a transport attached.
 */
import { readFailure, type FailureView } from '@/shared/domain/feature-error';

import type { ExactSearchFailureKind } from './ports';

/** Every way a retrieval capability can refuse. */
export type RetrievalFailureKind = ExactSearchFailureKind;

const MESSAGES: Readonly<Record<RetrievalFailureKind, string>> = {
  'invalid-response': 'StashBase answered unexpectedly.',
  'query-too-long':
    'Search query is too long (maximum 4,096 characters). Shorten the text and try again.',
  'scope-lost': 'That project is no longer available in this window.',
  unauthorized: 'This window can no longer run that request.',
  unavailable: 'StashBase is unavailable.',
};

/** The one sentence a reader sees for a refusal. The kind selects it, so no
 *  view has to decide how much of a transport failure to repeat. */
export function failureMessage(kind: RetrievalFailureKind): string {
  return MESSAGES[kind];
}

/** What Quick Open shows when its chunk never arrives or its render throws.
 *  Neither is a refusal on the ladder above: no search ran to report one. */
export const QUICK_OPEN_FAILED = 'Quick Open could not load.';

/** The sentence and tone for a refusal that reached a retrieval surface.
 *  Anything that is not a retrieval failure — a bug, or an error from outside
 *  the ladder — reads as the unavailable line rather than leaking its own. */
export function retrievalFailure(error: unknown): FailureView {
  return readFailure(error, MESSAGES);
}
