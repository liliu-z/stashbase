/**
 * Thin renderer adapter for Markdown document export.
 *
 * Sends only the settled live Markdown snapshot and source identity to Electron;
 * the Node server resolves project-local images directly from disk and performs
 * conversion, while Electron owns the native save dialog, isolated PDF print,
 * atomic publication, and post-export reveal by receipt ID.
 */
import type { DocumentExportPort } from '@/features/documents/application/ports';
import type { DocumentExportBridge } from '@/platform/electron/document-export';
import {
  MAX_MARKDOWN_BYTES,
  documentExportResultSchema,
} from '@/protocols/electron/document-export';
import { isExternalSource } from '@/shared/domain/external-source';

export function createDocumentExportAdapter(bridge: DocumentExportBridge): DocumentExportPort {
  return {
    async export(input, signal) {
      if (signal.aborted) return { status: 'cancelled' };

      if (new TextEncoder().encode(input.markdown).byteLength > MAX_MARKDOWN_BYTES) {
        return { status: 'failed', kind: 'too-large' };
      }

      const external = isExternalSource(input.source);

      try {
        const result = documentExportResultSchema.safeParse(
          await bridge.export({
            operationId: globalThis.crypto.randomUUID(),
            format: input.format,
            name: input.name,
            ...(!external ? { folderPath: input.source.folderPath } : {}),
            sourcePath: input.source.path,
            markdown: input.markdown,
          }),
        );

        if (signal.aborted) return { status: 'cancelled' };
        return result.success ? result.data : { status: 'failed', kind: 'unavailable' };
      } catch {
        return signal.aborted
          ? { status: 'cancelled' }
          : { status: 'failed', kind: 'unavailable' };
      }
    },

    async reveal(receiptId) {
      if (!bridge.reveal) return false;
      try {
        const result = await bridge.reveal(receiptId);
        return result.ok === true;
      } catch {
        return false;
      }
    },
  };
}
