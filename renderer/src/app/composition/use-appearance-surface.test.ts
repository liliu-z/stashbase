import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { AppearancePort } from '@/features/settings/public';
import type { AppearanceSurface } from '@/shared/domain/appearance';
import { publishAppearanceSurface } from '@/shared/runtime/appearance-surface';
import { appearancePort, appearanceSurface } from '@/test/fakes/settings';

import { useAppearanceSurface } from './use-appearance-surface';

const D = appearanceSurface();
const opened: BroadcastChannel[] = [];

function post(surface: AppearanceSurface): void {
  const channel = new BroadcastChannel('stashbase-appearance');
  opened.push(channel);
  channel.postMessage(surface);
}

const root = () => document.documentElement;

afterEach(() => {
  cleanup();
  for (const channel of opened.splice(0)) channel.close();
  delete root().dataset.readingFont;
  delete root().dataset.readingTextSize;
});

const read: AppearanceSurface = { ...D, readingFont: 'sans', readingTextSize: 6 };

describe('useAppearanceSurface', () => {
  it('applies what the read answered', async () => {
    const port = appearancePort({
      load: async () => read,
    });
    const setAppearance = vi.fn(async () => undefined);
    renderHook(() => useAppearanceSurface(port, setAppearance));

    await waitFor(() => expect(root().dataset.readingFont).toBe('sans'));
    expect(root().dataset.readingTextSize).toBe('6');
    expect(setAppearance).toHaveBeenLastCalledWith(read);
  });

  it("hands this window's own change to the desktop until unmounted", async () => {
    const setAppearance = vi.fn(async () => undefined);
    const { unmount } = renderHook(() =>
      useAppearanceSurface(appearancePort({ load: () => new Promise(() => {}) }), setAppearance),
    );

    publishAppearanceSurface(D);
    expect(setAppearance).toHaveBeenLastCalledWith(D);

    unmount();
    publishAppearanceSurface({ ...D, readingFont: 'sans' });
    expect(setAppearance).toHaveBeenCalledTimes(1);
  });

  it('lets a broadcast mid-read stand against the late answer', async () => {
    let answer: ((preferences: Awaited<ReturnType<AppearancePort['load']>>) => void) | null = null;
    const port = appearancePort({
      load: () => new Promise((resolve) => (answer = resolve)),
    });
    renderHook(() => useAppearanceSurface(port, async () => undefined));
    await waitFor(() => expect(answer).not.toBeNull());

    const chosen: AppearanceSurface = {
      ...D,
      readingFont: 'sans',
      readingTextSize: 6,
    };
    post(chosen);
    await waitFor(() => expect(root().dataset.readingFont).toBe('sans'));

    await act(async () => {
      answer?.({ ...D, readingFont: 'serif', readingTextSize: 1 });
    });

    expect(root().dataset.readingFont).toBe('sans');
    expect(root().dataset.readingTextSize).toBe('6');
  });
});
