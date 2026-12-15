import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { ViewerToolbar } from '@/components/ui/viewer-toolbar';
import { DocumentZoom } from '@/features/documents/ui/document-zoom';

import pageCss from './pages.css?inline';

export function DocxPages({
  css,
  html,
  name,
  onContent,
  scrollerRef,
  viewerRef,
}: {
  css: string;
  html: string;
  name: string;
  onContent(element: HTMLElement | null): void;
  scrollerRef: RefObject<HTMLDivElement | null>;
  viewerRef: RefObject<HTMLDivElement | null>;
}) {
  const sheetRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [fitted, setFitted] = useState(1);
  const [manual, setManual] = useState<number | null>(null);
  const scale = manual ?? fitted;

  useLayoutEffect(() => {
    const host = sheetRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const style = host.ownerDocument.createElement('style');
    style.textContent = css + '\n' + pageCss;
    const content = host.ownerDocument.createElement('div');
    content.className = 'word-pages';
    content.innerHTML = html;
    shadow.replaceChildren(style, content);
    contentRef.current = content;
    onContent(content);
    // Measure once in unscaled CSS pixels. Resizing the pane should scale the
    // paper, never rewrap a table or push text across the authored page break.
    const pages = content.querySelectorAll<HTMLElement>(
      '.docx-wrapper > section, .docx-wrapper > aside',
    );
    let width = 0;
    const fit = () => {
      if (!host.clientWidth) return;
      if (!width) {
        width = Array.from(pages).reduce((max, page) => Math.max(max, page.offsetWidth), 0);
        content.style.minWidth = `${width}px`;
      }
      if (width) setFitted(Math.min(1, host.clientWidth / width));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(host);
    return () => {
      observer.disconnect();
      contentRef.current = null;
      onContent(null);
      shadow.replaceChildren();
    };
  }, [css, html, onContent]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (content) content.style.zoom = String(scale);
  }, [css, html, scale]);

  return (
    <>
      <ViewerToolbar autoHideWithin={viewerRef} label="Word preview controls">
        <DocumentZoom
          fit={manual === null}
          onFit={() => setManual(null)}
          onScale={setManual}
          scale={scale}
        />
      </ViewerToolbar>
      <div
        className="relative min-h-0 flex-1 overflow-auto bg-surface-2 p-4 [contain:paint]"
        data-document-scroller
        ref={scrollerRef}
      >
        <article aria-label={`${name} document content`} ref={sheetRef} />
      </div>
    </>
  );
}
