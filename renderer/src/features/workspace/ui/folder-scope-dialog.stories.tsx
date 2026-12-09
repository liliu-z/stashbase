import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';

import type { FolderWarningDialogView } from '@/features/workspace/hooks/use-project-entry';

import { FolderScopeDialog } from './folder-scope-dialog';

const view = (overrides: Partial<FolderWarningDialogView> = {}): FolderWarningDialogView => ({
  cancel: fn(),
  chooseAnother: fn(),
  failure: null,
  folderPath: '/Users/person/Documents',
  open: true,
  openAnyway: fn(),
  pending: false,
  warning: { kind: 'broad-root' },
  ...overrides,
});

const meta = {
  args: {
    dialog: view(),
    homeDirectory: '/Users/person',
  },
  component: FolderScopeDialog,
  parameters: {
    layout: 'centered',
  },
  title: 'Workspace/FolderScopeDialog',
} satisfies Meta<typeof FolderScopeDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

export const BroadRoot: Story = {};

export const LargeFolder: Story = {
  args: {
    dialog: view({
      folderPath: '/Users/person/Projects/Archive',
      warning: { entryThreshold: 3000, kind: 'large-folder' },
    }),
  },
};

export const SlowFolder: Story = {
  args: {
    dialog: view({
      folderPath: '/Users/person/OneDrive - Acme',
      warning: { kind: 'slow-folder' },
    }),
  },
};
