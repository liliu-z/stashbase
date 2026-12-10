import { describe, expect, it } from 'vite-plus/test';

import { AGENT_ACCESS_MODES, honoredAccessMode } from './access';

describe('honoredAccessMode', () => {
  it('keeps a mode the runtime honors', () => {
    expect(honoredAccessMode(AGENT_ACCESS_MODES, 'turbo')).toBe('turbo');
  });

  it('settles on Auto when available, else whatever the runtime offers first', () => {
    expect(honoredAccessMode(['auto'], 'turbo')).toBe('auto');
    expect(honoredAccessMode(['turbo'], 'auto')).toBe('turbo');
  });

  it('leaves a session alone when the runtime honors no mode at all', () => {
    expect(honoredAccessMode([], 'auto')).toBe('auto');
  });
});
