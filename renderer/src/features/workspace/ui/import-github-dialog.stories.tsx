import type { Meta, StoryObj } from '@storybook/react-vite';

import type { ProjectModuleOption } from '@/features/workspace/hooks/project-entry-types';
import type { GitHubImportView } from '@/features/workspace/hooks/use-project-entry';

import { ImportGitHubDialog } from './import-github-dialog';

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

const view = (overrides: Partial<GitHubImportView>): GitHubImportView => ({
  canSubmit: true,
  checkingOutcome: false,
  existingPath: null,
  failure: null,
  folderName: 'LinkedIn Posts',
  inputLocked: false,
  location: '/Users/me/Documents/StashBase',
  mode: 'gallery',
  nameIssue: null,
  pending: false,
  retainedPath: null,
  selectedModules: [],
  source: null,
  url: '',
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
  title: 'Workspace/Copy dialog',
  component: ImportGitHubDialog,
  parameters: { controls: { disable: true }, fluidCanvas: { width: '34rem', minHeight: '28rem' } },
} satisfies Meta<typeof ImportGitHubDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Creating a brand-new local starter project with optional pluggable modules. */
export const CreateProject: Story = {
  args: {
    import: view({
      folderName: 'Client Research',
      mode: 'create',
      selectedModules: ['linkedin-posts'],
      source: null,
      url: '',
    }),
    modules: SAMPLE_MODULES,
    onClose: () => undefined,
    open: true,
  },
};

/** Initial state before a project name is entered or any template is selected. */
export const CreateProjectEmpty: Story = {
  args: {
    import: view({
      canSubmit: false,
      folderName: '',
      location: '/Users/bingwu/Downloads',
      mode: 'create',
      selectedModules: [],
      source: null,
      url: '',
    }),
    modules: SAMPLE_MODULES.slice(0, 1),
    onClose: () => undefined,
    open: true,
  },
};

/** Legacy repository copy dialog. */
export const GalleryCopy: Story = {
  args: {
    import: view({
      mode: 'gallery',
      source: 'LinkedIn Ghostwriter',
      url: 'https://github.com/owner/repo',
    }),
    onClose: () => undefined,
    open: true,
  },
};
