import { onlineManager } from '@tanstack/react-query';
/** What the shop shows before, during, and after the published index answers. */
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { TemplatesIndex } from '@/features/templates/application/ports';
import type { TemplateEntry } from '@/features/templates/domain/entry';
import {
  ONBOARDING_FOCUS_SNAPSHOT,
  TEMPLATES_SNAPSHOT,
} from '@/features/templates/domain/snapshot';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useTemplates } from './use-templates';

const bundledId = TEMPLATES_SNAPSHOT[0]?.id ?? '';

function published(overrides: Partial<TemplateEntry> = {}): TemplateEntry {
  return {
    about: null,
    author: null,
    authorUrl: null,
    category: 'writing',
    description: 'Published introduction',
    dir: 'linkedin-posts',
    id: bundledId,
    name: 'LinkedIn Posts',
    screenshot: null,
    sourceUrl: null,
    ...overrides,
  };
}

function mount(loadIndex: () => Promise<TemplatesIndex | null>) {
  return renderHook(() => useTemplates({ loadIndex }), {
    wrapper: queryWrapper(createTestQueryClient()),
  });
}

describe('useTemplates', () => {
  it('paints the bundled shelf on the first frame rather than an empty state', () => {
    const { result } = mount(async () => ({ modules: [published()] }));
    expect(result.current.bundled).toBe(true);
    expect(result.current.entries).toEqual(TEMPLATES_SNAPSHOT);
    expect(result.current.focusOptions).toEqual(ONBOARDING_FOCUS_SNAPSHOT);
  });

  it('replaces the shelf with the published index, fills its gaps, and adopts published focus options', async () => {
    const customFocus = [{ id: 'academic', label: 'Academic writing', icon: 'book-open' }];
    const { result } = mount(async () => ({
      focusOptions: customFocus,
      modules: [published()],
    }));
    await waitFor(() => expect(result.current.bundled).toBe(false));
    expect(result.current.entries[0]?.description).toBe('Published introduction');
    expect(result.current.entries[0]?.about).toEqual(TEMPLATES_SNAPSHOT[0]?.about);
    expect(result.current.focusOptions).toEqual(customFocus);
  });

  it('keeps the bundled shelf when the index cannot be read', async () => {
    const loadIndex = vi.fn(async () => null);
    const { result } = mount(loadIndex);
    await waitFor(() => expect(loadIndex).toHaveBeenCalled());
    expect(result.current.bundled).toBe(true);
    expect(result.current.entries).toEqual(TEMPLATES_SNAPSHOT);
  });

  it('recovers a failed publication on reconnect without restarting the window', async () => {
    const loadIndex = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ modules: [published()] });
    const { result, unmount } = mount(loadIndex);
    try {
      await waitFor(() => expect(loadIndex).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
      });
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(result.current.bundled).toBe(false));
    } finally {
      unmount();
      onlineManager.setOnline(true);
    }
  });
});
