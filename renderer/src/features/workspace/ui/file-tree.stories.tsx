/**
 * The Files tree as the sidebar composes it: rows at their real inset, one
 * folder open, and the row that is taking a new name.
 *
 * The stories render the tree's presentational parts over a listing built
 * from the workspace fixtures, rather than the `FileTree` container, so the
 * composition can be pinned in a state (a rename mid-flight) that the
 * container only reaches through a gesture and a live runtime.
 */
import type { Meta, StoryObj } from '@storybook/react-vite';

import {
  buildTree,
  visibleTree,
  type ExpandedFolders,
  type TreeRow,
  type WorkspaceFile,
  type WorkspaceFolder,
  type WorkspaceListing,
} from '@/features/workspace/domain/tree';
import { EXTREME_CONTENT } from '@/test/fixtures/extreme-content';

import { RenameNameRow } from './file-tree-naming';
import { FileTreeRow, type FileTreeRowMarker } from './file-tree-rows';

const REVEAL_LABEL = 'Show in file manager';
const RESEARCH_FOLDER = { name: 'Research', path: '/Library/Research' };

function storyFile(overrides: Partial<WorkspaceFile> & { path: string }): WorkspaceFile {
  return {
    availability: 'available',
    format: 'md',
    kind: 'regular',
    size: 12,
    ...overrides,
  };
}

function storyFolder(path: string): WorkspaceFolder {
  return { kind: 'normal', path };
}

const RESEARCH_LISTING: WorkspaceListing = {
  files: [
    storyFile({ path: 'MISSION.md' }),
    storyFile({ format: 'json', path: 'index.json' }),
    storyFile({ path: 'lessons/week-1.md' }),
    storyFile({ path: 'lessons/week-2.md' }),
    storyFile({ format: 'pdf', path: 'reference/style-guide.pdf' }),
  ],
  folderName: RESEARCH_FOLDER.name,
  folders: [storyFolder('lessons'), storyFolder('reference')],
  showHiddenFiles: false,
};

const EXPANDED: ExpandedFolders = { lessons: true };

const EXTREME_LISTING: WorkspaceListing = {
  files: [
    storyFile({ format: 'pdf', path: EXTREME_CONTENT.longFilenameV1 }),
    storyFile({ format: 'pdf', path: EXTREME_CONTENT.longFilenameV2 }),
    storyFile({ path: EXTREME_CONTENT.multilingualFilename }),
    storyFile({ format: 'pdf', path: EXTREME_CONTENT.deepNestedFilePath }),
  ],
  folderName: RESEARCH_FOLDER.name,
  folders: EXTREME_CONTENT.deepNestedDir
    .split('/')
    .map((_, index, segments) => storyFolder(segments.slice(0, index + 1).join('/'))),
  showHiddenFiles: false,
};

const EXTREME_EXPANDED: ExpandedFolders = Object.fromEntries(
  EXTREME_CONTENT.deepNestedDir
    .split('/')
    .map((_, index, segments) => [segments.slice(0, index + 1).join('/'), true]),
);

const MARKERS: Readonly<Record<string, FileTreeRowMarker>> = {
  'reference/style-guide.pdf': { kind: 'failed', title: 'Preparation failed' },
};

function rowsOf(listing: WorkspaceListing, expanded: ExpandedFolders): TreeRow[] {
  return visibleTree(buildTree(listing), expanded);
}

interface TreePreviewProps {
  expanded?: ExpandedFolders;
  listing?: WorkspaceListing;
  /** Folder-relative path of the row whose name is being typed, if any. */
  renaming?: string;
  selectedPath?: string;
}

function TreePreview({
  expanded: expandedFolders = EXPANDED,
  listing = RESEARCH_LISTING,
  renaming,
  selectedPath = 'lessons/week-1.md',
}: TreePreviewProps) {
  const rows = rowsOf(listing, expandedFolders);
  return (
    <div className="w-full">
      <section aria-label="Files" className="min-w-0 px-2 py-2">
        <div aria-label="Files" className="relative" role="tree" tabIndex={-1}>
          {rows.map((row, index) => {
            const expanded = row.node.type === 'folder' && expandedFolders[row.node.path] === true;
            if (renaming === row.node.path) {
              return (
                <RenameNameRow
                  caretOffset={undefined}
                  expanded={expanded}
                  key={row.node.path}
                  onCancel={() => undefined}
                  onCommit={() => undefined}
                  problem={null}
                  row={row}
                />
              );
            }
            return (
              <FileTreeRow
                expanded={expanded}
                folderPath={RESEARCH_FOLDER.path}
                index={index}
                key={row.node.path}
                marker={row.node.type === 'file' ? MARKERS[row.node.path] : undefined}
                menuOpen={false}
                onActivate={() => undefined}
                onDragEnd={() => undefined}
                onDragStart={() => undefined}
                onFocus={() => undefined}
                onKeep={() => undefined}
                onKeyDown={() => undefined}
                onOpenMenu={() => undefined}
                onRename={() => undefined}
                registerRow={() => undefined}
                revealLabel={REVEAL_LABEL}
                row={row}
                selected={selectedPath === row.node.path}
                tabStop={rows[0]?.node.path === row.node.path}
              />
            );
          })}
        </div>
      </section>
    </div>
  );
}

const meta = {
  component: TreePreview,
  parameters: {
    controls: { disable: true },
    fluidCanvas: { minHeight: '18rem', width: '22rem' },
  },
  title: 'Compositions/Files tree',
} satisfies Meta<typeof TreePreview>;

export default meta;
type Story = StoryObj<typeof meta>;

/** A folder open over its children, with a prepared-file marker on a sibling
 *  branch and the selected row carrying the tree's tab stop rules. */
export const FolderOpen: Story = {};

/** The same tree with one row handed over to the name field: the row keeps its
 *  inset, so nothing under the pointer moves while a name is typed. */
export const RenameInProgress: Story = {
  args: { renaming: 'lessons/week-1.md', selectedPath: 'lessons/week-1.md' },
};

/** Same-prefix 220-char siblings, multilingual/emoji names, and 10-level paths
 *  at sidebar width: middle truncation keeps `-v1.pdf` / `-v2.pdf` distinct. */
export const ExtremeFilenames: Story = {
  args: {
    expanded: EXTREME_EXPANDED,
    listing: EXTREME_LISTING,
    selectedPath: EXTREME_CONTENT.longFilenameV2,
  },
  parameters: {
    fluidCanvas: { minHeight: '24rem', width: '16rem' },
  },
};
