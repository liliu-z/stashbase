import { describe, expect, it, vi } from 'vite-plus/test';

import type { HttpClient } from '@/platform/http/client';

import { createOnboardingAdapter } from './onboarding-api';

describe('createOnboardingAdapter', () => {
  it('loads and saves onboarding state through /api/onboarding', async () => {
    const request = vi.fn<HttpClient['request']>();
    request
      .mockResolvedValueOnce({
        status: 200,
        body: { completed: false, skipped: false, updatedAt: null },
        headers: {},
      })
      .mockResolvedValueOnce({
        status: 200,
        body: { completed: true, skipped: false, updatedAt: '2026-12-21T00:00:00.000Z' },
        headers: {},
      });

    const adapter = createOnboardingAdapter({ request });
    const signal = new AbortController().signal;

    const initial = await adapter.load(signal);
    expect(initial).toEqual({ completed: false, skipped: false, updatedAt: null });

    const saved = await adapter.save({ completed: true }, signal);
    expect(saved.completed).toBe(true);
    expect(request).toHaveBeenNthCalledWith(2, {
      body: { completed: true },
      method: 'PUT',
      path: '/api/onboarding',
      signal,
    });
  });

  it('rejects malformed responses', async () => {
    const request = vi.fn<HttpClient['request']>().mockResolvedValue({
      status: 200,
      body: { current: null, homeDir: '/project', recent: [] },
      headers: {},
    });
    const adapter = createOnboardingAdapter({ request });
    await expect(adapter.load(new AbortController().signal)).rejects.toThrow(
      'Could not load onboarding preferences.',
    );
  });
});
