import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';

import { HtmlDocument } from './document';

let userActivationDescriptor: PropertyDescriptor | undefined;

const frames = () => screen.getAllByTitle<HTMLIFrameElement>('dashboard.html HTML preview');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  globalThis.document.documentElement.classList.remove('dark', 'light');
  if (userActivationDescriptor) {
    Object.defineProperty(globalThis.navigator, 'userActivation', userActivationDescriptor);
  } else {
    Reflect.deleteProperty(globalThis.navigator, 'userActivation');
  }
  userActivationDescriptor = undefined;
});

describe('HTML document', () => {
  it('uses an opaque-origin script sandbox and the versioned source asset', async () => {
    const navigation = createDocumentNavigationRuntime('tab-1');
    render(
      <HtmlDocument
        active
        name="archive.html"
        navigation={navigation}
        onNavigate={vi.fn()}
        onOpenExternal={vi.fn(async () => true)}
        resource={{
          kind: 'source',
          url: 'data:text/html,archive',
          version: 'one',
        }}
        source={{ folderPath: '/project', path: 'archive.html' }}
        tabId="tab-1"
      />,
    );

    const frame = screen.getByTitle<HTMLIFrameElement>('archive.html HTML preview');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.referrerPolicy).toBe('no-referrer');
    expect(frame.src).toBe('data:text/html,archive');

    const frameWindow = frame.contentWindow;
    expect(frameWindow).not.toBeNull();
    if (!frameWindow) throw new Error('HTML preview frame has no content window.');
    const postMessage = vi.spyOn(frameWindow, 'postMessage');
    globalThis.document.documentElement.classList.add('dark');
    fireEvent.load(frame);
    expect(postMessage).toHaveBeenCalledWith({ theme: 'dark', type: 'stashbase-theme' }, '*');
    await waitFor(() => expect(navigation.store.getState().find.available).toBe(true));
  });

  it('accepts frame Find replies and routes only user-activated document links', async () => {
    const navigation = createDocumentNavigationRuntime('tab-1');
    const onNavigate = vi.fn();
    const onOpenExternal = vi.fn(async () => true);
    const userActivation = { isActive: false };
    userActivationDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'userActivation',
    );
    Object.defineProperty(globalThis.navigator, 'userActivation', {
      configurable: true,
      value: userActivation,
    });
    render(
      <HtmlDocument
        active
        name="archive.html"
        navigation={navigation}
        onNavigate={onNavigate}
        onOpenExternal={onOpenExternal}
        resource={{
          kind: 'source',
          url: 'data:text/html,archive',
          version: 'one',
        }}
        source={{ folderPath: '/project', path: 'pages/archive.html' }}
        tabId="tab-1"
      />,
    );
    const frame = screen.getByTitle<HTMLIFrameElement>('archive.html HTML preview');
    const frameWindow = frame.contentWindow;
    expect(frameWindow).not.toBeNull();
    if (!frameWindow) throw new Error('HTML preview frame has no content window.');
    const postMessage = vi.spyOn(frameWindow, 'postMessage');

    act(() => navigation.setFindQuery('guide'));
    const request = postMessage.mock.calls.find(
      ([message]) => (message as Record<string, unknown>).type === 'stashbase-find',
    )?.[0] as Record<string, unknown>;
    expect(request.query).toBe('guide');
    act(() => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: {
            current: 1,
            reqId: request.reqId,
            total: 3,
            type: 'stashbase-find-result',
          },
          source: frameWindow,
        }),
      );
    });
    await waitFor(() => expect(navigation.store.getState().find.total).toBe(3));

    act(() => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: { href: 'next.html#details', type: 'stashbase-nav' },
          source: frameWindow,
        }),
      );
    });
    expect(onNavigate).not.toHaveBeenCalled();

    userActivation.isActive = true;
    act(() => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: { href: 'next.html#details', type: 'stashbase-nav' },
          source: frameWindow,
        }),
      );
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: { href: 'https://example.com/guide', type: 'stashbase-open-external' },
          source: frameWindow,
        }),
      );
    });
    expect(onNavigate).toHaveBeenCalledWith({
      anchor: 'details',
      source: { folderPath: '/project', path: 'pages/next.html' },
    });
    expect(onOpenExternal).toHaveBeenCalledWith('https://example.com/guide');

    fireEvent.load(frame);
  });

  it('loads a newer version while the shown frame is settling', () => {
    // The asset query delivers versions through useSyncExternalStore, so a
    // newer version renders at sync priority while the shown page's own ready
    // signal is still queued at default priority.
    let version = 'one';
    const listeners = new Set<() => void>();
    const navigation = createDocumentNavigationRuntime('tab-1');
    function Host() {
      const current = useSyncExternalStore(
        (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        () => version,
      );
      return (
        <HtmlDocument
          active
          name="dashboard.html"
          navigation={navigation}
          onNavigate={vi.fn()}
          onOpenExternal={vi.fn(async () => true)}
          resource={{ kind: 'source', url: `data:text/html,${current}`, version: current }}
          source={{ folderPath: '/project', path: 'dashboard.html' }}
          tabId="tab-1"
        />
      );
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      render(<Host />);
      const [shown] = frames();
      if (!shown) throw new Error('HTML preview frame is missing.');
      fireEvent.load(shown);

      act(() => {
        // Keep the frame's 80 ms ready update and the sync store update in one flush.
        vi.advanceTimersByTime(80);
        version = 'two';
        for (const listener of listeners) listener();
      });
      expect(frames().map((frame) => frame.getAttribute('src'))).toEqual([
        'data:text/html,one',
        'data:text/html,two',
      ]);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('keeps the shown page until its replacement is ready, at the same reading position', async () => {
    const navigation = createDocumentNavigationRuntime('tab-1');
    const page = (version: string) => (
      <HtmlDocument
        active
        name="dashboard.html"
        navigation={navigation}
        onNavigate={vi.fn()}
        onOpenExternal={vi.fn(async () => true)}
        resource={{ kind: 'source', url: `data:text/html,${version}`, version }}
        source={{ folderPath: '/project', path: 'dashboard.html' }}
        tabId="tab-1"
      />
    );
    const view = render(page('one'));
    const [shown] = frames();
    const shownWindow = shown?.contentWindow;
    if (!shown || !shownWindow) throw new Error('HTML preview frame has no content window.');
    fireEvent.load(shown);
    act(() => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'stashbase-scroll-position', x: 0, y: 420 },
          source: shownWindow,
        }),
      );
    });

    view.rerender(page('two'));
    const [, replacement] = frames();
    const replacementWindow = replacement?.contentWindow;
    if (!replacement || !replacementWindow) throw new Error('No replacement frame.');
    // Neither page takes input while one replaces the other.
    expect(frames()[0]).toBe(shown);
    expect(shown.closest('[inert]')).not.toBeNull();
    expect(replacement.closest('[inert]')).not.toBeNull();
    const postMessage = vi.spyOn(replacementWindow, 'postMessage');
    fireEvent.load(replacement);
    await waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'stashbase-scroll-restore', x: 0, y: 420 }),
        '*',
      ),
    );
    expect(frames()).toHaveLength(2);
    expect(screen.getByRole('status').textContent).toBe('Updating page');

    const restore = postMessage.mock.calls.find(
      ([message]) => (message as Record<string, unknown>).type === 'stashbase-scroll-restore',
    )?.[0] as Record<string, unknown>;
    act(() => {
      globalThis.dispatchEvent(
        new MessageEvent('message', {
          data: { reqId: restore.reqId, type: 'stashbase-scroll-restored' },
          source: replacementWindow,
        }),
      );
    });
    // The page and its check land together, after the status has spun.
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Page updated'));
    expect(replacement.closest('[inert]')).toBeNull();
    await waitFor(() => expect(frames()).toEqual([replacement]));
  });

  it('allows user-activated video exports from the sandboxed frame and ignores unactivated ones', () => {
    const navigation = createDocumentNavigationRuntime('tab-export');
    const userActivation = { isActive: false };
    userActivationDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'userActivation',
    );
    Object.defineProperty(globalThis.navigator, 'userActivation', {
      configurable: true,
      value: userActivation,
    });
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-video');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    render(
      <HtmlDocument
        active
        name="index.html"
        navigation={navigation}
        onNavigate={vi.fn()}
        onOpenExternal={vi.fn(async () => true)}
        resource={{ kind: 'source', url: 'data:text/html,card', version: 'v1' }}
        source={{ folderPath: '/project', path: 'christmas-card/index.html' }}
        tabId="tab-export"
      />,
    );

    const frame = screen.getByTitle<HTMLIFrameElement>('index.html HTML preview');
    const sourceWindow = frame.contentWindow;
    expect(sourceWindow).not.toBeNull();
    const bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
      .buffer;

    // Unarmed export without user activation is ignored.
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          data: bytes,
          filename: '../escape.mp4',
          mimeType: 'video/mp4',
          type: 'stashbase-export-file',
        },
        source: sourceWindow,
      }),
    );
    expect(createObjectURL).not.toHaveBeenCalled();

    // User-activated arm permits a single subsequent video export.
    userActivation.isActive = true;
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'stashbase-export-arm' },
        source: sourceWindow,
      }),
    );
    userActivation.isActive = false;
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          data: bytes,
          filename: 'Christmas Card.mp4',
          mimeType: 'video/mp4',
          type: 'stashbase-export-file',
        },
        source: sourceWindow,
      }),
    );
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
    click.mockRestore();
  });

  it('saves user-activated video exports directly into the project folder when onSaveHtmlExport is provided', async () => {
    const navigation = createDocumentNavigationRuntime('tab-export-save');
    const userActivation = { isActive: true };
    userActivationDescriptor = Object.getOwnPropertyDescriptor(
      globalThis.navigator,
      'userActivation',
    );
    Object.defineProperty(globalThis.navigator, 'userActivation', {
      configurable: true,
      value: userActivation,
    });
    const onSaveHtmlExport = vi.fn(async () => 'christmas-card/cards/mom-christmas-card.mp4');

    render(
      <HtmlDocument
        active
        name="index.html"
        navigation={navigation}
        onNavigate={vi.fn()}
        onOpenExternal={vi.fn(async () => true)}
        onSaveHtmlExport={onSaveHtmlExport}
        resource={{ kind: 'source', url: 'data:text/html,card', version: 'v1' }}
        source={{ folderPath: '/project', path: 'christmas-card/index.html' }}
        tabId="tab-export-save"
      />,
    );

    const frame = screen.getByTitle<HTMLIFrameElement>('index.html HTML preview');
    const sourceWindow = frame.contentWindow;
    if (!sourceWindow) throw new Error('expected frame contentWindow');
    const postSpy = vi.spyOn(sourceWindow, 'postMessage');
    const bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
      .buffer;

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'stashbase-export-arm' },
        source: sourceWindow,
      }),
    );
    userActivation.isActive = false;
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          data: bytes,
          filename: 'Mom Christmas Card.mp4',
          id: 7,
          mimeType: 'video/mp4',
          subdir: 'cards',
          type: 'stashbase-export-file',
        },
        source: sourceWindow,
      }),
    );

    await waitFor(() => expect(onSaveHtmlExport).toHaveBeenCalledTimes(1));
    expect(onSaveHtmlExport).toHaveBeenCalledWith(
      { folderPath: '/project', path: 'christmas-card/index.html' },
      expect.objectContaining({
        filename: 'Mom-Christmas-Card.mp4',
        mimeType: 'video/mp4',
        subdir: 'cards',
      }),
    );
    await waitFor(() =>
      expect(postSpy).toHaveBeenCalledWith(
        {
          id: 7,
          path: 'christmas-card/cards/mom-christmas-card.mp4',
          type: 'stashbase-export-result',
        },
        '*',
      ),
    );
  });
});
