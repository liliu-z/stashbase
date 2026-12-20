/**
 * Internal document-export routes called exclusively by Electron main over
 * local HTTP using the process-private main token.
 */
import express from 'express';

import {
  DOCUMENT_EXPORT_WARNINGS_HEADER,
  serverDocumentExportRequestSchema,
  serverExportPublishedRequestSchema,
  serverPdfHtmlResponseSchema,
} from '../../shared/protocols/http/document-export.ts';
import { EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER } from '../../shared/protocols/http/external-files.ts';
import {
  MarkdownExportComplexityError,
  exportMarkdownToDocx,
  exportMarkdownToPdfHtml,
  notifyExportPublished,
} from '../export/index.ts';
import { logger } from '../log.ts';
import { processPrivateTokenMatches } from '../process-private-token.ts';

const log = logger('export');

export interface DocumentExportRouteOptions {
  internalToken: string;
}

export function mountDocumentExportRoutes(
  app: express.Express,
  options: DocumentExportRouteOptions,
): void {
  const requireInternal = (req: express.Request, res: express.Response): boolean => {
    if (!processPrivateTokenMatches(req.header(EXTERNAL_FILE_REGISTRATION_TOKEN_HEADER), options.internalToken)) {
      res.status(403).json({ error: 'forbidden', code: 'FORBIDDEN' });
      return false;
    }
    return true;
  };

  app.post('/api/internal/export/docx', async (req, res) => {
    if (!requireInternal(req, res)) return;
    const parsed = serverDocumentExportRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid export request', code: 'INVALID_REQUEST' });
    }
    try {
      const { bytes, warnings } = await exportMarkdownToDocx(parsed.data);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      );
      res.setHeader(
        DOCUMENT_EXPORT_WARNINGS_HEADER,
        Buffer.from(JSON.stringify(warnings), 'utf8').toString('base64url'),
      );
      res.send(bytes);
    } catch (err: unknown) {
      if (err instanceof MarkdownExportComplexityError) {
        return res.status(422).json({ error: err.message, code: 'TOO_COMPLEX' });
      }
      log.error('docx export failed', err);
      res.status(500).json({ error: 'docx conversion failed', code: 'CONVERSION_FAILED' });
    }
  });

  app.post('/api/internal/export/pdf-html', async (req, res) => {
    if (!requireInternal(req, res)) return;
    const parsed = serverDocumentExportRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid export request', code: 'INVALID_REQUEST' });
    }
    try {
      const result = await exportMarkdownToPdfHtml(parsed.data);
      res.json(serverPdfHtmlResponseSchema.parse(result));
    } catch (err: unknown) {
      if (err instanceof MarkdownExportComplexityError) {
        return res.status(422).json({ error: err.message, code: 'TOO_COMPLEX' });
      }
      log.error('pdf-html export failed', err);
      res.status(500).json({ error: 'pdf html generation failed', code: 'CONVERSION_FAILED' });
    }
  });

  app.post('/api/internal/export/published', async (req, res) => {
    if (!requireInternal(req, res)) return;
    const parsed = serverExportPublishedRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'invalid request', code: 'INVALID_REQUEST' });
    }
    try {
      const result = await notifyExportPublished(parsed.data.targetPath);
      res.json({ ok: true, ...result });
    } catch (err: unknown) {
      log.warn('export publish notification failed', err);
      res.status(500).json({ error: 'notify failed' });
    }
  });
}
