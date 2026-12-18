import type {
  DocumentExportRequest,
  DocumentExportResult,
  DocumentExportRevealResult,
} from '@/protocols/electron/document-export';

export interface DocumentExportBridge {
  export(request: DocumentExportRequest): Promise<DocumentExportResult>;
  reveal?(receiptId: string): Promise<DocumentExportRevealResult>;
}

export function isDocumentExportBridge(value: unknown): value is DocumentExportBridge {
  return (
    typeof value === 'object' &&
    value !== null &&
    'export' in value &&
    typeof value.export === 'function'
  );
}
