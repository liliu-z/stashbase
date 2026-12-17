import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { lstat, mkdtemp, realpath, rename, rm, writeFile } from "node:fs/promises";

import type { BrowserWindow, Dialog, IpcMain } from "electron";

import {
  authorizeSender,
  type SenderAuthorization,
} from "../project/dialog.ts";
import {
  DOCUMENT_EXPORT_CAPABILITY,
  DOCUMENT_EXPORT_CHANNEL,
  documentExportRequestSchema,
  type DocumentExportFailureKind,
  type DocumentExportRequest,
  type DocumentExportResult,
} from "../../shared/protocols/electron/document-export.ts";
import { parseMarkdown } from "../../shared/markdown-export.ts";
import { generateDocx } from "./docx.ts";
import {
  DocumentExportImageError,
  prepareImages,
} from "./images.ts";
import { generatePdf } from "./pdf.ts";

export { DOCUMENT_EXPORT_CAPABILITY };

const MAX_RECEIPTS_PER_WINDOW = 16;

interface Dependencies extends SenderAuthorization {
  dialog: Pick<Dialog, "showSaveDialog">;
  ipcMain: Pick<IpcMain, "handle">;
  folderFor(window: BrowserWindow): string | null;
  generateDocx?: typeof generateDocx;
  generatePdf?: typeof generatePdf;
  publish?: typeof publish;
}

class DocumentExportFailure extends Error {
  constructor(readonly kind: DocumentExportFailureKind) {
    super(kind);
    this.name = "DocumentExportFailure";
  }
}

const failed = (kind: DocumentExportFailureKind): DocumentExportResult => ({
  status: "failed",
  kind,
});

export function suggestedExportName(name: string, format: string): string {
  const stem = name
    .replace(/\.(md|markdown)$/iu, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_")
    .replace(/[. ]+$/u, "")
    .slice(0, 120);
  const safe =
    stem && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(stem)
      ? stem
      : "document";
  return `${safe}.${format}`;
}

function normalizedTarget(target: string, format: string): string {
  if (!isAbsolute(target)) throw new DocumentExportFailure("destination-invalid");
  const extension = extname(target);
  if (!extension) return `${target}.${format}`;
  if (extension.toLowerCase() !== `.${format}`) {
    throw new DocumentExportFailure("destination-invalid");
  }
  return target;
}

function protectedDirectory(directory: string): boolean {
  return directory
    .split(/[/\\]/u)
    .some((part) => /^(\.git|\.stashbase)$/iu.test(part));
}

export async function publish(target: string, bytes: Buffer): Promise<void> {
  const directory = await realpath(dirname(target));
  if (protectedDirectory(directory)) {
    throw new DocumentExportFailure("destination-protected");
  }

  const finalPath = join(directory, basename(target));
  try {
    const current = await lstat(finalPath);
    if (!current.isFile() || current.isSymbolicLink()) {
      throw new DocumentExportFailure("destination-invalid");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const staging = await mkdtemp(join(directory, ".stashbase-export-"));
  try {
    const temporary = join(staging, "document.tmp");
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
    await rename(temporary, finalPath);
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

function destinationFailure(error: unknown): DocumentExportFailureKind {
  if (error instanceof DocumentExportFailure) return error.kind;
  const code = (error as NodeJS.ErrnoException).code;
  if (["EACCES", "EDQUOT", "ENOSPC", "EPERM", "EROFS"].includes(code ?? "")) {
    return "destination-unwritable";
  }
  if (["EISDIR", "EINVAL", "ENAMETOOLONG", "ENOENT", "ENOTDIR"].includes(code ?? "")) {
    return "destination-invalid";
  }
  return "unavailable";
}

async function runExport(
  owner: BrowserWindow,
  request: DocumentExportRequest,
  deps: Dependencies,
): Promise<DocumentExportResult> {
  const suggestion = suggestedExportName(request.name, request.format);
  const folder = deps.folderFor(owner);
  let choice;
  try {
    choice = await deps.dialog.showSaveDialog(owner, {
      title: "Export document",
      defaultPath: folder ? join(folder, suggestion) : suggestion,
      filters: [
        {
          name: request.format === "pdf" ? "PDF document" : "Word document",
          extensions: [request.format],
        },
      ],
    });
  } catch {
    return failed("unavailable");
  }

  if (choice.canceled || !choice.filePath) return { status: "cancelled" };
  if (owner.isDestroyed() || !deps.isLiveWindow(owner)) return { status: "cancelled" };

  let target: string;
  try {
    target = normalizedTarget(choice.filePath, request.format);
  } catch (error) {
    return failed(destinationFailure(error));
  }

  let root;
  try {
    root = parseMarkdown(request.markdown);
  } catch (error) {
    return failed(
      error instanceof Error && error.message.includes("too complex")
        ? "too-complex"
        : "invalid-request",
    );
  }

  let images;
  try {
    images = prepareImages(root, request.images);
  } catch (error) {
    return failed(
      error instanceof DocumentExportImageError ? error.kind : "image-invalid",
    );
  }

  let bytes: Buffer;
  try {
    bytes =
      request.format === "docx"
        ? await (deps.generateDocx ?? generateDocx)(root, images)
        : await (deps.generatePdf ?? generatePdf)(root, images, request.operationId);
  } catch {
    return failed("conversion-failed");
  }

  if (owner.isDestroyed() || !deps.isLiveWindow(owner)) return { status: "cancelled" };

  try {
    await (deps.publish ?? publish)(target, bytes);
  } catch (error) {
    return failed(destinationFailure(error));
  }

  return { status: "success", name: basename(target) };
}

export function registerDocumentExport(deps: Dependencies): void {
  const active = new WeakMap<BrowserWindow, string>();
  const receipts = new WeakMap<BrowserWindow, Map<string, Promise<DocumentExportResult>>>();

  deps.ipcMain.handle(
    DOCUMENT_EXPORT_CHANNEL,
    async (event, raw): Promise<DocumentExportResult> => {
      const owner = authorizeSender(event, deps, DOCUMENT_EXPORT_CAPABILITY);
      if (!owner) return failed("unauthorized");

      const parsed = documentExportRequestSchema.safeParse(raw);
      if (!parsed.success) return failed("invalid-request");

      let windowReceipts = receipts.get(owner);
      if (!windowReceipts) {
        windowReceipts = new Map();
        receipts.set(owner, windowReceipts);
      }
      const prior = windowReceipts.get(parsed.data.operationId);
      if (prior) return prior;
      if (active.has(owner)) return failed("busy");

      active.set(owner, parsed.data.operationId);
      const flight = runExport(owner, parsed.data, deps).finally(() => {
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
}
