import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentTabsRuntime } from '@/features/documents/application/tabs-runtime';
import {
  documentQueryScope,
  documentTabsRuntimeOptions,
  documentWindowLifecycle,
  sourceApi,
  textSource,
} from '@/test/fakes/documents';

import { useDocumentSaveBarrier } from './use-document-save-barrier';

afterEach(cleanup);

describe('document native save barrier', () => {
  it('defers Sync for a held edit until its versioned save settles', async () => {
    const onSyncCheck = vi.fn(
      (_handler: (subject: { root: string; path: string | null }) => boolean) => () => undefined,
    );
    const lifecycle = documentWindowLifecycle({ onSyncCheck });
    const api = sourceApi({
      save: vi.fn(async () => textSource({ content: 'desktop draft', version: 'v2' })),
    });
    const root = '/project/notes';
    const runtime = createDocumentTabsRuntime(
      documentTabsRuntimeOptions({ api, folderPath: root }),
    );
    try {
      const document = await runtime.open({ folderPath: root, path: 'plan.md' });
      if (!document) throw new Error('Document did not open.');
      document.reconcile(textSource({ content: 'before' }));
      let held = true;
      document.holdEdits(() => {
        if (!held) return;
        held = false;
        document.change('desktop draft');
      });
      renderHook(() => useDocumentSaveBarrier(runtime, lifecycle));
      const check = onSyncCheck.mock.calls[0]?.[0];
      if (!check) throw new Error('Sync check did not register.');

      expect(check({ root, path: 'another.md' })).toBe(true);
      expect(check({ root, path: 'plan.md' })).toBe(false);
      expect(document.store.getState().editor?.value).toBe('desktop draft');
      expect(check({ root, path: null })).toBe(false);
      const saving = document.save(api);
      expect(check({ root, path: 'plan.md' })).toBe(false);
      expect(await saving).toBe(true);
      expect(api.save).toHaveBeenCalledWith(
        document.scope.source,
        { baseVersion: 'v1', content: 'desktop draft' },
        expect.any(AbortSignal),
      );
      expect(check({ root, path: 'plan.md' })).toBe(true);
      expect(check({ root, path: null })).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('answers from the live runtime and retains a failed draft', async () => {
    const handlers: Array<() => boolean | Promise<boolean>> = [];
    const lifecycle = documentWindowLifecycle({
      onPrepareContextRelease: vi.fn((handler) => {
        const release = () => handler('close');
        handlers.push(release);
        return () => {
          handlers.splice(handlers.indexOf(release), 1);
        };
      }),
    });
    const api = sourceApi({
      save: vi.fn(async () => {
        throw new Error('offline');
      }),
    });
    const runtime = createDocumentTabsRuntime({
      api,
      createId: vi.fn(),
      createQueries: () => documentQueryScope(),
      folderPath: '/project/notes',
      generation: 1,
      restored: {
        activeTabId: 'plan',
        tabs: [{ id: 'plan', source: { folderPath: '/project/notes', path: 'plan.md' } }],
      },
    });
    const document = runtime.getDocument('plan');
    document?.reconcile(textSource({ content: 'before' }));
    document?.change('draft');

    const hook = renderHook(({ current }) => useDocumentSaveBarrier(current, lifecycle), {
      initialProps: { current: runtime as typeof runtime | null },
    });

    let ready = true;
    await act(async () => {
      ready = (await handlers[0]?.()) ?? true;
    });

    expect(ready).toBe(false);
    expect(document?.store.getState().editor?.value).toBe('draft');
    expect(document?.signal.aborted).toBe(false);

    hook.rerender({ current: null });
    expect(await handlers[0]?.()).toBe(true);
  });
});
