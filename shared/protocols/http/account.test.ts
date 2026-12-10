import assert from 'node:assert/strict';
import test from 'node:test';

import { hostedOAuthStartResponseSchema } from './account.ts';

test('account OAuth start rejects a non-account purpose', () => {
  assert.equal(
    hostedOAuthStartResponseSchema.safeParse({ flowId: 'f', provider: 'google', purpose: 'embedding', url: 'https://example.com' }).success,
    false,
  );
});
