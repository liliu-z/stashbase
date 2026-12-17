import {
  DOCUMENT_EXPORT_CHANNEL,
  documentExportRequestSchema,
  documentExportResultSchema,
  type DocumentExportRequest,
  type DocumentExportResult,
} from "../../shared/protocols/electron/document-export.ts";

export function createDocumentExportPreload(ipc: {
  invoke(channel: string, payload: unknown): Promise<unknown>;
}) {
  return Object.freeze({
    async export(
      request: DocumentExportRequest,
    ): Promise<DocumentExportResult> {
      const parsed = documentExportRequestSchema.safeParse(request);

      if (!parsed.success) {
        return {
          status: "failed",
          kind: "invalid-request",
        };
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

      return {
        status: "failed",
        kind: "unavailable",
      };
    },
  });
}
