/**
 * Local loopback HTTP client for Electron main -> Node server internal export routes.
 */
import http from 'node:http';

import {
  MAX_EXPORT_WARNINGS,
  documentExportWarningSchema,
  type DocumentExportFailureKind,
  type DocumentExportWarning,
} from '../../shared/protocols/electron/document-export.ts';
import {
  DOCUMENT_EXPORT_WARNINGS_HEADER,
  serverPdfHtmlResponseSchema,
  type ServerDocumentExportRequest,
} from '../../shared/protocols/http/document-export.ts';
import { EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER } from '../../shared/protocols/http/external-files.ts';

export type ServerDocxConversionResult =
  | { ok: true; bytes: Buffer; warnings: DocumentExportWarning[] }
  | { ok: false; kind: DocumentExportFailureKind };

export type ServerPdfHtmlConversionResult =
  | { ok: true; html: string; warnings: DocumentExportWarning[] }
  | { ok: false; kind: DocumentExportFailureKind };

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const CONVERSION_TIMEOUT_MS = 60_000;
const NOTIFY_TIMEOUT_MS = 5_000;

export interface ServerDocumentExportClientOptions {
  getPort(): number;
  internalToken: string;
  readFallbackToken?: () => string | null;
}

interface RawHttpResponse {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function postLoopback(
  port: number,
  requestPath: string,
  token: string,
  payload: unknown,
  timeoutMs: number,
): Promise<RawHttpResponse> {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: requestPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': encoded.length,
          [EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER]: token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let overflow = false;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            overflow = true;
            req.destroy(new Error('Export response exceeded limit.'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (overflow) return;
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks, total),
          });
        });
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Export server request timed out.'));
    });
    req.on('error', reject);
    req.end(encoded);
  });
}

function mapServerError(statusCode: number, body: Buffer): DocumentExportFailureKind {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { code?: unknown };
    if (parsed.code === 'TOO_COMPLEX') return 'too-complex';
    if (parsed.code === 'INVALID_REQUEST') return 'invalid-request';
    if (parsed.code === 'CONVERSION_FAILED') return 'conversion-failed';
  } catch {
    // Non-JSON error body falls through to status-based mapping.
  }
  if (statusCode === 413) return 'too-large';
  if (statusCode === 400) return 'invalid-request';
  if (statusCode === 422) return 'too-complex';
  if (statusCode >= 500) return 'conversion-failed';
  return 'unavailable';
}

function parseWarningsHeader(header: string | string[] | undefined): DocumentExportWarning[] {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return [];
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(decoded)) return [];
    const warnings: DocumentExportWarning[] = [];
    for (const item of decoded) {
      if (warnings.length >= MAX_EXPORT_WARNINGS) break;
      const parsed = documentExportWarningSchema.safeParse(item);
      if (parsed.success) warnings.push(parsed.data);
    }
    return warnings;
  } catch {
    return [];
  }
}

export function createServerDocumentExportClient(options: ServerDocumentExportClientOptions) {
  const send = async (
    requestPath: string,
    payload: unknown,
    timeoutMs: number,
  ): Promise<RawHttpResponse> => {
    const port = options.getPort();
    let res = await postLoopback(port, requestPath, options.internalToken, payload, timeoutMs);
    if (res.statusCode === 403 && options.readFallbackToken) {
      const fallback = options.readFallbackToken();
      if (fallback) {
        res = await postLoopback(port, requestPath, fallback, payload, timeoutMs);
      }
    }
    return res;
  };

  return {
    async convertDocx(payload: ServerDocumentExportRequest): Promise<ServerDocxConversionResult> {
      try {
        const res = await send('/api/internal/export/docx', payload, CONVERSION_TIMEOUT_MS);
        if (res.statusCode !== 200) {
          return { ok: false, kind: mapServerError(res.statusCode, res.body) };
        }
        return {
          ok: true,
          bytes: res.body,
          warnings: parseWarningsHeader(res.headers[DOCUMENT_EXPORT_WARNINGS_HEADER]),
        };
      } catch {
        return { ok: false, kind: 'unavailable' };
      }
    },

    async convertPdfHtml(
      payload: ServerDocumentExportRequest,
    ): Promise<ServerPdfHtmlConversionResult> {
      try {
        const res = await send('/api/internal/export/pdf-html', payload, CONVERSION_TIMEOUT_MS);
        if (res.statusCode !== 200) {
          return { ok: false, kind: mapServerError(res.statusCode, res.body) };
        }
        const parsed = serverPdfHtmlResponseSchema.safeParse(
          JSON.parse(res.body.toString('utf8')),
        );
        if (!parsed.success) return { ok: false, kind: 'conversion-failed' };
        return { ok: true, html: parsed.data.html, warnings: parsed.data.warnings };
      } catch {
        return { ok: false, kind: 'unavailable' };
      }
    },

    async notifyPublished(targetPath: string): Promise<void> {
      try {
        await send('/api/internal/export/published', { targetPath }, NOTIFY_TIMEOUT_MS);
      } catch {
        // Best-effort refresh; published file is already durable on disk.
      }
    },
  };
}
