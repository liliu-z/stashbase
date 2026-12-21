import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';

import type { TemplateEntry } from '@/features/templates/domain/entry';

import { TemplatesOverlay } from './overlay';

const ENTRIES: TemplateEntry[] = [
  {
    about:
      'Post on LinkedIn consistently with a ghostwriter that draws on your shared project context and learns how you write on LinkedIn.\n\n1. Set up: say "Set me up." to share your background once, then answer two quick questions about your LinkedIn audience and topics.\n\n2. Capture ideas: say "I have an idea: …" to save a thought right away, or ask "What should I post?".\n\n3. Draft: say "Write a LinkedIn post about …" and it drafts in your voice with concrete details from your work.',
    author: null,
    authorUrl: null,
    category: 'writing',
    description: 'Turn work notes and ideas into LinkedIn posts that sound like you.',
    dir: 'linkedin-posts',
    id: 'linkedin-posts',
    name: 'LinkedIn Posts',
    screenshot:
      'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="%236B97FF"/></svg>',
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
  },
  {
    about: null,
    author: 'Alex Chen',
    authorUrl: 'https://github.com/alexchen',
    category: 'research',
    description: 'A working reference for typographic detail.',
    dir: 'type-reference',
    id: 'type-reference',
    name: 'Type Reference',
    screenshot: null,
    sourceUrl: null,
  },
];

function ShopPreview({
  addedDirs,
  mode = 'create-project',
  opened = false,
  unpublished = false,
}: {
  addedDirs?: ReadonlySet<string>;
  mode?: 'create-project' | 'add-to-project';
  opened?: boolean;
  unpublished?: boolean;
}) {
  const first = unpublished ? (ENTRIES[1] ?? null) : (ENTRIES[0] ?? null);
  const [entry, setEntry] = useState<TemplateEntry | null>(opened ? first : null);
  return (
    <TemplatesOverlay
      addedDirs={addedDirs}
      copying={false}
      entries={ENTRIES}
      entry={entry}
      mode={mode}
      onBack={() => {
        setEntry(null);
      }}
      onClose={() => undefined}
      onCopy={() => undefined}
      onOpen={setEntry}
      open
    />
  );
}

const meta = {
  component: ShopPreview,
  parameters: { controls: { disable: true }, fluidCanvas: { minHeight: '52rem', width: '84rem' } },
  title: 'Templates/Shop',
} satisfies Meta<typeof ShopPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The shelf: every card one target, opening one module. */
export const Shelf: Story = {};

/** One module's page: cover, description, introduction, and Use in new project. */
export const EntryPage: Story = { args: { opened: true } };

/** Inside an open project: adding a template into the current folder. */
export const AddToProject: Story = {
  args: {
    addedDirs: new Set(['type-reference']),
    mode: 'add-to-project',
    opened: true,
  },
};

/** The same page for a module with no published introduction or cover. */
export const UnpublishedEntry: Story = { args: { opened: true, unpublished: true } };
