import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { expect, screen, userEvent, waitFor } from 'storybook/test';

import type { ShortcutsPort } from '@/features/agent/application/ports';
import type { Shortcut } from '@/features/agent/domain/prompt-shortcuts';

import { ShortcutButton, ShortcutGrid } from './prompt-shortcuts';

type Collection = 'default' | 'empty' | 'invalid';

function storyPort(collection: Collection): ShortcutsPort {
  let next = 0;
  let shortcuts: Shortcut[] = [];
  function read() {
    return { version: 'story', problem: null, shortcuts };
  }
  function save(
    label: string,
    id = String(++next),
    prompt?: string,
    problem: string | null = null,
  ) {
    const item = { id, label, prompt: prompt ?? label, usesLabel: !prompt, problem };
    shortcuts = shortcuts.some((row) => row.id === id)
      ? shortcuts.map((row) => (row.id === id ? item : row))
      : [...shortcuts, item];
    return read();
  }
  if (collection !== 'empty') {
    save('Set me up');
    save('What should I post?');
    if (collection === 'invalid')
      save('Draft a post', 'bad', undefined, 'Write a text prompt or omit it.');
  }
  return {
    read: async () => read(),
    save: async (_, __, draft) => save(draft.label, draft.id, draft.prompt),
    remove: async (_, __, id) => {
      shortcuts = shortcuts.filter((row) => row.id !== id);
      return read();
    },
    dismissSuggestion: async () => read(),
  };
}

function ShortcutPreview({
  collection = 'default',
  disabled = false,
}: {
  collection?: Collection;
  disabled?: boolean;
}) {
  const [client] = useState(() => new QueryClient());
  const [port] = useState(() => storyPort(collection));
  const [draft, setDraft] = useState('');
  const props = { folder: 'Writing', generation: 1, port, disabled, insert: setDraft };
  return (
    <QueryClientProvider client={client}>
      <div className="flex w-full max-w-md flex-col gap-4 p-4">
        <ShortcutGrid {...props} />
        <div className="flex items-center gap-2">
          <ShortcutButton {...props} />
          <output>{draft}</output>
        </div>
      </div>
    </QueryClientProvider>
  );
}

const meta = {
  title: 'Features/Agent/Prompt shortcuts',
  component: ShortcutPreview,
} satisfies Meta<typeof ShortcutPreview>;
export default meta;
type Story = StoryObj<typeof meta>;

async function click(name: string) {
  await userEvent.click(await screen.findByRole('button', { name }));
}

async function openMenu() {
  await click('Shortcuts');
  await screen.findByRole('button', { name: 'Add shortcut' });
}

async function edit() {
  await openMenu();
  await click('Edit Set me up');
  await screen.findByRole('dialog', { name: 'Edit shortcut' });
}

export const Populated: Story = {
  play: async () => {
    await screen.findByRole('button', { name: 'Set me up' });
  },
};
export const Disabled: Story = {
  args: { disabled: true },
  play: async () => {
    await expect(await screen.findByRole('button', { name: 'Set me up' })).toBeDisabled();
    await expect(screen.getByRole('button', { name: 'Shortcuts' })).toBeDisabled();
  },
};
export const LightningPopover: Story = { play: openMenu };
export const Empty: Story = { args: { collection: 'empty' }, play: openMenu };
export const InvalidEntry: Story = {
  args: { collection: 'invalid' },
  play: async () => {
    await openMenu();
    await screen.findByText('Write a text prompt or omit it.');
  },
};
export const AddShortcut: Story = {
  play: async () => {
    await openMenu();
    await click('Add shortcut');
    await screen.findByRole('dialog', { name: 'Add shortcut' });
  },
};
export const EditShortcut: Story = { play: edit };
export const DeleteConfirmation: Story = {
  play: async () => {
    await edit();
    await click('Delete');
    await screen.findByRole('dialog', { name: 'Delete shortcut?' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
  },
};
