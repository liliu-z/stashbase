/// <reference lib="webworker" />

import mammoth from 'mammoth';

import { DOCX_STYLE_MAP, sanitizeDocxHtml } from '@/contracts/html-sanitization';
import type { DocxPreview } from '@/features/documents/application/ports';

import { layoutDocx } from './docx-layout';

/** A refused conversion answers with the converter's own diagnostic. It is
 *  written for a developer, so it travels as `detail` and reaches the reader
 *  only as the cause behind the preview ladder's sentence. */
type DocxWorkerResponse = { detail: string; ok: false } | (DocxPreview & { ok: true });

type DocxWorkerRequest = { arrayBuffer: ArrayBuffer; fallbackOnly?: boolean };

/** Module-local redeclaration of the worker's own global, so the scope is
 *  typed by what it is rather than cast away from the DOM's `Window`. */
declare const self: DedicatedWorkerGlobalScope;

async function mammothPreview(arrayBuffer: ArrayBuffer): Promise<DocxPreview> {
  // Preserve direct reading, Find and the outline for unsupported Word layouts.
  const result = await mammoth.convertToHtml(
    { arrayBuffer },
    { convertImage: mammoth.images.dataUri, styleMap: DOCX_STYLE_MAP },
  );
  return { html: sanitizeDocxHtml(result.value) };
}

async function preview(arrayBuffer: ArrayBuffer, fallbackOnly = false): Promise<DocxPreview> {
  if (fallbackOnly) return mammothPreview(arrayBuffer);
  try {
    return await layoutDocx(arrayBuffer);
  } catch {
    return mammothPreview(arrayBuffer);
  }
}

self.addEventListener('message', (event: MessageEvent<DocxWorkerRequest>) => {
  void preview(event.data.arrayBuffer, event.data.fallbackOnly)
    .then((result) => {
      self.postMessage({ ...result, ok: true } satisfies DocxWorkerResponse, []);
    })
    .catch((cause: unknown) => {
      self.postMessage(
        {
          detail: cause instanceof Error ? cause.message : String(cause),
          ok: false,
        } satisfies DocxWorkerResponse,
        [],
      );
    });
});
