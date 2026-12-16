/**
 * Mermaid diagram blocks in Documents mode. Mirrors `math-blocks.ts`: Milkdown's
 * CodeMirror node view keeps source editing, selection, serialization, and
 * ProseMirror history, while a lightweight portal registry mounts the shared
 * `MermaidDiagram` (zoom, pan, fullscreen preview, OS theme tracking) inside
 * the React tree so both Chat and Documents share one rendering surface.
 */
import { EditorView as CodeMirror } from '@codemirror/view';
import { CodeMirrorBlock } from '@milkdown/kit/component/code-block';
import { type Editor, nodeViewCtx } from '@milkdown/kit/core';
import { codeBlockSchema } from '@milkdown/kit/preset/commonmark';
import type { Node as ProseMirrorNode } from '@milkdown/kit/prose/model';
import { Plugin, TextSelection } from '@milkdown/kit/prose/state';
import type { NodeView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';
import { Check, Copy, PenLine } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

import { ChatMessageAction } from '@/components/ui/chat-message';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { writeToClipboard } from '@/shared/ui/clipboard';
import { MermaidDiagram, MermaidFullscreenDialog } from '@/shared/ui/mermaid-diagram';

import { createCodeBlockArrowEntry } from './math-blocks';

const COPY_FEEDBACK_MS = 1800;

interface MermaidBlockSlot {
  readonly id: number;
  readonly container: HTMLElement;
  readonly source: string;
  readonly editable: boolean;
  readonly edit: () => void;
}

export interface MermaidPortalRegistry {
  clear(): void;
  remove(id: number): void;
  snapshot(): readonly MermaidBlockSlot[];
  subscribe(listener: () => void): () => void;
  upsert(slot: MermaidBlockSlot): void;
}

export function createMermaidPortalRegistry(): MermaidPortalRegistry {
  const slots = new Map<number, MermaidBlockSlot>();
  const listeners = new Set<() => void>();
  let cached: readonly MermaidBlockSlot[] = [];

  const emit = () => {
    cached = Array.from(slots.values());
    for (const listener of listeners) listener();
  };

  return {
    upsert(slot) {
      slots.set(slot.id, slot);
      emit();
    },
    remove(id) {
      if (!slots.delete(id)) return;
      emit();
    },
    clear() {
      if (slots.size === 0) return;
      slots.clear();
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot() {
      return cached;
    },
  };
}

function isMermaid(node: ProseMirrorNode): boolean {
  return /^mermaid$/iu.test(String(node.attrs.language));
}

let nextSlotId = 0;

class MermaidBlock implements NodeView {
  readonly dom: HTMLElement;
  private readonly id = ++nextSlotId;
  private readonly preview: HTMLElement;
  private readonly source: HTMLElement;
  private editing = false;
  private editable: boolean;

  constructor(
    private readonly block: CodeMirrorBlock,
    private readonly registry: MermaidPortalRegistry,
    private readonly dispose: () => void,
  ) {
    const owner = block.dom.ownerDocument;
    this.dom = owner.createElement('div');
    this.preview = owner.createElement('div');
    this.source = owner.createElement('div');
    this.editable = block.view.editable;
    // Configure before CodeMirror's lazy mount so Crepe's built-in preview stays disabled.
    block.config = {
      ...block.config,
      extensions: [...block.config.extensions, CodeMirror.lineWrapping],
      renderPreview: () => null,
    };
    this.dom.className = 'stashbase-mermaid-block';
    this.dom.contentEditable = 'false';
    this.preview.className = 'stashbase-mermaid-block-preview';
    this.source.className = 'stashbase-mermaid-block-source';
    this.source.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      this.collapse();
      this.preview.tabIndex = -1;
      this.preview.focus();
    });
    this.source.append(block.dom);
    this.dom.append(this.preview, this.source);
    this.publish();
    this.sync();
  }

  private publish(): void {
    this.registry.upsert({
      id: this.id,
      container: this.preview,
      source: this.block.node.textContent,
      editable: this.editable,
      edit: () => this.edit(),
    });
  }

  private collapse(): void {
    this.editing = false;
    this.source.hidden = true;
    this.preview.hidden = false;
  }

  private containsSelection(): boolean {
    const position = this.block.getPos();
    if (position === undefined) return false;
    const { from, to } = this.block.view.state.selection;
    return from >= position && to <= position + this.block.node.nodeSize;
  }

  private edit(): void {
    const { view, getPos } = this.block;
    const position = getPos();
    if (!view.editable || position === undefined) return;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, position + 1)));
    this.setSelection(0, 0);
  }

  sync(): void {
    const { view } = this.block;
    if (this.editable !== view.editable) {
      this.editable = view.editable;
      this.block.update(this.block.node);
      this.publish();
    }
    if (!view.editable || !this.editing || !this.containsSelection()) this.collapse();
  }

  setSelection(anchor: number, head: number): void {
    if (!this.block.view.editable) return;
    this.editing = true;
    this.preview.hidden = true;
    this.source.hidden = false;
    this.block.setSelection(anchor, head);
  }

  update(node: ProseMirrorNode): boolean {
    if (!isMermaid(node)) return false;
    const changed = node.textContent !== this.block.node.textContent;
    if (!this.block.update(node)) return false;
    if (changed) this.publish();
    return true;
  }

  selectNode(): void {
    if (this.block.view.editable) {
      this.setSelection(0, this.block.node.content.size);
      this.block.selectNode();
    }
  }

  deselectNode(): void {
    this.block.deselectNode();
  }

  stopEvent(event: Event): boolean {
    if (event.target instanceof Node && this.block.dom.contains(event.target)) return true;
    // Let MermaidDiagram handle clicks, zoom wheel, and pointer panning without
    // ProseMirror hijacking selection; keep keydown bubbling for document Undo.
    return event.type !== 'keydown';
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.registry.remove(this.id);
    this.dispose();
    this.block.destroy();
  }
}

const enterDiagram = createCodeBlockArrowEntry(isMermaid);

/** Register after `codeMirror` and `math` so Mermaid fences render visually while
 *  keeping ordinary code blocks and math formulas untouched. */
export function mermaidBlocks(registry: MermaidPortalRegistry) {
  return (editor: Editor): void => {
    const blocks = new Set<MermaidBlock>();
    editor
      .use(
        $view(codeBlockSchema.node, (context) => {
          const original = context
            .get(nodeViewCtx)
            .findLast(([name]) => name === codeBlockSchema.type(context).name)?.[1];
          if (!original) throw new Error('Mermaid blocks require the CodeMirror feature.');
          return (...args) => {
            const block = original(...args);
            if (!isMermaid(args[0]) || !(block instanceof CodeMirrorBlock)) {
              const update = block.update?.bind(block);
              block.update = (node, decorations, innerDecorations) =>
                !isMermaid(node) && Boolean(update?.(node, decorations, innerDecorations));
              return block;
            }
            const diagram = new MermaidBlock(block, registry, () => blocks.delete(diagram));
            blocks.add(diagram);
            return diagram;
          };
        }),
      )
      .use(
        $prose(
          () =>
            new Plugin({
              props: { handleKeyDown: enterDiagram },
              view: () => ({ update: () => blocks.forEach((block) => block.sync()) }),
            }),
        ),
      );
  };
}

function DiagramCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = globalThis.setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
    return () => globalThis.clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    void writeToClipboard(text)
      .then(() => setCopied(true))
      .catch(() => setCopied(false));
  };

  return (
    <ChatMessageAction
      icon={copied ? Check : Copy}
      label={copied ? 'Copied' : 'Copy code'}
      onClick={copy}
    />
  );
}

function DocumentMermaidFallback({ slot }: { slot: MermaidBlockSlot }) {
  const shape = useShape();
  const isEmpty = !slot.source.trim();

  if (isEmpty) {
    return slot.editable ? (
      <button
        className={focusRing(
          cn(
            'my-3 flex w-full cursor-pointer items-center justify-center border border-dashed border-border bg-surface-1 px-4 py-6 text-caption text-muted-foreground transition-colors outline-none hover:bg-muted/50',
            shape.panel,
          ),
        )}
        onClick={slot.edit}
        type="button"
      >
        Empty Mermaid diagram
      </button>
    ) : (
      <div
        className={cn(
          'my-3 flex items-center justify-center border border-dashed border-border bg-surface-1 px-4 py-6 text-caption text-muted-foreground',
          shape.panel,
        )}
      >
        Empty Mermaid diagram
      </div>
    );
  }

  return (
    <pre
      className={cn(
        'group/code relative my-3 max-w-full overflow-auto border border-border bg-surface-1 p-3 break-words whitespace-pre-wrap',
        shape.panel,
      )}
    >
      <span className="float-right -mr-[3px] ml-2 flex items-center gap-0.5">
        {slot.editable && (
          <ChatMessageAction icon={PenLine} label="Edit diagram" onClick={slot.edit} />
        )}
        <DiagramCopyButton text={slot.source} />
      </span>
      <code className="bg-transparent p-0 font-mono text-[0.88em]">{slot.source}</code>
    </pre>
  );
}

export function MermaidBlockPortals({ registry }: { registry: MermaidPortalRegistry }) {
  const slots = useSyncExternalStore(registry.subscribe, registry.snapshot, registry.snapshot);
  const [expanded, setExpanded] = useState<{
    source: string;
    svg: string;
    naturalWidth: number | null;
  } | null>(null);

  return (
    <>
      {slots.map((slot) =>
        createPortal(
          <MermaidDiagram
            actions={<DiagramCopyButton text={slot.source} />}
            className="my-3"
            expanded={expanded !== null && expanded.source === slot.source}
            fallback={<DocumentMermaidFallback slot={slot} />}
            onEditSource={slot.editable ? slot.edit : undefined}
            onExpand={(svg, naturalWidth) =>
              setExpanded({ source: slot.source, svg, naturalWidth })
            }
            source={slot.source}
          />,
          slot.container,
          String(slot.id),
        ),
      )}
      <MermaidFullscreenDialog
        naturalWidth={expanded?.naturalWidth ?? null}
        onOpenChange={(open) => {
          if (!open) setExpanded(null);
        }}
        open={expanded !== null}
        svg={expanded?.svg ?? null}
      />
    </>
  );
}
