import type {
  DocumentExportRequest,
  DocumentExportResult,
} from '@/protocols/electron/document-export';

export interface DocumentExportBridge {
  export(request: DocumentExportRequest): Promise<DocumentExportResult>;
}

export function isDocumentExportBridge(value: unknown): value is DocumentExportBridge {
  return (
    typeof value === 'object' &&
    value !== null &&
    'export' in value &&
    typeof value.export === 'function'
  );
}
