import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { failureMessage } from '@/features/settings/application/failure-messages';
import { SettingsError, type AppearancePort } from '@/features/settings/application/ports';
import type { AppearancePreferences } from '@/features/settings/domain/appearance';
import { appearanceSurface } from '@/test/fakes/settings';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useAppearance } from './use-appearance';

const DEFAULTS: AppearancePreferences = appearanceSurface();

interface OpenWrite {
  resolve(saved: AppearancePreferences): void;
  reject(error: unknown): void;
}

function controlledPort(): { port: AppearancePort; writes: OpenWrite[] } {
  const writes: OpenWrite[] = [];
  const port: AppearancePort = {
    load: async () => DEFAULTS,
    update: () =>
      new Promise<AppearancePreferences>((resolve, reject) => {
        writes.push({ resolve, reject });
      }),
  };
  return { port, writes };
}

function mount(port: AppearancePort) {
  return renderHook(() => useAppearance(port), { wrapper: queryWrapper(createTestQueryClient()) });
}

const root = () => document.documentElement;

afterEach(() => {
  cleanup();
  delete root().dataset.readingFont;
  delete root().dataset.readingTextSize;
});

describe('useAppearance', () => {
  it('shows nothing until the read answers', async () => {
    const { result } = mount({ load: async () => DEFAULTS, update: async () => DEFAULTS });

    expect(result.current.preferences).toBeNull();
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.preferences).toEqual(DEFAULTS));
  });

  it('applies the change at once and then the answer the server stood behind', async () => {
    const port: AppearancePort = {
      load: async () => DEFAULTS,
      update: async (change) => ({ ...DEFAULTS, ...change, readingTextSize: 5 }),
    };
    const { result } = mount(port);
    await waitFor(() => expect(result.current.preferences).not.toBeNull());

    act(() => result.current.change({ readingFont: 'sans' }));
    expect(root().dataset.readingFont).toBe('sans');

    await waitFor(() => expect(result.current.preferences?.readingTextSize).toBe(5));
    expect(result.current.preferences?.readingFont).toBe('sans');
    expect(root().dataset.readingTextSize).toBe('5');
    expect(result.current.failure).toBeNull();
  });

  it('puts the confirmed value back when the save is refused', async () => {
    const { port, writes } = controlledPort();
    const { result } = mount(port);
    await waitFor(() => expect(result.current.preferences).not.toBeNull());

    act(() => result.current.change({ readingFont: 'sans' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    await act(async () => {
      writes[0]?.reject(new SettingsError('invalid-request', 'refused'));
    });

    await waitFor(() =>
      expect(result.current.failure?.message).toBe(failureMessage('invalid-request')),
    );
    expect(result.current.preferences?.readingFont).toBe('serif');
    expect(root().dataset.readingFont).toBe('serif');
  });

  it('keeps the newer optimistic choice while an earlier queued write fails', async () => {
    const { port, writes } = controlledPort();
    const { result } = mount(port);
    await waitFor(() => expect(result.current.preferences).not.toBeNull());

    act(() => result.current.change({ readingTextSize: 5 }));
    await waitFor(() => expect(writes).toHaveLength(1));
    act(() => result.current.change({ readingTextSize: 6 }));
    await waitFor(() => expect(result.current.preferences?.readingTextSize).toBe(6));
    expect(writes).toHaveLength(1);

    await act(async () => {
      writes[0]?.reject(new SettingsError('unavailable', 'aborted'));
    });

    expect(result.current.preferences?.readingTextSize).toBe(6);
    expect(root().dataset.readingTextSize).toBe('6');
    await waitFor(() => expect(writes).toHaveLength(2));
    await act(async () => writes[1]?.reject(new Error('Second write refused')));
    await waitFor(() => expect(result.current.preferences?.readingTextSize).toBe(3));
  });
});

it('preserves later editor changes while an earlier pane save fails', async () => {
  const { port, writes } = controlledPort();
  const wrapper = queryWrapper(createTestQueryClient());
  const first = renderHook(() => useAppearance(port), { wrapper });
  await waitFor(() => expect(first.result.current.preferences).not.toBeNull());
  act(() => first.result.current.change({ readingFont: 'sans' }));
  await waitFor(() => expect(writes).toHaveLength(1));
  first.unmount();
  const second = renderHook(() => useAppearance(port), { wrapper });
  await waitFor(() => expect(second.result.current.preferences).not.toBeNull());
  act(() => second.result.current.change({ focusMode: true }));
  await act(async () => writes[0]?.reject(new Error('Font save failed')));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(second.result.current.preferences?.focusMode).toBe(true);
  await act(async () => writes[1]?.resolve({ ...DEFAULTS, focusMode: true }));
  await waitFor(() => expect(second.result.current.preferences?.focusMode).toBe(true));
  expect(second.result.current.preferences?.readingFont).toBe('serif');
});
