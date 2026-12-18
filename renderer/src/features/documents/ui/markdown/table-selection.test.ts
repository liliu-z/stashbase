import { CrepeBuilder } from '@milkdown/crepe/builder';
import { table } from '@milkdown/crepe/feature/table';
import { editorViewCtx } from '@milkdown/kit/core';
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state';
import { CellSelection } from '@milkdown/kit/prose/tables';
import { fireEvent } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

const live: CrepeBuilder[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const editor of live.splice(0)) await editor.destroy();
  document.body.replaceChildren();
});

async function openTable(fromCells: boolean) {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new CrepeBuilder({
    root: host,
    defaultValue: 'Before table.\n\n| Header |\n| --- |\n| Body |\n',
  }).addFeature(table);
  live.push(editor);
  await editor.create();
  const view = editor.editor.action((context) => context.get(editorViewCtx));
  let header = -1;
  let body = -1;
  view.state.doc.descendants((node, position) => {
    if (node.type.name === 'table_header') header = position;
    if (node.type.name === 'table_cell') body = position;
  });
  expect(header).toBeGreaterThan(0);
  expect(body).toBeGreaterThan(header);
  const state = view.state;
  view.dispatch(
    state.tr.setSelection(
      fromCells ? CellSelection.create(state.doc, header) : TextSelection.create(state.doc, 1),
    ),
  );
  const cell = host.querySelector('td'); // dom-contract: Milkdown table NodeView receives the cell event.
  if (!cell) throw new Error('The table cell did not mount.');
  vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: body + 2, inside: body + 1 });
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  return { view, cell };
}

it.each([false, true])(
  'does not dispatch an obsolete table selection after a document edit (cell selection: %s)',
  async (fromCells) => {
    const { view, cell } = await openTable(fromCells);
    fireEvent.mouseDown(cell);
    expect(view.posAtCoords).toHaveBeenCalled();
    view.dispatch(view.state.tr.insertText('Edited ', 1));
    const current = view.state;
    expect(() => vi.advanceTimersByTime(32)).not.toThrow();
    expect(view.state.doc.eq(current.doc)).toBe(true);
    expect(view.state.selection.eq(current.selection)).toBe(true);
    expect(view.state.doc.textContent).toContain('Edited Before table.');
  },
);

it.each([false, true])(
  'completes a table click while the document is unchanged (cell selection: %s)',
  async (fromCells) => {
    const { view, cell } = await openTable(fromCells);
    fireEvent.mouseDown(cell);
    expect(view.posAtCoords).toHaveBeenCalled();
    vi.advanceTimersByTime(32);
    expect(view.state.selection).toBeInstanceOf(NodeSelection);
    expect(view.state.selection.$from.parent.textContent).toBe('Body');
  },
);
