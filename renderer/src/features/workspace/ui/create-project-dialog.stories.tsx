import type { Meta, StoryObj } from '@storybook/react-vite';

import type { CreateProjectView } from '@/features/workspace/hooks/use-project-entry';

import { CreateProjectDialog } from './create-project-dialog';

const view = (overrides: Partial<CreateProjectView>): CreateProjectView => ({
  canSubmit: true,
  existingPath: null,
  failure: null,
  folderName: 'Client Research',
  inputLocked: false,
  location: '/Users/me/Documents/StashBase',
  nameIssue: null,
  pending: false,
  retainedPath: null,
  cancel: () => undefined,
  chooseLocation: () => undefined,
  openExisting: () => undefined,
  setFolderName: () => undefined,
  startAnotherCopy: () => undefined,
  submit: () => undefined,
  ...overrides,
});

const meta = {
  title: 'Workspace/Create project dialog',
  component: CreateProjectDialog,
  parameters: { controls: { disable: true }, fluidCanvas: { width: '34rem', minHeight: '22rem' } },
} satisfies Meta<typeof CreateProjectDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Creating a brand-new local starter project. */
export const CreateProject: Story = {
  args: {
    request: view({
      folderName: 'Client Research',
    }),
    onClose: () => undefined,
    open: true,
  },
};

/** Initial state before a project name is entered. */
export const CreateProjectEmpty: Story = {
  args: {
    request: view({
      canSubmit: false,
      folderName: '',
      location: '/Users/bingwu/Downloads',
    }),
    onClose: () => undefined,
    open: true,
  },
};
