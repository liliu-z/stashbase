import type { Meta, StoryObj } from '@storybook/react-vite';

import type { AgentTranscriptBlock } from '@/features/agent/domain/session';
import { EXTREME_CONTENT } from '@/test/fixtures/extreme-content';

import { AgentTranscript } from './transcript';

const blocks: AgentTranscriptBlock[] = [
  { id: 'prompt', kind: 'user', text: 'Compare the sources and revise the introduction.' },
  ...Array.from({ length: 9 }, (_, index): AgentTranscriptBlock => ({
    id: `progress-${index}`,
    kind: 'assistant',
    text: `Source ${index + 1} is checked. I am comparing its evidence with the draft.`,
  })),
  {
    id: 'read',
    kind: 'tool',
    name: 'Read',
    input: { file_path: '/project/introduction.md' },
    status: 'done',
  },
  {
    id: 'search',
    kind: 'tool',
    name: 'Search',
    input: { pattern: 'opening', path: '/project' },
    status: 'done',
  },
  {
    id: 'answer',
    kind: 'assistant',
    turnOutcome: 'completed',
    text: 'The introduction now opens with the main claim and cites the two strongest sources.\n\nThe draft is ready for your review.',
  },
  {
    id: 'files',
    kind: 'turn-changes',
    turnId: 'turn',
    files: [{ path: '/project/introduction.md', change: 'edited', additions: 8, deletions: 3 }],
  },
];

const meta = {
  component: AgentTranscript,
  args: {
    activeTurn: false,
    blocks,
    onOpenExternal: () => {},
    onPermission: () => false,
    onRetry: () => false,
  },
  decorators: [
    (Story) => (
      <div className="flex w-full flex-col gap-3">
        <Story />
      </div>
    ),
  ],
  parameters: { controls: { disable: true }, fluidCanvas: { width: '48rem', minHeight: '25rem' } },
  title: 'Agent/Turn process',
} satisfies Meta<typeof AgentTranscript>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Completed: Story = {};
export const Running: Story = { args: { activeTurn: true } };
export const Compact: Story = {
  parameters: { fluidCanvas: { width: '22rem', minHeight: '25rem' } },
};

export const AntigravityCitations: Story = {
  args: {
    blocks: [
      { id: 'prompt', kind: 'user', text: 'Where are the slides and the source notes?' },
      {
        id: 'answer',
        kind: 'assistant',
        turnOutcome: 'completed',
        text: [
          'The slides and source notes are ready:',
          '[::cite_file{path="/project/output/student-webinar-slides/index.html" lines="1-25"}::]',
          '[::cite_file{path="/project/projects/student-webinar.md" lines="1-106"}::]',
        ].join('\n\n'),
      },
    ],
    sourceFor: (path) =>
      path.startsWith('/project/')
        ? { folderPath: '/project', path: path.slice('/project/'.length) }
        : null,
    onOpenSource: () => {},
  },
};

/** 320px narrow transcript with unspaced URLs, long error paths, and extreme
 *  filenames: error text wraps and file-change actions stay reachable. */
export const ExtremeContentNarrow: Story = {
  args: {
    blocks: [
      { id: 'extreme-prompt', kind: 'user', text: EXTREME_CONTENT.overlongSummary },
      {
        id: 'extreme-error',
        kind: 'error',
        retryablePrompt: 'Retry',
        text: EXTREME_CONTENT.overlongError,
      },
      {
        id: 'extreme-files',
        kind: 'turn-changes',
        turnId: 'extreme-turn',
        files: [
          {
            path: `/project/${EXTREME_CONTENT.deepNestedFilePath}`,
            change: 'edited',
            additions: 14,
            deletions: 2,
          },
        ],
      },
    ],
  },
  parameters: { fluidCanvas: { width: '20rem', minHeight: '25rem' } },
};
