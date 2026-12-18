import {
  DOCUMENT_EXPORT_CHANNEL,
  DOCUMENT_EXPORT_REVEAL_CHANNEL,
  documentExportRequestSchema,
  documentExportResultSchema,
  documentExportRevealRequestSchema,
  documentExportRevealResultSchema,
  type DocumentExportRequest,
  type DocumentExportResult,
  type DocumentExportRevealResult,
} from '../../shared/protocols/electron/document-export.ts';

export function createDocumentExportPreload(ipc: {
  invoke(channel: string, payload: unknown): Promise<unknown>;
}) {
  return Object.freeze({
    async export(request: DocumentExportRequest): Promise<DocumentExportResult> {
      const parsed = documentExportRequestSchema.safeParse(request);
      if (!parsed.success) {
        return { status: 'failed', kind: 'invalid-request' };
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const result = documentExportResultSchema.safeParse(
            await ipc.invoke(DOCUMENT_EXPORT_CHANNEL, parsed.data),
          );
          if (result.success) return result.data;
        } catch {
          // The operation ID makes one retry idempotent. Main returns the
          // existing in-flight promise or its retained receipt.
        }
      }

      return { status: 'failed', kind: 'unavailable' };
    },

    async reveal(receiptId: string): Promise<DocumentExportRevealResult> {
      const parsed = documentExportRevealRequestSchema.safeParse({ receiptId });
      if (!parsed.success) return { ok: false };
      try {
        const result = documentExportRevealResultSchema.safeParse(
          await ipc.invoke(DOCUMENT_EXPORT_REVEAL_CHANNEL, parsed.data),
        );
        return result.success ? result.data : { ok: false };
      } catch {
        return { ok: false };
      }
    },
  });
}
