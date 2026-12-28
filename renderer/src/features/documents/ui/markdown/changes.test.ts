import { CrepeBuilder } from '@milkdown/crepe/builder';
import { editorViewCtx } from '@milkdown/kit/core';
import { Plugin, type Transaction } from '@milkdown/kit/prose/state';
import { $prose } from '@milkdown/kit/utils';
import { expect, it, vi } from 'vite-plus/test';

import { watchMarkdownChanges } from './changes';

it('holds edits until flushed, and publishes the latest one on an immediate disposal', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new CrepeBuilder({ root: host, defaultValue: 'Before' });
  const report = vi.fn();
  const changes = watchMarkdownChanges(editor, { accepts: () => true, report });
  try {
    await editor.create();
    const insert = (text: string, from: number, to: number) =>
      editor.editor.action((context) => {
        const view = context.get(editorViewCtx);
        view.dispatch(view.state.tr.insertText(text, from, to));
      });
    insert('After', 1, 7);
    expect(report).not.toHaveBeenCalled();
    expect(changes.flush()).toBe(true);
    expect(report).toHaveBeenLastCalledWith('After\n');
    expect(changes.flush()).toBe(false);

    insert('Again', 1, 6);
    await editor.destroy();
    expect(report).toHaveBeenLastCalledWith('Again\n');
  } finally {
    host.remove();
  }
});

it('evaluates accepts against the root transaction across appended transactions', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new CrepeBuilder({ root: host, defaultValue: 'Start' });
  const report = vi.fn();
  const accepts = vi.fn((transaction?: Transaction) => transaction?.getMeta('allowed') === true);
  editor.editor.use(
    $prose(
      () =>
        new Plugin({
          appendTransaction(transactions, _oldState, newState) {
            if (!transactions.some((tr) => tr.getMeta('allowed') === true)) return null;
            return newState.tr.insertText('!', newState.doc.content.size - 1).setMeta('hop', 1);
          },
        }),
    ),
  );
  editor.editor.use(
    $prose(
      () =>
        new Plugin({
          appendTransaction(transactions, _oldState, newState) {
            const firstHop = transactions.find((tr) => tr.getMeta('hop') === 1);
            if (!firstHop) return null;
            return newState.tr
              .insertText('?', newState.doc.content.size - 1)
              .setMeta('appendedTransaction', firstHop);
          },
        }),
    ),
  );
  const changes = watchMarkdownChanges(editor, { accepts, report });
  try {
    await editor.create();
    editor.editor.action((context) => {
      const view = context.get(editorViewCtx);
      view.dispatch(view.state.tr.insertText('Blocked', 1, 6));
    });
    expect(changes.flush()).toBe(false);
    expect(report).not.toHaveBeenCalled();

    editor.editor.action((context) => {
      const view = context.get(editorViewCtx);
      view.dispatch(
        view.state.tr
          .insertText('Allowed', 1, view.state.doc.content.size - 1)
          .setMeta('allowed', true),
      );
    });
    expect(changes.flush()).toBe(true);
    expect(report).toHaveBeenLastCalledWith('Allowed!?\n');
  } finally {
    await editor.destroy();
    host.remove();
  }
});
