import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';

import type { BrowserWindow, Dialog, IpcMain } from 'electron';

import {
  DOCUMENT_EXPORT_CAPABILITY,
  DOCUMENT_EXPORT_CHANNEL,
  DOCUMENT_EXPORT_REVEAL_CHANNEL,
  documentExportRequestSchema,
  documentExportRevealRequestSchema,
  type DocumentExportFailureKind,
  type DocumentExportRequest,
  type DocumentExportResult,
  type DocumentExportRevealResult,
  type DocumentExportWarning,
  type ExportFormat,
} from '../../shared/protocols/electron/document-export.ts';
import type { ServerDocumentExportRequest } from '../../shared/protocols/http/document-export.ts';
import { authorizeSender, type SenderAuthorization } from '../project/dialog.ts';

import {
  createServerDocumentExportClient,
  type ServerDocxConversionResult,
  type ServerPdfHtmlConversionResult,
} from './client.ts';
import { printHtmlToPdf } from './pdf.ts';

export { DOCUMENT_EXPORT_CAPABILITY, createServerDocumentExportClient };
export type { ServerDocxConversionResult, ServerPdfHtmlConversionResult };

const MAX_RECEIPTS_PER_WINDOW = 16;

const DISALLOWED_MISMATCHED_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.json',
  '.csv',
  '.tsv',
  '.pdf',
  '.docx',
  '.doc',
  '.xlsx',
  '.ods',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
]);

export interface DocumentExportDependencies extends SenderAuthorization {
  dialog: Pick<Dialog, 'showSaveDialog'>;
  ipcMain: Pick<IpcMain, 'handle'>;
  folderFor(window: BrowserWindow): string | null;
  convertDocx(payload: ServerDocumentExportRequest): Promise<ServerDocxConversionResult>;
  convertPdfHtml(payload: ServerDocumentExportRequest): Promise<ServerPdfHtmlConversionResult>;
  printPdf?: typeof printHtmlToPdf;
  publish?: typeof publish;
  notifyPublished?: (targetPath: string) => Promise<void>;
  revealInFolder?: (targetPath: string) => void;
}

class DocumentExportFailure extends Error {
  constructor(readonly kind: DocumentExportFailureKind) {
    super(kind);
    this.name = 'DocumentExportFailure';
  }
}

const failed = (kind: DocumentExportFailureKind): DocumentExportResult => ({
  status: 'failed',
  kind,
});

export function suggestedExportName(name: string, format: ExportFormat): string {
  const stem = name
    .replace(/\.(md|markdown)$/iu, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_')
    .replace(/[. ]+$/u, '')
    .slice(0, 120);
  const safe =
    stem && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(stem)
      ? stem
      : 'document';
  return `${safe}.${format}`;
}

export function normalizedTarget(target: string, format: ExportFormat): string {
  if (!isAbsolute(target)) throw new DocumentExportFailure('destination-invalid');
  const expectedExt = `.${format}`;
  const lower = target.toLowerCase();
  if (lower.endsWith(expectedExt)) return target;

  const extension = extname(target).toLowerCase();
  if (!extension || !DISALLOWED_MISMATCHED_EXTENSIONS.has(extension)) {
    // Allow extensionless or version-dotted names (e.g. `Proposal v1.2`) returned
    // by save dialogs that do not automatically append the filter extension.
    return `${target}${expectedExt}`;
  }
  throw new DocumentExportFailure('destination-invalid');
}

function protectedDirectory(directory: string): boolean {
  return directory
    .split(/[/\\]/u)
    .some((part) => /^(\.git|\.hg|\.stashbase)$/iu.test(part));
}

export async function publish(target: string, bytes: Buffer): Promise<void> {
  const directory = await realpath(dirname(target));
  if (protectedDirectory(directory)) {
    throw new DocumentExportFailure('destination-protected');
  }

  const finalPath = join(directory, basename(target));
  let existingMode: number | null = null;
  try {
    const current = await lstat(finalPath);
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new DocumentExportFailure('destination-invalid');
    }
    existingMode = current.mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  // `mkdtemp` creates a private 0700 staging directory on POSIX; the staged file
  // uses normal umask-governed permissions (0o666 & ~umask, typically 0o644) or
  // preserves an overwritten file's existing permissions.
  const staging = await mkdtemp(join(directory, '.stashbase-export-'));
  try {
    const temporary = join(staging, 'document.tmp');
    await writeFile(temporary, bytes, { flag: 'wx', mode: existingMode ?? 0o666 });
    if (existingMode !== null && process.platform !== 'win32') {
      await chmod(temporary, existingMode).catch(() => {});
    }
    await rename(temporary, finalPath);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function destinationFailure(error: unknown): DocumentExportFailureKind {
  if (error instanceof DocumentExportFailure) return error.kind;
  const code = (error as NodeJS.ErrnoException).code;
  if (['EACCES', 'EBUSY', 'EDQUOT', 'ENOSPC', 'EPERM', 'EROFS'].includes(code ?? '')) {
    return 'destination-unwritable';
  }
  if (['EISDIR', 'EINVAL', 'ENAMETOOLONG', 'ENOENT', 'ENOTDIR'].includes(code ?? '')) {
    return 'destination-invalid';
  }
  return 'unavailable';
}

async function runExport(
  owner: BrowserWindow,
  request: DocumentExportRequest,
  deps: DocumentExportDependencies,
  rememberPublished: (receiptId: string, targetPath: string) => void,
): Promise<DocumentExportResult> {
  const suggestion = suggestedExportName(request.name, request.format);
  const defaultDir = request.folderPath ?? deps.folderFor(owner);

  let choice;
  try {
    choice = await deps.dialog.showSaveDialog(owner, {
      title: 'Export document',
      defaultPath: defaultDir ? join(defaultDir, suggestion) : suggestion,
      filters: [
        {
          name: request.format === 'pdf' ? 'PDF document' : 'Word document',
          extensions: [request.format],
        },
      ],
    });
  } catch {
    return failed('unavailable');
  }

  if (choice.canceled || !choice.filePath) return { status: 'cancelled' };
  if (owner.isDestroyed() || !deps.isLiveWindow(owner)) return { status: 'cancelled' };

  let target: string;
  try {
    target = normalizedTarget(choice.filePath, request.format);
  } catch (error) {
    return failed(destinationFailure(error));
  }

  const serverPayload: ServerDocumentExportRequest = {
    ...(request.folderPath ? { folderPath: request.folderPath } : {}),
    sourcePath: request.sourcePath,
    name: request.name,
    markdown: request.markdown,
  };

  let bytes: Buffer;
  let warnings: DocumentExportWarning[];

  try {
    if (request.format === 'docx') {
      const converted = await deps.convertDocx(serverPayload);
      if (!converted.ok) return failed(converted.kind);
      bytes = converted.bytes;
      warnings = converted.warnings;
    } else {
      const prepared = await deps.convertPdfHtml(serverPayload);
      if (!prepared.ok) return failed(prepared.kind);
      warnings = prepared.warnings;
      try {
        bytes = await (deps.printPdf ?? printHtmlToPdf)(prepared.html);
      } catch {
        return failed('conversion-failed');
      }
    }
  } catch {
    return failed('unavailable');
  }

  if (owner.isDestroyed() || !deps.isLiveWindow(owner)) return { status: 'cancelled' };

  try {
    await (deps.publish ?? publish)(target, bytes);
  } catch (error) {
    return failed(destinationFailure(error));
  }

  // Best-effort project-tree & derived-cache sync when the user exported into an open project.
  await deps.notifyPublished?.(target).catch(() => {});

  const receiptId = randomUUID();
  rememberPublished(receiptId, target);
  return { status: 'success', name: basename(target), receiptId, warnings };
}

export function registerDocumentExport(deps: DocumentExportDependencies): void {
  const active = new WeakMap<BrowserWindow, string>();
  const receipts = new WeakMap<BrowserWindow, Map<string, Promise<DocumentExportResult>>>();
  const publishedPaths = new WeakMap<BrowserWindow, Map<string, string>>();

  const rememberPublished = (owner: BrowserWindow, receiptId: string, targetPath: string) => {
    let paths = publishedPaths.get(owner);
    if (!paths) {
      paths = new Map();
      publishedPaths.set(owner, paths);
    }
    paths.set(receiptId, targetPath);
    while (paths.size > MAX_RECEIPTS_PER_WINDOW) {
      const oldest = paths.keys().next().value;
      if (oldest) paths.delete(oldest);
      else break;
    }
  };

  deps.ipcMain.handle(
    DOCUMENT_EXPORT_CHANNEL,
    async (event, raw): Promise<DocumentExportResult> => {
      const owner = authorizeSender(event, deps, DOCUMENT_EXPORT_CAPABILITY);
      if (!owner) return failed('unauthorized');

      const parsed = documentExportRequestSchema.safeParse(raw);
      if (!parsed.success) return failed('invalid-request');

      let windowReceipts = receipts.get(owner);
      if (!windowReceipts) {
        windowReceipts = new Map();
        receipts.set(owner, windowReceipts);
      }
      const prior = windowReceipts.get(parsed.data.operationId);
      if (prior) return prior;
      if (active.has(owner)) return failed('busy');

      active.set(owner, parsed.data.operationId);
      const flight = runExport(owner, parsed.data, deps, (receiptId, targetPath) =>
        rememberPublished(owner, receiptId, targetPath),
      ).finally(() => {
        if (active.get(owner) === parsed.data.operationId) active.delete(owner);
      });
      windowReceipts.set(parsed.data.operationId, flight);
      while (windowReceipts.size > MAX_RECEIPTS_PER_WINDOW) {
        const oldest = windowReceipts.keys().next().value;
        if (oldest) windowReceipts.delete(oldest);
        else break;
      }
      return flight;
    },
  );

  deps.ipcMain.handle(
    DOCUMENT_EXPORT_REVEAL_CHANNEL,
    async (event, raw): Promise<DocumentExportRevealResult> => {
      const owner = authorizeSender(event, deps, DOCUMENT_EXPORT_CAPABILITY);
      if (!owner) return { ok: false };

      const parsed = documentExportRevealRequestSchema.safeParse(raw);
      if (!parsed.success) return { ok: false };

      const targetPath = publishedPaths.get(owner)?.get(parsed.data.receiptId);
      if (!targetPath || !deps.revealInFolder) return { ok: false };

      try {
        deps.revealInFolder(targetPath);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    },
  );
}
