import { waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import type { AppearanceSurface } from '@/shared/domain/appearance';
import { appearanceSurface as fixture } from '@/test/fakes/settings';

import {
  applyAppearanceSurface,
  connectNativeAppearance,
  publishAppearanceSurface,
  subscribeToAppearanceSurface,
} from './appearance-surface';

const opened: BroadcastChannel[] = [];

function peer(): BroadcastChannel {
  const channel = new BroadcastChannel('stashbase-appearance');
  opened.push(channel);
  return channel;
}

function post(published: AppearanceSurface): void {
  peer().postMessage(published);
}

function surface(overrides: Partial<AppearanceSurface> = {}): AppearanceSurface {
  return { ...fixture(), ...overrides };
}

afterEach(() => {
  for (const channel of opened.splice(0)) channel.close();
  applyAppearanceSurface(fixture());
});

describe('applyAppearanceSurface', () => {
  it('stamps reading typography and focus mode on the document root', () => {
    applyAppearanceSurface(surface({ readingFont: 'sans', readingTextSize: 5, focusMode: true }));

    expect(document.documentElement.dataset.readingFont).toBe('sans');
    expect(document.documentElement.dataset.readingTextSize).toBe('5');
    expect(document.documentElement.dataset.focusMode).toBe('on');
  });

  it('hands every applied surface to the desktop until disconnected', () => {
    const reported: AppearanceSurface[] = [];
    const disconnect = connectNativeAppearance((next) => reported.push(next));
    applyAppearanceSurface(surface({ spellcheck: false }));
    disconnect();
    applyAppearanceSurface(surface());
    expect(reported).toEqual([surface({ spellcheck: false })]);
  });
});

describe('publishAppearanceSurface', () => {
  it('applies to this window and reaches another', async () => {
    const received: AppearanceSurface[] = [];
    peer().addEventListener('message', (event: MessageEvent<AppearanceSurface>) =>
      received.push(event.data),
    );

    publishAppearanceSurface(surface({ readingFont: 'sans', readingTextSize: 5 }));

    expect(document.documentElement.dataset.readingFont).toBe('sans');
    expect(document.documentElement.dataset.readingTextSize).toBe('5');
    await waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual(surface({ readingFont: 'sans', readingTextSize: 5 }));
  });
});

describe('subscribeToAppearanceSurface', () => {
  it('delivers a change made in another window', async () => {
    const received: AppearanceSurface[] = [];
    const stop = subscribeToAppearanceSurface((next) => received.push(next));

    post(surface({ readingTextSize: 6 }));

    await waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]?.readingTextSize).toBe(6);
    stop();
  });

  it('stops delivering after its teardown', async () => {
    const abandoned: AppearanceSurface[] = [];
    subscribeToAppearanceSurface((next) => abandoned.push(next))();

    const kept: AppearanceSurface[] = [];
    const stop = subscribeToAppearanceSurface((next) => kept.push(next));
    post(surface({ readingFont: 'sans' }));

    await waitFor(() => expect(kept).toHaveLength(1));
    expect(abandoned).toEqual([]);
    stop();
  });
});
