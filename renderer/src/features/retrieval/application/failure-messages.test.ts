import { describe, expect, it } from 'vite-plus/test';

import { FeatureError } from '@/shared/domain/feature-error';

import { failureMessage, retrievalFailure } from './failure-messages';

describe('retrieval failure messages', () => {
  it('names every kind the retrieval ladder can report', () => {
    expect(failureMessage('scope-lost')).toContain('no longer available');
    expect(failureMessage('unauthorized')).toContain('no longer');
    expect(failureMessage('unavailable')).toBe('StashBase is unavailable.');
    expect(failureMessage('invalid-response')).toContain('unexpectedly');
  });

  it('reads a refusal through its kind and never repeats a raw message', () => {
    const refusal = new FeatureError('ExactSearchError', 'scope-lost', 'raw detail');
    expect(retrievalFailure(refusal).message).toBe(failureMessage('scope-lost'));
    expect(retrievalFailure(refusal).tone).toBe('capability');
    expect(retrievalFailure(new Error('boom')).message).toBe(failureMessage('unavailable'));
    expect(retrievalFailure(null).message).toBe(failureMessage('unavailable'));
  });
});
