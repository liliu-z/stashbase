import { CrepeBuilder } from '@milkdown/crepe/builder';
import { codeMirror } from '@milkdown/crepe/feature/code-mirror';
import { editorViewCtx } from '@milkdown/kit/core';
import { TextSelection } from '@milkdown/kit/prose/state';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { math } from './math';
import { createMermaidPortalRegistry, MermaidBlockPortals, mermaidBlocks } from './mermaid-blocks';

const mermaidInitialize = vi.fn();
const mermaidRender = vi.fn();

vi.mock('mermaid', () => ({
  default: {
    initialize: mermaidInitialize,
    render: mermaidRender,
  },
}));

const live: CrepeBuilder[] = [];

beforeEach(() => {
  mermaidInitialize.mockReset();
  mermaidRender.mockReset();
});

afterEach(async () => {
  cleanup();
  for (const editor of live.splice(0)) await editor.destroy();
  document.body.replaceChildren();
});

async function openMarkdown(source: string, readonly = false) {
  const host = document.createElement('div');
  document.body.append(host);
  const registry = createMermaidPortalRegistry();
  const editor = new CrepeBuilder({ root: host, defaultValue: source })
    .addFeature(codeMirror)
    .addFeature(math)
    .addFeature(mermaidBlocks(registry));
  live.push(editor);
  editor.setReadonly(readonly);
  await editor.create();
  render(<MermaidBlockPortals registry={registry} />);
  const view = editor.editor.action((context) => context.get(editorViewCtx));
  return { editor, host, registry, view, markdown: () => editor.getMarkdown() };
}

describe('Documents Mermaid blocks', () => {
  it('renders Mermaid fences visually in Writer and Reading modes while preserving Markdown and sibling blocks', async () => {
    const user = userEvent.setup();
    mermaidRender.mockResolvedValue({
      svg: '<svg viewBox="0 0 600 400" data-testid="doc-mermaid-svg" />',
    });
    const source = [
      'Intro paragraph.',
      '',
      '```mermaid',
      'flowchart TD',
      '  A --> B',
      '```',
      '',
      '```ts',
      'const value = 42;',
      '```',
      '',
      '$$',
      'x^2 + 1',
      '$$',
      '',
    ].join('\n');

    const { editor, host, markdown } = await openMarkdown(source, false);

    await waitFor(() => expect(screen.getByTestId('doc-mermaid-svg')).toBeTruthy());
    expect(mermaidRender).toHaveBeenCalledWith(expect.any(String), 'flowchart TD\n  A --> B');
    expect(host.querySelector('.stashbase-math-block')).not.toBeNull(); // dom-contract: math block stays managed by mathBlocks
    expect(markdown()).toContain('```mermaid\nflowchart TD\n  A --> B\n```');
    expect(markdown()).toContain('const value = 42;');

    // Writer mode exposes Edit diagram (not View source) and expands CodeMirror on click.
    expect(screen.queryByRole('button', { name: 'View source' })).toBeNull();
    const preview = host.querySelector<HTMLElement>('.stashbase-mermaid-block-preview'); // dom-contract: preview container hidden while editing
    const codeHost = host.querySelector<HTMLElement>('.stashbase-mermaid-block-source'); // dom-contract: CodeMirror source wrapper shown while editing
    if (!preview || !codeHost) throw new Error('Expected Mermaid block containers.');
    expect(preview.hidden).toBe(false);
    expect(codeHost.hidden).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Edit diagram' }));
    expect(preview.hidden).toBe(true);
    expect(codeHost.hidden).toBe(false);

    // Pressing Escape inside source collapses back to the rendered diagram.
    fireEvent.keyDown(codeHost, { key: 'Escape' });
    expect(preview.hidden).toBe(false);
    expect(codeHost.hidden).toBe(true);

    // Fullscreen dialog and zoom controls work identically to Chat without resetting inline zoom.
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    const scaled = host.querySelector('[data-mermaid-scale]'); // dom-contract: scale attribute on MermaidDiagram root
    expect(scaled?.getAttribute('data-mermaid-scale')).toBe('1.25');
    await user.click(screen.getByRole('button', { name: 'Expand diagram' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('doc-mermaid-svg')).toBeTruthy();
    expect(screen.getAllByTestId('doc-mermaid-svg')).toHaveLength(1);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(screen.getAllByTestId('doc-mermaid-svg')).toHaveLength(1));

    // Switching to Reading mode hides Edit diagram and exposes View source toggle.
    act(() => {
      editor.setReadonly(true);
      editor.editor.action((context) => {
        const view = context.get(editorViewCtx);
        view.dispatch(view.state.tr);
      });
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'View source' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Edit diagram' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'View source' }));
    expect(screen.queryByTestId('doc-mermaid-svg')).toBeNull();
    const readPreview = host.querySelector<HTMLElement>('.stashbase-mermaid-block-preview'); // dom-contract: View source renders inside preview container
    if (!readPreview) throw new Error('Expected Mermaid preview container.');
    expect(within(readPreview).getByText(/flowchart TD/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'View diagram' }));
    expect(screen.getByTestId('doc-mermaid-svg')).toBeTruthy();
  });

  it('re-renders on source edits, falls back cleanly on invalid or empty syntax, and enters on ArrowDown', async () => {
    mermaidRender
      .mockRejectedValueOnce(new Error('Syntax error'))
      .mockResolvedValueOnce({ svg: '<svg data-testid="fixed-doc-svg" />' });

    const { host, view } = await openMarkdown(
      ['Above', '', '```mermaid', 'flowchart TD', '  A -->', '```', ''].join('\n'),
      false,
    );

    await waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));
    const preview = host.querySelector<HTMLElement>('.stashbase-mermaid-block-preview'); // dom-contract: fallback renders inside preview container
    if (!preview) throw new Error('Expected Mermaid preview container.');
    expect(within(preview).getByText(/flowchart TD/)).toBeTruthy();
    expect(within(preview).getByRole('button', { name: 'Edit diagram' })).toBeTruthy();

    // Pressing ArrowDown from the end of the preceding paragraph enters the diagram source.
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 6)));
    const handled = view.someProp('handleKeyDown', (fn) =>
      fn(view, new KeyboardEvent('keydown', { key: 'ArrowDown' })),
    );
    expect(handled).toBe(true);
    const codeHost = host.querySelector<HTMLElement>('.stashbase-mermaid-block-source'); // dom-contract: CodeMirror source wrapper shown while editing
    expect(codeHost?.hidden).toBe(false);

    // Updating the code block content re-renders the diagram once selection leaves.
    let blockStart = -1;
    let blockEnd = -1;
    view.state.doc.descendants((node, pos) => {
      if (node.type.name === 'code_block') {
        blockStart = pos + 1;
        blockEnd = pos + node.nodeSize - 1;
      }
    });
    act(() => {
      const tr = view.state.tr.insertText('flowchart TD\n  A --> B', blockStart, blockEnd);
      tr.setSelection(TextSelection.create(tr.doc, 1));
      view.dispatch(tr);
    });

    await waitFor(() => expect(screen.getByTestId('fixed-doc-svg')).toBeTruthy());
    expect(codeHost?.hidden).toBe(true);
  });

  it('shows an editable empty placeholder in Writer mode and a static one in Reading mode', async () => {
    const user = userEvent.setup();
    const { host } = await openMarkdown('```mermaid\n```\n', false);

    const button = screen.getByRole('button', { name: 'Empty Mermaid diagram' });
    await user.click(button);
    expect(host.querySelector<HTMLElement>('.stashbase-mermaid-block-source')?.hidden).toBe(false); // dom-contract: empty placeholder enters CodeMirror editing

    const readOnly = await openMarkdown('```mermaid\n```\n', true);
    expect(readOnly.host.textContent).toContain('Empty Mermaid diagram');
    expect(
      within(readOnly.host).queryByRole('button', { name: 'Empty Mermaid diagram' }),
    ).toBeNull();
  });
});
