/**
 * The review as the reader meets it: driven from the document runtime's
 * state, through the component's own props, over a real Milkdown editor.
 * `revision-engine.test.ts` proves what the diff plugin does; this proves the
 * surface and the domain agree about it.
 */
import { CrepeBuilder } from '@milkdown/crepe/builder';
import { commandsCtx } from '@milkdown/kit/core';
import { acceptAllDiffsCmd } from '@milkdown/kit/plugin/diff';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createDocumentNavigationRuntime } from '@/features/documents/application/navigation-runtime';
import {
  changeDocumentText,
  createDocumentState,
  reconcileDocumentSource,
  type DocumentState,
  type MarkdownViewMode,
} from '@/features/documents/domain/document';
import {
  publishDocumentRevisionCount,
  startDocumentRevision,
  type RevisionReview,
} from '@/features/documents/domain/revision';
import { textSource } from '@/test/fakes/documents';
import { settleMarkdownListener } from '@/test/milkdown';

import { MarkdownDocument } from './document';
import { attachRevisionReview } from './revision-adapter';

const BASE = '# Title\n\nThe first line.\n\nThe second line.\n';
const PROPOSAL = '# Title\n\nThe line.\n\nThe second sentence.\n';
const VERSION = 'sha256:v1';

const scope = {
  generation: 1,
  id: 'tab-1',
  source: { folderPath: '/project/notes', path: 'plan.md' },
};

const review: RevisionReview = {
  baseVersion: VERSION,
  id: 'review-1',

  before: PROPOSAL,
};

function loaded(content = BASE): DocumentState {
  return reconcileDocumentSource(
    createDocumentState(scope, 'editable'),
    textSource({ content, version: VERSION }),
  );
}

/** The real runtime path minus its transport: domain transitions in, the
 *  component's props out, so the two cannot drift in this file. */
function Surface({
  base = BASE,
  locked = false,
  mode = 'writer',
  onDocumentChange,
  proposal,
  reconciled,
}: {
  /** The document's own text. Only the case where a proposal spells the same
   *  document differently needs one that is not `BASE`. */
  base?: string | undefined;
  /** True when the underlying document cannot be written right now. */
  locked?: boolean | undefined;
  mode?: MarkdownViewMode | undefined;
  onDocumentChange?: ((value: string) => void) | undefined;
  /** Who offered the review; `turn` runs it in reverse. */
  proposal: string | null;
  reconciled?: string | undefined;
}) {
  const navigation = useRef(createDocumentNavigationRuntime('tab-1')).current;
  const [state, setState] = useState(() => loaded(base));

  const [prevProposal, setPrevProposal] = useState<string | null>(null);
  const [prevReconciled, setPrevReconciled] = useState<string | undefined>(undefined);
  if (proposal !== prevProposal) {
    setPrevProposal(proposal);
    if (proposal !== null) {
      setState((current) => {
        const started = startDocumentRevision(
          current,
          {
            ...review,
            before: proposal,
          },
          current.editor?.value ?? '',
        );
        return started.kind === 'started' ? started.state : current;
      });
    }
  }
  if (reconciled !== prevReconciled) {
    setPrevReconciled(reconciled);
    if (reconciled !== undefined) {
      setState((current) =>
        reconcileDocumentSource(current, textSource({ content: reconciled, version: 'sha256:v2' })),
      );
    }
  }

  const editor = state.editor;
  return (
    <MarkdownDocument
      active
      canChangeMode
      dirty={editor !== null && editor.value !== editor.baseline}
      holdEdits={() => () => undefined}
      mode={mode}
      name="plan.md"
      navigation={navigation}
      onChange={(value) => {
        onDocumentChange?.(value);
        setState((current) => changeDocumentText(current, value));
      }}
      onModeChange={vi.fn()}
      onNavigate={vi.fn()}
      onOpenExternal={vi.fn(async () => true)}
      readOnly={locked}
      revision={{
        onPending: (reviewId, pending) =>
          setState((current) => publishDocumentRevisionCount(current, reviewId, pending)),
        state: state.revision,
      }}
      source={scope.source}
      tabId="tab-1"
      value={editor?.value ?? base}
    />
  );
}

async function openSurface(props: Parameters<typeof Surface>[0]) {
  const view = render(<Surface {...props} />);
  await waitFor(() =>
    expect(
      screen
        .getByRole('document', { name: 'plan.md Markdown content' })
        .getAttribute('data-markdown-state'),
    ).toBe('ready'),
  );
  return view;
}

const acceptControls = () => screen.queryAllByRole('button', { name: 'Undo' });

afterEach(cleanup);

describe('a revision review on the Markdown surface', () => {
  it('opens from the document state and counts what is pending in the header', async () => {
    const { rerender } = await openSurface({ proposal: null });
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();
    expect(acceptControls()).toHaveLength(0);

    rerender(<Surface proposal={PROPOSAL} />);
    await waitFor(() => expect(acceptControls()).toHaveLength(2));
    expect(screen.getByRole('group', { name: 'Changes from this turn' })).not.toBeNull();
    expect(screen.getByRole('status').textContent).toBe('2 changes from this turn');
  });

  it('counts down as changes are taken and ends when the last one is resolved', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({ onDocumentChange: (value) => changes.push(value), proposal: PROPOSAL });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(acceptControls()[0] as HTMLElement);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('1 change from this turn'),
    );

    await user.click(acceptControls()[0] as HTMLElement);
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull(),
    );
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(PROPOSAL);
  });

  it('leaves the source untouched when the whole review is kept', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({ onDocumentChange: (value) => changes.push(value), proposal: PROPOSAL });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Keep all' }));
    await waitFor(() => expect(acceptControls()).toHaveLength(0));
    await act(settleMarkdownListener);

    expect(changes).toEqual([]);
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();
  });

  it('takes every remaining change at once', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({ onDocumentChange: (value) => changes.push(value), proposal: PROPOSAL });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(PROPOSAL);
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();
  });

  it('holds a background reconcile off the text the review describes', async () => {
    await openSurface({ proposal: PROPOSAL, reconciled: '# Replaced from disk\n' });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    // The decorations split the changed sentences, so the assertion is what
    // the disk copy would have replaced rather than a whole line of prose.
    const surface = screen.getByRole('document', { name: 'plan.md Markdown content' });
    expect(surface.textContent).not.toContain('Replaced from disk');
    expect(surface.textContent).toContain('The second lin');
    expect(screen.getByRole('status').textContent).toBe('2 changes from this turn');
  });

  it('ends a review whose proposal spells the same document differently', async () => {
    // Markdown has several spellings for one document, so the string
    // comparisons that refuse an identical proposal cannot catch this one. Left
    // open, the diff plugin holds the editor against nothing: it blocks every
    // edit and draws no control to end it. The reconcile landing below is the
    // observable proof the document is live again, since an open review is
    // exactly what holds one off.
    const setext = 'Title\n=====\n\nThe first line.\n\nThe second line.\n';
    const { rerender } = await openSurface({ base: setext, proposal: BASE });

    expect(acceptControls()).toHaveLength(0);
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();

    rerender(<Surface base={setext} proposal={BASE} reconciled="# Replaced from disk\n" />);
    await waitFor(() =>
      expect(
        screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
      ).toContain('Replaced from disk'),
    );
  });

  it('strips a proposal frontmatter before the parser sees it', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      onDocumentChange: (value) => changes.push(value),
      proposal: `---\ntitle: Plan\n---\n${PROPOSAL}`,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(PROPOSAL);
  });

  it('restores the text from before the turn when a turn review is undone', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      onDocumentChange: (value) => changes.push(value),
      proposal: PROPOSAL,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(PROPOSAL);
  });

  it('restores original list markers, blank lines, and brackets byte-for-byte on Undo all', async () => {
    const original = [
      '# Maple Studio — Q3 2026 Quarterly Review (Draft)',
      '',
      '> Working draft for Maple Studio.',
      '',
      '## Executive Summary (To Be Completed)',
      '',
      '- **Active Users (Q3 2026):** _[TODO: pull latest figure from Q3 report & metrics]_',
      '- **QoQ Growth:** _[TODO: verify percentage against Q2 baseline]_',
      '- **Largest Customer:** _[TODO: confirm account name and seat count]_',
      '- **Source Citations:** _[TODO: cite the supporting project files]_',
      '',
      '## Open Questions',
      '',
      '1. Reconcile Q3 metrics in [archive/draft.md](./archive/draft.md).',
      '',
      'MapleDesk9157',
      '',
    ].join('\n');
    const afterAgent = original
      .replace('_[TODO: pull latest figure from Q3 report & metrics]_', '1,240 users')
      .replace('_[TODO: verify percentage against Q2 baseline]_', '24%')
      .replace('_[TODO: confirm account name and seat count]_', 'Aurora 420 seats')
      .replace('_[TODO: cite the supporting project files]_', 'sources/report.pdf');

    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      base: afterAgent,
      onDocumentChange: (value) => changes.push(value),
      proposal: original,
    });
    await waitFor(() => expect(acceptControls().length).toBeGreaterThan(0));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(original);
    expect(changes.at(-1)).toContain('MapleDesk9157');
    expect(changes.at(-1)).not.toContain('* **Active Users');
    expect(changes.at(-1)).not.toContain('\\[TODO');
  });

  it('preserves original list formatting when undoing one hunk while keeping another', async () => {
    const original = [
      '# Summary',
      '',
      '- **Active Users:** _[TODO: pull figure]_',
      '- **QoQ Growth:** _[TODO: verify]_',
      '',
      'Closing note.',
      '',
    ].join('\n');
    const afterAgent = [
      '# Summary',
      '',
      '- **Active Users:** 1,240 users',
      '- **QoQ Growth:** 24%',
      '',
      'Updated closing note.',
      '',
    ].join('\n');

    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      base: afterAgent,
      onDocumentChange: (value) => changes.push(value),
      proposal: original,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(3));

    // Keep the closing paragraph change, then Undo all remaining (the two list items).
    const keeps = screen.getAllByRole('button', { name: 'Keep' });
    await user.click(keeps.at(-1) as HTMLElement);
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(
      [
        '# Summary',
        '',
        '- **Active Users:** _[TODO: pull figure]_',
        '- **QoQ Growth:** _[TODO: verify]_',
        '',
        'Updated closing note.',
        '',
      ].join('\n'),
    );
  });

  it('persists undoing one change in Read mode across mode switch and reopen', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    const { rerender, unmount } = await openSurface({
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: PROPOSAL,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    expect(
      screen.getByRole('textbox', { name: 'Markdown editor' }).getAttribute('aria-readonly'),
    ).toBe('true');

    await user.click(acceptControls()[0] as HTMLElement);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('1 change from this turn'),
    );
    await act(settleMarkdownListener);

    const expected = '# Title\n\nThe line.\n\nThe second line.\n';
    expect(changes.at(-1)).toBe(expected);
    expect(
      screen.getByRole('textbox', { name: 'Markdown editor' }).getAttribute('aria-readonly'),
    ).toBe('true');

    // Switching back to Edit mode and reopening from the saved text must retain the undo.
    rerender(
      <Surface
        mode="writer"
        onDocumentChange={(value) => changes.push(value)}
        proposal={PROPOSAL}
      />,
    );
    expect(
      screen.getByRole('textbox', { name: 'Markdown editor' }).getAttribute('aria-readonly'),
    ).toBe('false');
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).toContain('The line.');
    unmount();

    await openSurface({ base: changes.at(-1), mode: 'reading', proposal: null });
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).toContain('The line.');
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).not.toContain('The first line.');
  });

  it('persists Undo all byte-for-byte in Read mode while keeping Read mode active', async () => {
    const original = [
      '# Proposal',
      '',
      '- **Price:** _[TODO: confirm $1,200 quote]_',
      '- **Owner:** Alex',
      '',
    ].join('\n');
    const afterAgent = original.replace('_[TODO: confirm $1,200 quote]_', '$9,999');

    const user = userEvent.setup();
    const changes: string[] = [];
    const { rerender, unmount } = await openSurface({
      base: afterAgent,
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: original,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(1));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe(original);
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();
    expect(
      screen.getByRole('textbox', { name: 'Markdown editor' }).getAttribute('aria-readonly'),
    ).toBe('true');

    rerender(
      <Surface
        base={afterAgent}
        mode="writer"
        onDocumentChange={(value) => changes.push(value)}
        proposal={original}
      />,
    );
    unmount();

    await openSurface({ base: changes.at(-1), mode: 'reading', proposal: null });
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).toContain('$1,200 quote');
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).not.toContain('$9,999');
  });

  it('persists keeping one change while undoing the rest in Read mode', async () => {
    const original = [
      '# Summary',
      '',
      '- **Active Users:** _[TODO: pull figure]_',
      '- **QoQ Growth:** _[TODO: verify]_',
      '',
      'Closing note.',
      '',
    ].join('\n');
    const afterAgent = [
      '# Summary',
      '',
      '- **Active Users:** 1,240 users',
      '- **QoQ Growth:** 24%',
      '',
      'Updated closing note.',
      '',
    ].join('\n');

    const user = userEvent.setup();
    const changes: string[] = [];
    const { unmount } = await openSurface({
      base: afterAgent,
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: original,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(3));

    const keeps = screen.getAllByRole('button', { name: 'Keep' });
    await user.click(keeps.at(-1) as HTMLElement);
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);

    const expected = [
      '# Summary',
      '',
      '- **Active Users:** _[TODO: pull figure]_',
      '- **QoQ Growth:** _[TODO: verify]_',
      '',
      'Updated closing note.',
      '',
    ].join('\n');
    expect(changes.at(-1)).toBe(expected);
    unmount();

    await openSurface({ base: changes.at(-1), mode: 'reading', proposal: null });
    const reopened = screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent;
    expect(reopened).toContain('[TODO: pull figure]');
    expect(reopened).toContain('[TODO: verify]');
    expect(reopened).toContain('Updated closing note.');
  });

  it('persists keeping one change and inline-undoing the last change in Read mode', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: PROPOSAL,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    await user.click(screen.getAllByRole('button', { name: 'Keep' })[0] as HTMLElement);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('1 change from this turn'),
    );

    await user.click(acceptControls()[0] as HTMLElement);
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull(),
    );
    await act(settleMarkdownListener);

    expect(changes.at(-1)).toBe('# Title\n\nThe first line.\n\nThe second sentence.\n');
  });

  it('disables Undo controls and keeps text intact when locked during review', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    const { rerender } = await openSurface({
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: PROPOSAL,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    rerender(
      <Surface
        locked
        mode="reading"
        onDocumentChange={(value) => changes.push(value)}
        proposal={PROPOSAL}
      />,
    );

    const undoAll = screen.getByRole<HTMLButtonElement>('button', { name: 'Undo all' });
    expect(undoAll.disabled).toBe(true);
    for (const button of acceptControls() as HTMLButtonElement[]) {
      expect(button.disabled).toBe(true);
    }

    await user.click(undoAll);
    await user.click(acceptControls()[0] as HTMLElement);
    await act(settleMarkdownListener);

    expect(changes).toEqual([]);
    expect(screen.getByRole('status').textContent).toBe('2 changes from this turn');
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).toContain('The first ');
    expect(
      screen.getByRole('document', { name: 'plan.md Markdown content' }).textContent,
    ).toContain('The second lin');

    // Unlocking restores Undo while keeping Read mode active.
    rerender(
      <Surface
        locked={false}
        mode="reading"
        onDocumentChange={(value) => changes.push(value)}
        proposal={PROPOSAL}
      />,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo all' }).disabled).toBe(
      false,
    );
    for (const button of acceptControls() as HTMLButtonElement[]) {
      expect(button.disabled).toBe(false);
    }

    await user.click(screen.getByRole('button', { name: 'Undo all' }));
    await act(settleMarkdownListener);
    expect(changes.at(-1)).toBe(PROPOSAL);
  });

  it('still allows Keep all to dismiss a locked review without modifying text', async () => {
    const user = userEvent.setup();
    const changes: string[] = [];
    await openSurface({
      locked: true,
      mode: 'reading',
      onDocumentChange: (value) => changes.push(value),
      proposal: PROPOSAL,
    });
    await waitFor(() => expect(acceptControls()).toHaveLength(2));

    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Undo all' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Keep all' }));
    await waitFor(() => expect(acceptControls()).toHaveLength(0));
    await act(settleMarkdownListener);

    expect(changes).toEqual([]);
    expect(screen.queryByRole('group', { name: 'Changes from this turn' })).toBeNull();
  });

  it('blocks direct accept commands when the review surface is locked', async () => {
    const host = document.createElement('div');
    document.body.append(host);
    let writable = false;
    const editor = new CrepeBuilder({ root: host, defaultValue: BASE });
    const surface = attachRevisionReview(editor, vi.fn(), () => writable);
    try {
      await editor.create();
      surface.start(PROPOSAL);
      editor.editor.action((context) => {
        context.get(commandsCtx).call(acceptAllDiffsCmd.key);
      });
      await act(settleMarkdownListener);
      expect(editor.getMarkdown()).toBe(BASE);

      writable = true;
      surface.syncWritable();
      editor.editor.action((context) => {
        context.get(commandsCtx).call(acceptAllDiffsCmd.key);
      });
      await act(settleMarkdownListener);
      expect(editor.getMarkdown()).toBe(PROPOSAL);
    } finally {
      await editor.destroy();
      host.remove();
    }
  });
});
