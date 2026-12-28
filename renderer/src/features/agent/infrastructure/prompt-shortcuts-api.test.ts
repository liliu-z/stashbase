import { describe, expect, it } from 'vite-plus/test';

import { SHORTCUT_LIMITS as DOMAIN_SHORTCUT_LIMITS } from '@/features/agent/domain/prompt-shortcuts';
import { SHORTCUT_LIMITS as PROTOCOL_SHORTCUT_LIMITS } from '@/protocols/http/prompt-shortcuts';

describe('prompt-shortcuts contract parity', () => {
  it('keeps domain SHORTCUT_LIMITS aligned with the HTTP protocol contract', () => {
    expect(DOMAIN_SHORTCUT_LIMITS).toEqual(PROTOCOL_SHORTCUT_LIMITS);
  });
});
