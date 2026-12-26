import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vite-plus/test';

import { DocumentSaveError } from '@/features/documents/test-support';
import {
  useWorkspace,
  useWorkspaceSession,
  type WorkspaceListing,
} from '@/features/workspace/public';
import { createWorkspaceRuntime } from '@/features/workspace/test-support';
import { pendingSourceApi, sourceApi, textSource } from '@/test/fakes/documents';
import {
  folderSession,
  listing,
  listingFile,
  projectApi,
  projectRegistrySnapshot,
  RESEARCH_FOLDER,
  sessionPersistence,
  workspaceRuntimeOptions,
} from '@/test/fakes/workspace';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useDocumentWorkspace } from './use-document-workspace';

const restored = folderSession({
  activeTabId: 'restored-tab',
  tabs: [{ id: 'restored-tab', path: 'plan.md' }],
});

describe('document workspace composition', () => {
  it.each([
    { name: 'root index.html landing page', files: ['index.html'], expected: 'index.html' },
    { name: 'root README.md does not auto-open', files: ['README.md'], expected: null },
    {
      name: 'single template dashboard',
      files: ['AGENTS.md', 'yearly-goals/AGENTS.md', 'yearly-goals/index.html'],
      folders: ['yearly-goals'],
      expected: 'yearly-goals/index.html',
    },
    {
      name: 'multiple modules',
      files: ['AGENTS.md', 'yearly-goals/AGENTS.md', 'yearly-goals/index.html'],
      folders: ['yearly-goals', 'study-tutor'],
      expected: null,
    },
    {
      name: 'existing project with a dashboard',
      files: ['AGENTS.md', 'notes.md', 'yearly-goals/AGENTS.md', 'yearly-goals/index.html'],
      folders: ['yearly-goals'],
      expected: null,
    },
    {
      name: 'index.html opens alongside README.md',
      files: ['README.md', 'index.html'],
      expected: 'index.html',
    },
    {
      name: 'nested landing page',
      files: ['site/index.html', 'linkedin-posts/README.md'],
      expected: null,
    },
    { name: 'empty project', files: [], expected: null },
    { name: 'unreadable landing page', files: ['index.html'], expected: null, unreadable: true },
    { name: 'navigation before listing', files: ['index.html'], expected: null, navigate: true },
  ])(
    'opens the initial landing page as a kept tab once: $name',
    async ({ files, folders, expected, unreadable, navigate }) => {
      const opens = expected !== null;
      const workspace = createWorkspaceRuntime(workspaceRuntimeOptions());
      const persistence = sessionPersistence();
      const project = projectApi();
      const api = pendingSourceApi();
      let nextId = 0;
      const createId = () => `tab-${++nextId}`;
      const initialListing = listing(
        files.map((path) =>
          listingFile({
            path,
            format: path.endsWith('.md') ? 'md' : 'html',
            availability: unreadable ? 'unreadable' : 'available',
          }),
        ),
        folders,
      );
      const { result, rerender } = renderHook(
        ({ currentListing }: { currentListing: WorkspaceListing | undefined }) => {
          const session = useWorkspaceSession(project, persistence);
          return useDocumentWorkspace(
            session.status.kind === 'ready' ? workspace : null,
            session,
            currentListing,
            api,
            createId,
          );
        },
        {
          initialProps: { currentListing: undefined as WorkspaceListing | undefined },
          wrapper: queryWrapper(createTestQueryClient()),
        },
      );
      await waitFor(() => expect(result.current).not.toBeNull());
      expect(result.current?.activeSource()).toBeNull();
      if (navigate) {
        // Even closing a manually chosen file before the listing arrives must
        // not let the delayed default take over the reader's empty workspace.
        await act(async () => {
          await result.current?.open({ folderPath: workspace.scope.folder.path, path: 'plan.md' });
          await result.current?.closeActive();
        });
      }
      rerender({ currentListing: initialListing });
      await waitFor(() =>
        expect(result.current?.store.getState().tabs).toHaveLength(opens ? 1 : 0),
      );
      expect(result.current?.activeSource()).toEqual(
        expected ? { folderPath: workspace.scope.folder.path, path: expected } : null,
      );
      expect(result.current?.store.getState().tabs[0]?.preview).toBe(opens ? false : undefined);
      await act(async () => {
        await result.current?.closeActive();
      });
      // A refresh or newly added index is not another project entry.
      rerender({ currentListing: listing([listingFile({ path: 'index.html', format: 'html' })]) });
      await act(async () => undefined);
      expect(result.current?.activeSource()).toBeNull();
      workspace.dispose();
    },
  );

  it('hydrates document identities, records tab changes, and disposes with the folder scope', async () => {
    const persistence = sessionPersistence({
      load: async () => ({
        activeFolderPath: RESEARCH_FOLDER.path,
        folders: [restored],
        shell: { agentPaneWidth: 576, sidebarOpen: true, sidebarWidth: 300 },
        version: 1,
      }),
    });
    const save = vi.mocked(persistence.save);
    const workspace = createWorkspaceRuntime(
      workspaceRuntimeOptions({ folder: RESEARCH_FOLDER, generation: 2 }),
    );
    let nextId = 0;
    const createId = () => `new-tab-${++nextId}`;
    const api = pendingSourceApi();
    const project = projectApi();

    // The session is reached through the app's own wiring, so the tabs this
    // hook records land in the same snapshot the running window would save.
    const { result, rerender } = renderHook(
      ({ currentWorkspace }) => {
        const session = useWorkspaceSession(project, persistence);
        // The shell only mounts a workspace once the session has settled;
        // the tabs runtime is built from whatever it restored.
        const live = session.status.kind === 'ready' ? currentWorkspace : null;
        return {
          documents: useDocumentWorkspace(
            live,
            session,
            listing([listingFile({ path: 'index.html', format: 'html' })]),
            api,
            createId,
          ),
          session,
        };
      },
      {
        initialProps: { currentWorkspace: workspace as typeof workspace | null },
        wrapper: queryWrapper(createTestQueryClient()),
      },
    );

    await waitFor(() =>
      expect(result.current.documents?.activeSource()).toEqual({
        folderPath: RESEARCH_FOLDER.path,
        path: 'plan.md',
      }),
    );
    const restoredDocument = result.current.documents?.getDocument('restored-tab');
    await act(async () => {
      await result.current.documents?.open({
        folderPath: RESEARCH_FOLDER.path,
        path: 'other.md',
      });
    });
    await act(async () => result.current.session.runtime.flush());

    expect(save.mock.calls.at(-1)?.[0].folders[0]?.tabs).toEqual([
      { id: 'restored-tab', path: 'plan.md' },
      { id: 'new-tab-1', path: 'other.md' },
    ]);

    rerender({ currentWorkspace: null });
    expect(restoredDocument?.signal.aborted).toBe(true);
  });

  it('preserves an unsaved draft across a transient project outage and surfaces an Agent edit conflict on recovery', async () => {
    let unavailable = false;
    let diskContent = 'initial text';
    let diskVersion = 'v1';

    const project = projectApi({
      load: vi.fn(async () =>
        projectRegistrySnapshot({
          activeFolder: unavailable
            ? { ...RESEARCH_FOLDER, unavailable: true as const }
            : RESEARCH_FOLDER,
        }),
      ),
    });
    const persistence = sessionPersistence({
      load: async () => ({
        activeFolderPath: RESEARCH_FOLDER.path,
        folders: [restored],
        shell: { agentPaneWidth: 576, sidebarOpen: true, sidebarWidth: 300 },
        version: 1,
      }),
    });
    const api = sourceApi({
      load: vi.fn(async () => textSource({ content: diskContent, version: diskVersion })),
      overwrite: vi.fn(async (_source, input) => {
        diskContent = input.content;
        diskVersion = 'v3';
        return textSource({ content: diskContent, version: diskVersion });
      }),
      save: vi.fn(async (_source, input) => {
        if (input.baseVersion !== diskVersion) {
          throw new DocumentSaveError('conflict', 'File changed on disk.', {
            currentVersion: diskVersion,
          });
        }
        diskContent = input.content;
        diskVersion = 'v3';
        return textSource({ content: diskContent, version: diskVersion });
      }),
    });
    const queryClient = createTestQueryClient();
    const currentListing = listing([listingFile({ path: 'plan.md', format: 'md' })]);

    const { result } = renderHook(
      () => {
        const session = useWorkspaceSession(project, persistence);
        const workspace = useWorkspace(project, session);
        const documents = useDocumentWorkspace(
          workspace,
          session,
          currentListing,
          api,
          () => 'tab-extra',
        );
        return { documents, workspace };
      },
      { wrapper: queryWrapper(queryClient) },
    );

    await waitFor(() => expect(result.current.documents?.getDocument('restored-tab')).toBeTruthy());
    const initialGeneration = result.current.workspace?.scope.generation;
    const doc = result.current.documents?.getDocument('restored-tab');
    if (!doc) throw new Error('Expected restored tab document runtime');
    act(() => {
      doc.reconcile(textSource({ content: diskContent, version: diskVersion }));
      doc.change('unsaved author draft');
    });
    expect(doc.store.getState().editor?.value).toBe('unsaved author draft');
    expect(doc.store.getState().editor?.baseline).toBe('initial text');

    // 1. Project folder goes temporarily unavailable (e.g. iCloud/drive detach):
    //    the workspace stays mounted and the unsaved draft is NOT discarded.
    unavailable = true;
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(project.load).toHaveBeenCalledTimes(2));
    expect(result.current.workspace?.scope.generation).toBe(initialGeneration);
    expect(doc.signal.aborted).toBe(false);
    expect(doc.store.getState().editor?.value).toBe('unsaved author draft');
    expect(doc.store.getState().editor?.baseline).toBe('initial text');

    // 2. Folder recovers, and meanwhile an Agent modified plan.md on disk to v2.
    unavailable = false;
    diskContent = 'agent revision on disk';
    diskVersion = 'v2';
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(project.load).toHaveBeenCalledTimes(3));
    expect(result.current.workspace?.scope.generation).toBe(initialGeneration);

    // 3. Attempting to save against v1 surfaces a conflict without overwriting disk.
    let saved = true;
    await act(async () => {
      saved = await doc.save(api);
    });
    expect(saved).toBe(false);
    expect(diskContent).toBe('agent revision on disk');
    expect(doc.store.getState().editor?.save).toMatchObject({
      conflict: {
        diskContent: 'agent revision on disk',
        diskVersion: 'v2',
        editorContent: 'unsaved author draft',
      },
      kind: 'conflict',
    });

    // 4. Author resolves by writing their revision against v2.
    await act(async () => {
      saved = await doc.resolveConflict(api, 'overwrite');
    });
    expect(saved).toBe(true);
    expect(diskContent).toBe('unsaved author draft');
    expect(doc.store.getState().editor?.baseline).toBe('unsaved author draft');
    expect(doc.store.getState().editor?.save.kind).toBe('saved');
  });
});
