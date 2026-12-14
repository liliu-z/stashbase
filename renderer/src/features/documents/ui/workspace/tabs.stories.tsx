/**
 * The open-document tab strip.
 *
 * The runtime is the real one built over the document fixtures, so a tab's
 * name, its format icon and its unsaved marker all come from the document
 * behind it rather than from props invented for the picture.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useMemo } from 'react';

import type {
  DocumentQueryScope,
  DocumentSourcePort,
} from '@/features/documents/application/ports';
import { createDocumentTabsRuntime } from '@/features/documents/application/tabs-runtime';
import type { DocumentTextSource } from '@/features/documents/domain/document';
import { EXTREME_CONTENT } from '@/test/fixtures/extreme-content';

import { DocumentTabs } from './tabs';

const FOLDER_PATH = '/project/notes';

function textSource(overrides: Partial<DocumentTextSource> = {}): DocumentTextSource {
  return { content: '# Plan', format: 'md', version: 'v1', ...overrides };
}

const storySourceApi: DocumentSourcePort = {
  load: async () => textSource(),
  overwrite: async () => textSource({ version: 'v2' }),
  save: async () => textSource({ version: 'v2' }),
};

const storyQueryScope: DocumentQueryScope = {
  cancel: async () => undefined,
  remove: () => undefined,
  replaceSource: () => undefined,
};

const RESTORED = {
  activeTabId: 'tab-1',
  tabs: [
    { id: 'tab-1', source: { folderPath: FOLDER_PATH, path: 'plan.md' } },
    { id: 'tab-2', source: { folderPath: FOLDER_PATH, path: 'drafts/outline.md' } },
    { id: 'tab-3', source: { folderPath: FOLDER_PATH, path: 'data/index.json' } },
  ],
};

const EXTREME_RESTORED = {
  activeTabId: 'tab-2',
  tabs: [
    { id: 'tab-1', source: { folderPath: FOLDER_PATH, path: EXTREME_CONTENT.longFilenameV1 } },
    { id: 'tab-2', source: { folderPath: FOLDER_PATH, path: EXTREME_CONTENT.longFilenameV2 } },
    {
      id: 'tab-3',
      source: { folderPath: FOLDER_PATH, path: EXTREME_CONTENT.multilingualFilename },
    },
    { id: 'tab-4', source: { folderPath: FOLDER_PATH, path: EXTREME_CONTENT.deepNestedFilePath } },
  ],
};

function TabsPreview({
  restored = RESTORED,
  unsaved = false,
}: {
  restored?: typeof RESTORED;
  unsaved?: boolean;
}) {
  const runtime = useMemo(() => {
    const next = createDocumentTabsRuntime({
      api: storySourceApi,
      createId: () => 'tab-new',
      createQueries: () => storyQueryScope,
      folderPath: FOLDER_PATH,
      generation: 1,
      restored,
    });
    // The editor arrives from a settled load in the product; here it is
    // reconciled directly so the strip can be pinned mid-edit.
    for (const tab of restored.tabs) {
      next.getDocument(tab.id)?.reconcile(textSource({ content: '# Plan' }));
    }
    if (unsaved) next.getDocument('tab-1')?.change('# Plan\n\nA line nobody has saved yet.');
    return next;
  }, [restored, unsaved]);

  useEffect(() => () => runtime.dispose(), [runtime]);

  return (
    <div className="w-full border-b border-border">
      <DocumentTabs runtime={runtime} />
    </div>
  );
}

const meta = {
  component: TabsPreview,
  parameters: {
    controls: { disable: true },
    fluidCanvas: { minHeight: '6rem', width: '34rem' },
  },
  title: 'Compositions/Document tabs',
} satisfies Meta<typeof TabsPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Three saved documents, the active one selected, each closable. */
export const OpenDocuments: Story = {};

/** The active document has unsaved text: its close affordance becomes the
 *  unsaved dot, and its accessible name says so. */
export const UnsavedDocument: Story = {
  args: { unsaved: true },
};

/** 220-character same-prefix filenames and multilingual names stay capped in
 *  width and preserve their trailing version/extension in tabs and menu. */
export const ExtremeFilenames: Story = {
  args: { restored: EXTREME_RESTORED },
  parameters: {
    fluidCanvas: { minHeight: '6rem', width: '34rem' },
  },
};
