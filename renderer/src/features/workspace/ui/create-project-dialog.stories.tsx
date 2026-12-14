import type { Meta, StoryObj } from '@storybook/react-vite';

import type { ProjectModuleOption } from '@/features/workspace/hooks/project-entry-types';
import type { CreateProjectView } from '@/features/workspace/hooks/use-project-entry';

import { CreateProjectDialog } from './create-project-dialog';

const SAMPLE_MODULES: readonly ProjectModuleOption[] = [
  {
    category: 'writing',
    description: 'Turn work notes and ideas into LinkedIn posts that sound like you.',
    dir: 'linkedin-posts',
    id: 'linkedin-posts',
    name: 'LinkedIn Posts',
  },
  {
    category: 'research',
    description: 'Collect papers, synthesize notes, and compare findings across sources.',
    dir: 'paper-wiki',
    id: 'paper-wiki',
    name: 'Paper Wiki',
  },
];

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
  selectedModules: [],
  cancel: () => undefined,
  chooseLocation: () => undefined,
  openExisting: () => undefined,
  setFolderName: () => undefined,
  startAnotherCopy: () => undefined,
  submit: () => undefined,
  toggleModule: () => undefined,
  ...overrides,
});

const meta = {
  title: 'Workspace/Create project dialog',
  component: CreateProjectDialog,
  parameters: { controls: { disable: true }, fluidCanvas: { width: '34rem', minHeight: '28rem' } },
} satisfies Meta<typeof CreateProjectDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Creating a brand-new local starter project with optional pluggable modules. */
export const CreateProject: Story = {
  args: {
    request: view({
      folderName: 'Client Research',
      selectedModules: ['linkedin-posts'],
    }),
    modules: SAMPLE_MODULES,
    onClose: () => undefined,
    open: true,
  },
};

/** Initial state before a project name is entered or any template is selected. */
export const CreateProjectEmpty: Story = {
  args: {
    request: view({
      canSubmit: false,
      folderName: '',
      location: '/Users/bingwu/Downloads',
      selectedModules: [],
    }),
    modules: SAMPLE_MODULES.slice(0, 1),
    onClose: () => undefined,
    open: true,
  },
};
