/**
 * One open source tab in a mounted Documents workspace, for the suites that
 * exercise a document through it.
 *
 * Text, JSON, Markdown, conflict, and viewer behaviour all run between a real
 * tabs runtime, its query scope, and the workspace that renders the active
 * tab, so each suite needs the same standing workspace with one restored tab.
 * The wiring is here so the suites cannot drift into testing slightly
 * different workspaces.
 *
 * Only a test file imports this.
 */
import { EditorView } from '@codemirror/view';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeAll, vi } from 'vite-plus/test';

import type { DocumentSourcePort } from '@/features/documents/application/ports';
import { createDocumentQueryScope } from '@/features/documents/application/queries';
import { createDocumentTabsRuntime } from '@/features/documents/application/tabs-runtime';
import {
  DocumentWorkspace,
  type DocumentWorkspaceProps,
} from '@/features/documents/ui/workspace/workspace';
import {
  assetApi,
  docxPreviewApi,
  genericPreviewApi,
  pptxPreviewApi,
  tableApi,
} from '@/test/fakes/documents';
import { createTestQueryClient, withQueryClient } from '@/test/query';

/** A port call that never settles, for the viewers a test leaves pending. */
export function pending(): () => Promise<never> {
  return () => new Promise<never>(() => undefined);
}

const runtimes: ReturnType<typeof createDocumentTabsRuntime>[] = [];

const VIEWER_LOADERS = {
  generic: () => import('./viewers/generic'),
  html: () => import('./viewers/html'),
  image: () => import('./viewers/image'),
  json: () => import('./viewers/json'),
  markdown: () => import('./viewers/markdown'),
  'plain-text': () => import('./viewers/plain-text'),
  pptx: () => import('./viewers/pptx'),
} as const;

type PreloadableViewer = keyof typeof VIEWER_LOADERS;

export function preloadSourceViewers(...preload: PreloadableViewer[]): void {
  if (preload.length === 0) return;
  beforeAll(async () => {
    await Promise.all(preload.map((viewer) => VIEWER_LOADERS[viewer]()));
  }, 60_000);
}

/**
 * Tear the workspace down after each test in the calling suite, and optionally
 * preload `React.lazy` viewer chunks in `beforeAll` so cold module transforms
 * do not consume the per-test or `findBy*` timeouts under parallel load.
 */
export function registerSourceCleanup(...preload: PreloadableViewer[]): void {
  preloadSourceViewers(...preload);
  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    for (const runtime of runtimes.splice(0)) runtime.dispose();
  });
}

/** The workspace props a suite may replace; the rest stay pending fakes. */
type SourceOptions = Partial<
  Pick<
    DocumentWorkspaceProps,
    | 'assetApi'
    | 'exportApi'
    | 'genericPreviewApi'
    | 'mediaTranscriptApi'
    | 'pptxPreviewApi'
    | 'onAskAgent'
    | 'onInputActivity'
    | 'recordUsage'
    | 'tableApi'
    | 'onNavigate'
    | 'onOpenExternal'
    | 'onOpenPrepared'
    | 'onReveal'
    | 'renderPreparation'
  >
>;

/** Mount the workspace with `source` restored as its one active tab. */
export function renderSource(
  api: DocumentSourcePort,
  source = { folderPath: '/project/notes', path: 'plan.md' },
  options: SourceOptions = {},
) {
  const queryClient = createTestQueryClient();
  let nextId = 1;
  const runtime = createDocumentTabsRuntime({
    api,
    createId: () => `tab-${++nextId}`,
    createQueries: (scope) => createDocumentQueryScope(queryClient, scope),
    folderPath: '/project/notes',
    generation: 1,
    restored: {
      activeTabId: 'tab-1',
      tabs: [{ id: 'tab-1', source }],
    },
  });
  runtimes.push(runtime);
  withQueryClient(
    <DocumentWorkspace
      assetApi={options.assetApi ?? assetApi({ load: vi.fn(pending()) })}
      docxPreviewApi={docxPreviewApi({ load: vi.fn(pending()) })}
      exportApi={options.exportApi}
      genericPreviewApi={options.genericPreviewApi ?? genericPreviewApi({ load: vi.fn(pending()) })}
      mediaTranscriptApi={options.mediaTranscriptApi}
      pptxPreviewApi={options.pptxPreviewApi ?? pptxPreviewApi({ load: vi.fn(pending()) })}
      tableApi={options.tableApi ?? tableApi()}
      onAskAgent={options.onAskAgent}
      onInputActivity={options.onInputActivity}
      recordUsage={options.recordUsage}
      onNavigate={options.onNavigate}
      onOpenExternal={options.onOpenExternal}
      onOpenPrepared={options.onOpenPrepared}
      onReveal={options.onReveal ?? vi.fn(async () => undefined)}
      renderPreparation={options.renderPreparation}
      revealLabel="Show in file manager"
      runtime={runtime}
      sourceApi={api}
    />,
    queryClient,
  );
  return { queryClient, runtime };
}

/** The CodeMirror view behind the editor labelled `label`. */
export function codeEditor(label: string): EditorView {
  const content = screen.getByLabelText(label);
  const editor = content.closest<HTMLElement>('.cm-editor');
  const view = editor ? EditorView.findFromDOM(editor) : null;
  if (!view) throw new Error(`Could not find CodeMirror editor for ${label}.`);
  return view;
}
