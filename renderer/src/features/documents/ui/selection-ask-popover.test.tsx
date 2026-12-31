import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { DocumentSelection } from '@/features/documents/domain/selection';
import { PASSAGE_QUOTE_LIMIT, type PassageLocation } from '@/shared/domain/passage';

import { SelectionAskPopover } from './selection-ask-popover';

afterEach(() => {
  cleanup();
  window.getSelection()?.removeAllRanges();
});

function LightHost({
  acceptRange,
  extractLocation,
  onAskAgent,
  text = 'Quarterly margins expanded across all regions.',
}: {
  acceptRange?: (range: Range) => boolean;
  extractLocation?: (range: Range) => PassageLocation | undefined;
  onAskAgent?: (selection: DocumentSelection) => void;
  text?: string;
}) {
  const viewerRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <div ref={viewerRef}>
      <SelectionAskPopover
        acceptRange={acceptRange}
        container={container}
        extractLocation={extractLocation}
        onAskAgent={onAskAgent}
        scrollerRef={scrollerRef}
        source={{ folderPath: '/project', path: 'docs/report.pdf' }}
        viewerRef={viewerRef}
      />
      <div data-testid="scroller" ref={scrollerRef}>
        <div data-testid="content" ref={setContainer}>
          <p>{text}</p>
        </div>
      </div>
    </div>
  );
}

function selectTextNode(node: Text) {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  return range;
}

describe('SelectionAskPopover', () => {
  it('shows Ask agent on selection, emits location and text, and dismisses on click or Escape', async () => {
    const onAskAgent = vi.fn();
    render(<LightHost extractLocation={() => ({ pdfPage: 3 })} onAskAgent={onAskAgent} />);

    const textNode = screen.getByText(/Quarterly margins/).firstChild as Text;
    selectTextNode(textNode);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    const button = await screen.findByRole('button', { name: 'Ask agent' });
    fireEvent.click(button);

    expect(onAskAgent).toHaveBeenCalledWith({
      location: { pdfPage: 3 },
      markdown: 'Quarterly margins expanded across all regions.',
      source: { folderPath: '/project', path: 'docs/report.pdf' },
    });
    expect(screen.queryByRole('button', { name: 'Ask agent' })).toBeNull();

    // Pressing Escape dismisses an open popover cleanly.
    selectTextNode(textNode);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    expect(await screen.findByRole('button', { name: 'Ask agent' })).not.toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Ask agent' })).toBeNull();
  });

  it('flags selections exceeding the passage length limit instead of offering Ask agent', async () => {
    const onAskAgent = vi.fn();
    render(<LightHost onAskAgent={onAskAgent} text={'x'.repeat(PASSAGE_QUOTE_LIMIT + 10)} />);

    const paragraph = screen.getByTestId('content').querySelector('p'); // dom-contract: select text node inside rendered paragraph
    const textNode = paragraph?.firstChild;
    if (!(textNode instanceof Text)) throw new Error('expected text node');
    selectTextNode(textNode);
    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Selection too long');
    expect(screen.queryByRole('button', { name: 'Ask agent' })).toBeNull();
  });

  it('resolves selections inside an open ShadowRoot via shadowRoot.getSelection', async () => {
    const onAskAgent = vi.fn();
    function ShadowHost() {
      const viewerRef = useRef<HTMLDivElement>(null);
      const [content, setContent] = useState<HTMLElement | null>(null);
      return (
        <div ref={viewerRef}>
          <SelectionAskPopover
            container={content}
            extractLocation={() => ({ section: 'Terms' })}
            onAskAgent={onAskAgent}
            source={{ folderPath: '/project', path: 'docs/msa.docx' }}
            viewerRef={viewerRef}
          />
          <article
            ref={(host) => {
              if (!host || host.shadowRoot) return;
              const shadow = host.attachShadow({ mode: 'open' });
              const div = document.createElement('div');
              div.innerHTML = '<p>Shadow clause text</p>';
              shadow.append(div);
              setContent(div);
            }}
          />
        </div>
      );
    }

    const { container } = render(<ShadowHost />);
    const shadow = container.querySelector('article')?.shadowRoot; // dom-contract: attach and inspect open ShadowRoot host
    const textNode = shadow?.querySelector('p')?.firstChild; // dom-contract: select text node inside ShadowRoot
    if (!shadow || !(textNode instanceof Text)) throw new Error('expected shadow text node');
    const range = document.createRange();
    range.selectNodeContents(textNode);
    Object.defineProperty(shadow, 'getSelection', {
      configurable: true,
      value: () => ({
        getRangeAt: () => range,
        isCollapsed: false,
        rangeCount: 1,
        removeAllRanges: vi.fn(),
        toString: () => 'Shadow clause text',
      }),
    });

    await act(async () => {
      document.dispatchEvent(new Event('selectionchange'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Ask agent' }));
    expect(onAskAgent).toHaveBeenCalledWith({
      location: { section: 'Terms' },
      markdown: 'Shadow clause text',
      source: { folderPath: '/project', path: 'docs/msa.docx' },
    });
  });
});
