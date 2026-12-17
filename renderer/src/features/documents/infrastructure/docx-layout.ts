import { Document, DOMParser, Element } from '@xmldom/xmldom';
import { renderAsync } from 'docx-preview';
import { Node, parseHTML } from 'linkedom/worker';

import { docxDeclarations, sanitizeDocxPages } from '@/contracts/html-sanitization';
import type { DocxPreview } from '@/features/documents/application/ports';

// docx-preview schedules requestAnimationFrame for VML shapes to measure
// SVG getBBox() after paint. The worker uses a layout-free LinkeDOM tree
// and serializes HTML immediately after renderAsync, so deferred frames
// would only throw uncaught getBBox TypeErrors in the worker.
function ignoreAnimationFrame(): number {
  return 0;
}

/** This module runs in a dedicated, one-document worker. Namespace-aware XML
 * is needed for OOXML, while the detached HTML tree only serializes output.
 * Neither parser can navigate, load resources or run document scripts. */
function workerDocument() {
  const { document } = parseHTML('<html></html>');
  for (const prototype of [Document.prototype, Element.prototype]) {
    if (!('firstElementChild' in prototype)) {
      Object.defineProperty(prototype, 'firstElementChild', {
        get() {
          return this.children[0] ?? null;
        },
      });
    }
  }
  // LinkeDOM does not reflect table spans. docx-preview reads them back to
  // locate the next cell during a vertical merge.
  const cell = Object.getPrototypeOf(document.createElement('td'));
  for (const name of ['rowSpan', 'colSpan']) {
    if (!(name in cell)) {
      Object.defineProperty(cell, name, {
        get() {
          return Number(this.getAttribute(name)) || 1;
        },
        set(value) {
          this.setAttribute(name, String(value));
        },
      });
    }
  }
  // The library marks comment ranges for a live hover overlay. Our static
  // output uses linked endnotes instead, so there is no live selection.
  class CommentRange {
    setStart() {}
    setEnd() {}
  }
  Object.assign(globalThis, {
    document,
    DOMParser,
    Node,
    Range: CommentRange,
    requestAnimationFrame: ignoreAnimationFrame,
  });
  return document;
}

function linkedComments(body: HTMLElement) {
  const notes = body.ownerDocument.createElement('aside');
  body.querySelectorAll('.docx-comment-popover').forEach((note, index) => {
    const marker = note.previousElementSibling;
    if (!marker) return;
    const id = `comment-${index}`;
    const link = body.ownerDocument.createElement('a');
    link.id = `comment-ref-${index}`;
    link.href = `#${id}`;
    link.textContent = `[${index + 1}]`;
    const back = body.ownerDocument.createElement('a');
    back.href = `#${link.id}`;
    back.textContent = `Comment ${index + 1} ↩`;
    marker.replaceWith(link);
    note.className = 'word-note';
    note.id = id;
    note.querySelector('.docx-comment-date')?.remove();
    note.prepend(back);
    notes.append(note);
  });
  if (notes.childElementCount) body.querySelector('.docx-wrapper')?.append(notes);
}

function pageStyles(styles: HTMLElement): string {
  return Array.from(styles.querySelectorAll('style'))
    .flatMap((element) =>
      Array.from(element.sheet?.cssRules ?? []).flatMap((rule) => {
        if (!('selectorText' in rule)) return [];
        const { selectorText, style } = rule as CSSStyleRule;
        // Word style IDs are supplied by the file. Keep simple document
        // selectors and list markers, never a shadow host or an at-rule.
        const simple = selectorText.replace(
          /:(?:before|after|first-child|last-child|nth-child\(\w+\))/gu,
          '',
        );
        if (!/^[\w.,\s>+-]+$/u.test(simple)) return [];
        return [`${selectorText}{${docxDeclarations(style.cssText)}}`];
      }),
    )
    .join('\n');
}

export async function layoutDocx(arrayBuffer: ArrayBuffer): Promise<DocxPreview> {
  const document = workerDocument();
  const body = document.createElement('div');
  const styles = document.createElement('div');
  await renderAsync(arrayBuffer, body, styles, {
    ignoreFonts: true,
    ignoreLastRenderedPageBreak: false,
    renderAltChunks: false,
    renderComments: true,
    useBase64URL: true,
  });
  linkedComments(body);
  if (!body.querySelector('section.docx')) throw new Error('No Word pages');
  return { html: sanitizeDocxPages(body.innerHTML), css: pageStyles(styles) };
}
