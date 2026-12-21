import { focusManager } from '@tanstack/react-query';
import { act, render, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, it, expect, vi } from 'vite-plus/test';

import { ShortcutsError } from '@/features/agent/application/ports';
import type { ProjectShortcuts } from '@/features/agent/domain/prompt-shortcuts';
import { withQueryClient, queryWrapper, createTestQueryClient } from '@/test/query';

import { ShortcutButton, ShortcutGrid } from './prompt-shortcuts';

afterEach(() => {
  cleanup();
  focusManager.setFocused(undefined);
  vi.useRealTimers();
});
async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setup() {
  const port = {
    read: vi.fn(
      async (folder: string): Promise<ProjectShortcuts> => ({
        version: 'initial',
        problem: null,
        shortcuts: [{ id: 'one', label: folder, prompt: 'Write', usesLabel: false, problem: null }],
      }),
    ),
    save: vi.fn(),
    remove: vi.fn(),
    dismissSuggestion: vi.fn(async () => ({
      version: null,
      problem: null,
      shortcuts: [],
      suggestions: [],
    })),
  };
  return { port, generation: 1, folder: 'First', disabled: false, insert: vi.fn() };
}

it('isolates the grid by project and inserts only on click', async () => {
  const props = setup();
  const { rerender } = render(<ShortcutGrid {...props} />, {
    wrapper: queryWrapper(createTestQueryClient()),
  });
  fireEvent.click(await screen.findByRole('button', { name: 'First' }));
  expect(props.insert).toHaveBeenCalledWith('Write');
  expect(screen.queryByRole('button', { name: 'Dismiss First' })).toBeNull();
  rerender(<ShortcutGrid {...props} folder="Second" />);
  expect(screen.queryByText('First')).toBeNull();
  await screen.findByText('Second');
  // Reopening the same path may now name a newly created project.
  props.port.read.mockResolvedValueOnce({ version: 'new', problem: null, shortcuts: [] });
  rerender(<ShortcutGrid {...props} generation={3} />);
  expect(screen.queryByText('First')).toBeNull();
});

it('loads on open, navigates with arrows and retains edits after conflict', async () => {
  const props = setup();
  const user = userEvent.setup();
  props.port.save.mockRejectedValue(new ShortcutsError('conflict', 'Changed'));
  withQueryClient(<ShortcutButton {...props} />);
  expect(props.port.read).not.toHaveBeenCalled();
  const trigger = screen.getByRole('button', { name: 'Shortcuts' });
  await user.click(trigger);
  const first = await screen.findByRole('button', { name: 'First' });
  first.focus();
  await user.keyboard('{ArrowDown}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add shortcut' }));
  await user.keyboard('{ArrowUp}');
  expect(document.activeElement).toBe(first);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByText('First')).toBeNull());
  await user.click(trigger);
  await user.click(await screen.findByRole('button', { name: 'Edit First' }));
  const label = await screen.findByRole('textbox', { name: 'Label' });
  fireEvent.change(label, { target: { value: 'Edited' } });
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText(/file changed/);
  expect(screen.getByDisplayValue('Edited')).toBe(label);
  expect(props.port.save).toHaveBeenCalledWith(
    'First',
    'initial',
    { id: 'one', label: 'Edited', prompt: 'Write' },
    expect.any(AbortSignal),
  );
});

it('polls even an empty file and stops after leaving empty chat', async () => {
  vi.useFakeTimers();
  const props = setup();
  props.port.read.mockResolvedValueOnce({ version: 'empty', problem: null, shortcuts: [] });
  const { rerender } = render(<ShortcutGrid {...props} />, {
    wrapper: queryWrapper(createTestQueryClient()),
  });
  await tick(3100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
  expect(screen.getByText('First')).toBeTruthy();
  focusManager.setFocused(false);
  await tick(6100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
  rerender(<ShortcutButton {...props} />);
  focusManager.setFocused(true);
  await tick(6100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
});

it('refreshes an active chat immediately on open and only polls while the popup is visible', async () => {
  vi.useFakeTimers();
  const props = setup();
  withQueryClient(<ShortcutButton {...props} />);
  const trigger = screen.getByRole('button', { name: 'Shortcuts' });
  fireEvent.click(trigger);
  await tick(10);
  expect(props.port.read).toHaveBeenCalledTimes(1);
  await tick(3100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
  focusManager.setFocused(false);
  await tick(6100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
  focusManager.setFocused(true);
  fireEvent.keyDown(screen.getByText('First'), { key: 'Escape' });
  await tick(6100);
  expect(props.port.read).toHaveBeenCalledTimes(2);
  fireEvent.click(trigger);
  await tick(10);
  expect(props.port.read).toHaveBeenCalledTimes(3);
});

it('stops polling a lost scope and removes its suggestions', async () => {
  vi.useFakeTimers();
  const props = setup();
  props.port.read.mockRejectedValueOnce(new ShortcutsError('scope-lost', 'Removed'));
  withQueryClient(<ShortcutGrid {...props} />);
  await tick(9100);
  expect(props.port.read).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('First')).toBeNull();
  focusManager.setFocused(false);
  focusManager.setFocused(true);
  await tick(6200);
  expect(props.port.read).toHaveBeenCalledTimes(1);
});

it('updates the grid immediately after adding and deleting', async () => {
  const props = setup();
  const user = userEvent.setup();
  props.port.read.mockResolvedValue({ version: 'empty', problem: null, shortcuts: [] });
  const saved = {
    version: 'saved',
    problem: null,
    shortcuts: [{ id: 'idea', label: 'Idea', prompt: 'Idea', usesLabel: true, problem: null }],
  };
  props.port.save.mockResolvedValue(saved);
  props.port.remove.mockResolvedValue({ version: 'deleted', problem: null, shortcuts: [] });
  withQueryClient(
    <>
      <ShortcutGrid {...props} />
      <ShortcutButton {...props} />
    </>,
  );
  const trigger = screen.getByRole('button', { name: 'Shortcuts' });
  await user.click(trigger);
  await user.click(await screen.findByRole('button', { name: 'Add shortcut' }));
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(screen.getByText(/Enter a label of 1 to 80 characters/u)).toBeTruthy();
  const labelField = screen.getByRole('textbox', { name: 'Label' });
  expect(labelField.getAttribute('aria-invalid')).toBe('true');
  expect(document.activeElement).toBe(labelField);
  fireEvent.change(labelField, { target: { value: 'Idea' } });
  expect(labelField.getAttribute('aria-invalid')).not.toBe('true');
  await user.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByRole('button', { name: 'Idea' });
  props.port.read.mockResolvedValue(saved);
  await user.click(trigger);
  await user.click(await screen.findByRole('button', { name: 'Edit Idea' }));
  expect((screen.getByLabelText('Prompt (optional)') as HTMLTextAreaElement).value).toBe('');
  fireEvent.change(screen.getByRole('textbox', { name: 'Label' }), {
    target: { value: 'New idea' },
  });
  const renamed = {
    ...saved,
    version: 'renamed',
    shortcuts: [
      { id: 'idea', label: 'New idea', prompt: 'New idea', usesLabel: true, problem: null },
    ],
  };
  props.port.save.mockResolvedValue(renamed);
  await user.click(screen.getByRole('button', { name: 'Save' }));
  expect(props.port.save).toHaveBeenLastCalledWith(
    'First',
    'saved',
    { id: 'idea', label: 'New idea', prompt: undefined },
    expect.any(AbortSignal),
  );
  await user.click(await screen.findByRole('button', { name: 'New idea' }));
  expect(props.insert).toHaveBeenCalledWith('New idea');
  props.port.read.mockResolvedValue(renamed);
  await user.click(trigger);
  await user.click(await screen.findByRole('button', { name: 'Edit New idea' }));
  const draft = screen.getByRole('textbox', { name: 'Label' });
  await user.type(draft, ' draft');
  const openDelete = async () => {
    await user.click(
      within(screen.getByRole('dialog', { name: 'Edit shortcut' })).getByRole('button', {
        name: 'Delete',
      }),
    );
    return within(await screen.findByRole('dialog', { name: 'Delete shortcut?' }));
  };
  const confirm = await openDelete();
  expect(confirm.getByText('New idea')).toBeTruthy();
  await waitFor(() =>
    expect(document.activeElement).toBe(confirm.getByRole('button', { name: 'Cancel' })),
  );
  await user.click(confirm.getByRole('button', { name: 'Cancel' }));
  expect(await screen.findByDisplayValue('New idea draft')).toBe(draft);
  expect(props.port.remove).not.toHaveBeenCalled();
  props.port.remove.mockRejectedValueOnce(new ShortcutsError('conflict', 'Changed'));
  const retry = await openDelete();
  await user.click(retry.getByRole('button', { name: 'Delete' }));
  expect((await retry.findByRole('alert')).textContent).toContain('deleted');
  await user.keyboard('{Escape}');
  const editDialog = await screen.findByRole('dialog', { name: 'Edit shortcut' });
  expect(within(editDialog).queryByRole('alert')).toBeNull();
  expect(screen.getByDisplayValue('New idea draft')).toBe(draft);
  const final = await openDelete();
  await user.click(final.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(screen.queryByText('New idea')).toBeNull());
  expect(props.port.remove).toHaveBeenCalledWith(
    'First',
    'renamed',
    'idea',
    expect.any(AbortSignal),
  );
});

it('closes the menu when locked and waits for an explicit reopen', async () => {
  const props = setup();
  const { rerender } = render(<ShortcutButton {...props} />, {
    wrapper: queryWrapper(createTestQueryClient()),
  });
  const user = userEvent.setup();
  const trigger = screen.getByRole('button', { name: 'Shortcuts' });
  await user.click(trigger);
  await screen.findByText('First');
  rerender(<ShortcutButton {...props} disabled />);
  await waitFor(() => expect(screen.queryByText('First')).toBeNull());
  rerender(<ShortcutButton {...props} />);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  await user.click(trigger);
  await screen.findByText('First');
  expect(props.port.read).toHaveBeenCalledTimes(2);
});

it('explains empty and full collections and advances arrow navigation from edit controls', async () => {
  const props = setup();
  const user = userEvent.setup();
  props.port.read.mockResolvedValueOnce({ version: 'empty', problem: null, shortcuts: [] });
  const { rerender } = render(<ShortcutButton {...props} />, {
    wrapper: queryWrapper(createTestQueryClient()),
  });
  const trigger = screen.getByRole('button', { name: 'Shortcuts' });
  await user.click(trigger);
  expect(await screen.findByText('No shortcuts in this project yet.')).toBeTruthy();
  await user.keyboard('{Escape}');

  const full = Array.from({ length: 30 }, (_, index) => ({
    id: `s-${index + 1}`,
    label: `Prompt ${index + 1}`,
    prompt: `Prompt ${index + 1}`,
    usesLabel: true,
    problem: null,
  }));
  props.port.read.mockResolvedValue({ version: 'full', problem: null, shortcuts: full });
  rerender(<ShortcutButton {...props} generation={2} />);
  await user.click(trigger);
  expect(await screen.findByText(/Maximum of 30 shortcuts reached/u)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Add shortcut' }).disabled).toBe(
    true,
  );
  const editFirst = screen.getByRole('button', { name: 'Edit Prompt 1' });
  editFirst.focus();
  await user.keyboard('{ArrowDown}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Prompt 2' }));
  await user.keyboard('{End}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Prompt 30' }));
  await user.keyboard('{Home}');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Prompt 1' }));
});

it('renders built-in suggestions in the empty-chat grid without mixing them into the shortcuts popover', async () => {
  const props = setup();
  const user = userEvent.setup();
  props.port.read.mockResolvedValue({
    version: null,
    problem: null,
    shortcuts: [],
    suggestions: [
      {
        id: 'set-up-project-memory',
        label: 'Set up project memory',
        prompt: 'Draft AGENTS.md for this folder.',
      },
    ],
  });
  withQueryClient(
    <>
      <ShortcutGrid {...props} />
      <ShortcutButton {...props} />
    </>,
  );

  const pill = await screen.findByRole('button', { name: 'Set up project memory' });
  await user.click(pill);
  expect(props.insert).toHaveBeenCalledWith('Draft AGENTS.md for this folder.');

  await user.click(screen.getByRole('button', { name: 'Shortcuts' }));
  expect(await screen.findByText('No shortcuts in this project yet.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit Set up project memory' })).toBeNull();

  await user.keyboard('{Escape}');
  props.insert.mockClear();
  await user.click(screen.getByRole('button', { name: 'Dismiss Set up project memory' }));
  expect(props.insert).not.toHaveBeenCalled();
  expect(props.port.dismissSuggestion).toHaveBeenCalledWith(
    'First',
    'set-up-project-memory',
    expect.any(AbortSignal),
  );
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Set up project memory' })).toBeNull(),
  );
});

it('collapses large shortcut grids behind an inline toggle and resets when the project changes', async () => {
  const props = setup();
  const user = userEvent.setup();
  const nine = Array.from({ length: 9 }, (_, index) => ({
    id: `s-${index + 1}`,
    label: `Shortcut ${index + 1}`,
    prompt: `Prompt ${index + 1}`,
    usesLabel: false,
    problem: null,
  }));
  props.port.read.mockResolvedValue({ version: 'many', problem: null, shortcuts: nine });
  const { rerender } = render(<ShortcutGrid {...props} />, {
    wrapper: queryWrapper(createTestQueryClient()),
  });

  await screen.findByRole('button', { name: 'Shortcut 1' });
  expect(screen.getByRole('button', { name: 'Shortcut 6' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Shortcut 7' })).toBeNull();

  const expand = screen.getByRole('button', { name: '+3 more' });
  expect(expand.getAttribute('aria-expanded')).toBe('false');
  await user.click(expand);

  expect(screen.getByRole('button', { name: 'Shortcut 9' })).toBeTruthy();
  const collapse = screen.getByRole('button', { name: 'Show less' });
  expect(collapse.getAttribute('aria-expanded')).toBe('true');

  rerender(<ShortcutGrid {...props} folder="Second" />);
  await screen.findByRole('button', { name: '+3 more' });
  expect(screen.queryByRole('button', { name: 'Shortcut 7' })).toBeNull();
});
