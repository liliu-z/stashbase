import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { attachmentImageContentType } from '../shared/file-formats.ts';
import type { ProjectReadWindow } from '../shared/project-files.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { readTextSnapshotAsync } from './text-file-transaction.ts';
import path from 'node:path';
import { derivedBatchesFor, derivedNoteFor } from './derived-store.ts';
import { extractDocxInWorker } from './docx.ts';
import { extractPdfTextInWorker } from './pdf.ts';
import { filesystemPath } from './filesystem-path.ts';
import { runWithFolderRoot } from './folder.ts';
import { detectFormat, detectViewerFormat, isKnownBinaryFile, isOnDemandDerivedSource } from './format.ts';
import {
  fileAbsoluteStatVersionAsync,
  fileStatVersionAsync,
  pathExistsAsync,
  readFileBytesBoundedAsync,
  readUtf8FileBoundedAsync,
} from './active-file-operations.ts';
import {
  currentPreparedTextPathAsync,
  ensurePreparedOnDemand,
  preparedTextCandidatePath,
  requestPreparedOnDemand,
} from './conversion-dispatch.ts';
import {
  isActiveDerivedAtBudget,
  isConversionPending,
  isConversionTextUnavailable,
  isPreparationDiskFull,
} from './conversion.ts';
import { stoppedConversion } from './conversion-status.ts';
import { isCloudPlaceholderName } from './indexable.ts';
import { pptxAgentText, pptxFilePreviewFromPath } from './pptx-preview.ts';
import { isSpreadsheetFile, spreadsheetAgentText, spreadsheetFilePreview, spreadsheetPage } from './spreadsheet-preview.ts';
import {
  normalizeProjectFilePath,
  resolveProjectAbs,
  routeError,
  type AgentContextFile,
} from './project-file-access.ts';
import {
  confirmSensitiveProjectRead,
  currentAgentProjectFolder,
  projectFileOperationOrigin,
} from './project-request-scope.ts';
import { classifyPreparedTextGap } from './preparation-diagnostics.ts';
import { telemetry } from './telemetry.ts';
import { decodeReadableTextBytes } from './text-decoding.ts';
import {
  resolveUploadedAttachmentForFolder,
  verifyAttachmentDigest,
  type UploadedAttachmentMatch,
} from './transient-attachments.ts';
import type { TelemetryEvent } from '../shared/protocols/http/telemetry.ts';

export interface ProjectFileRead {
  path: string;
  format: string;
  content: string;
  version?: string;
  sourceFormat?: string;
  derived?: boolean;
  /** Present for a Markdown line window or an explicit worksheet range. */
  partial?: true;
  totalLines?: number;
  /** Offset to pass back for the next window; absent once the window ends the file. */
  nextOffset?: number;
  /** A legacy text encoding the content was decoded from; such files stay read-only. */
  encoding?: string;
  readOnly?: true;
}

export async function agentContextFile(rawPath: unknown): Promise<AgentContextFile> {
  const target = await normalizeProjectFilePath(rawPath);
  const folderName = path.basename(target.folderRoot);
  return runWithFolderRoot(target.folderRoot, async () => {
    const sourceFormat = detectViewerFormat(target.folderRel) ?? 'generic';
    if (!(await pathExistsAsync(target.folderRel))) throw routeError('not found', 404, 'FILE_NOT_FOUND');

    if (target.folderRel.split('/').some(isCloudPlaceholderName)) {
      return {
        path: target.abs,
        folder: folderName,
        sourcePath: target.folderRel,
        kind: 'direct',
        sourceFormat,
        available: false,
        reason: 'This file is a cloud placeholder and has not been downloaded to this computer yet.',
      };
    }

    if (sourceFormat === 'audio' && isOnDemandDerivedSource(target.folderRel)) {
      if (await currentPreparedTextPathAsync(target.abs)) {
        return {
          path: target.abs,
          folder: folderName,
          sourcePath: target.folderRel,
          kind: 'derived',
          sourceFormat,
          available: true,
          reason: 'Use read_file with the source path for the current transcript; use the original only when raw audio detail is needed.',
        };
      }
      return {
        path: target.abs,
        folder: folderName,
        sourcePath: target.folderRel,
        kind: 'direct',
        sourceFormat,
        available: true,
        reason: 'This recording has not been transcribed yet. The runtime reads this source directly using its available native tools.',
      };
    }

    if (sourceFormat !== 'pdf' && sourceFormat !== 'docx') {
      return {
        path: target.abs,
        folder: folderName,
        sourcePath: target.folderRel,
        kind: 'direct',
        sourceFormat,
        available: true,
        reason: sourceFormat === 'image'
          ? 'Images are read directly as the source image using native tools.'
          : sourceFormat === 'pptx'
            ? 'Use read_file with the source path for extracted slide Markdown and speaker notes; use the original only when raw visual detail is needed.'
            : sourceFormat === 'generic' || sourceFormat === 'audio'
              ? 'The runtime reads this source directly using its available native tools.'
              : 'Structured text files are the readable source.',
      };
    }

    if (!await currentPreparedTextPathAsync(target.abs)) {
      const derivedCandidate = preparedTextCandidatePath(target.abs, target.folderRel);
      const derivedExists = Boolean(derivedCandidate && await fileAbsoluteStatVersionAsync(derivedCandidate));
      const { enqueued } = observePreparedTextUnavailable({
        surface: 'agent_context',
        sourceAbs: target.abs,
        folderRoot: target.folderRoot,
        sourceFormat,
        derivedExists,
        enqueueOnDemand: true,
      });
      return {
        path: target.abs,
        folder: folderName,
        sourcePath: target.folderRel,
        kind: 'direct',
        sourceFormat,
        available: false,
        reason: preparedTextUnavailable(target.abs, sourceFormat, enqueued).message,
      };
    }

    return {
      path: target.abs,
      folder: folderName,
      sourcePath: target.folderRel,
      kind: 'derived',
      sourceFormat,
      available: true,
      reason: 'Use read_file with the source path for current prepared text; use the original only when raw visual or binary detail is needed.',
    };
  });
}

export async function readProjectFile(
  rawPath: unknown,
  range?: ProjectReadWindow,
  signal?: AbortSignal,
): Promise<ProjectFileRead> {
  signal?.throwIfAborted();
  const page = range?.sheet != null && range.range != null ? spreadsheetPage(range.sheet, range.range) : undefined;
  const read = await readWholeProjectFile(rawPath, page, signal);
  if (!page) return applyLineRange(read, range);
  const { version: _version, ...partial } = read;
  return { ...partial, partial: true, readOnly: true };
}

/** Narrow an already-read file to a 1-based line window. Reading stays whole-file
 * and bounded by MAX_TEXT_READ_BYTES; this only bounds what the caller receives.
 * Because the slice happens after that bounded read, a source above the ceiling
 * stays unreadable in every window. Serving those would mean streaming the window
 * off disk, which costs TXT its whole-file UTF-8 validation. */
export function applyLineRange(
  read: ProjectFileRead,
  range?: ProjectReadWindow,
): ProjectFileRead {
  if (range == null) return read;
  const offset = Math.max(1, Math.trunc(range?.offset ?? 1));
  const limit = range?.limit == null ? null : Math.max(0, Math.trunc(range.limit));

  // Match LF, CRLF, and standalone CR identically to retrieval/grep.ts while
  // preserving each line's original terminator. Search for terminators only: a
  // pattern that also matches the text rescans a long unterminated last line
  // from every character.
  const lines: string[] = [];
  let lineStart = 0;
  for (const terminator of read.content.matchAll(/\r\n|\n|\r/g)) {
    const lineEnd = terminator.index + terminator[0].length;
    lines.push(read.content.slice(lineStart, lineEnd));
    lineStart = lineEnd;
  }
  if (lineStart < read.content.length || lines.length === 0) lines.push(read.content.slice(lineStart));
  const totalLines = lines.length;

  const start = Math.min(offset - 1, totalLines);
  const end = limit == null ? totalLines : Math.min(start + limit, totalLines);
  const content = lines.slice(start, end).join('');

  // A window must never be mistaken for the whole file: without the version
  // token it cannot be laundered into an optimistic full-file overwrite.
  const { version: _version, ...rest } = read;
  return {
    ...rest,
    content,
    partial: true,
    totalLines,
    ...(end < totalLines ? { nextOffset: end + 1 } : {}),
  };
}

async function readWholeProjectFile(rawPath: unknown, page?: ReturnType<typeof spreadsheetPage>, signal?: AbortSignal): Promise<ProjectFileRead> {
  const requestedAbs = resolveProjectAbs(rawPath);
  const agentFolder = currentAgentProjectFolder();
  if (agentFolder) {
    const attachment = resolveUploadedAttachmentForFolder(requestedAbs, agentFolder);
    if (attachment) {
      return readTransientAttachmentFile(requestedAbs, attachment, page, signal);
    }
  }
  const target = await normalizeProjectFilePath(rawPath);
  await confirmSensitiveProjectRead(target.abs);
  if (page && !isSpreadsheetFile(target.folderRel)) throw routeError('A1 ranges require an XLSX or ODS workbook.', 400);
  return runWithFolderRoot(target.folderRoot, async () => {
    const format = detectFormat(target.folderRel);
    if (!format) {
      const viewerFormat = detectViewerFormat(target.folderRel);
      if (viewerFormat === 'pdf') {
        return readSourceDerivedFile(target.abs, target.folderRoot, target.folderRel, 'pdf', signal);
      }
      if (viewerFormat === 'docx') {
        return readSourceDerivedFile(target.abs, target.folderRoot, target.folderRel, 'docx', signal);
      }
      if (viewerFormat === 'audio' && isOnDemandDerivedSource(target.folderRel)) {
        return readOnDemandTranscriptFile(target.abs, target.folderRel, signal);
      }
      if (viewerFormat === 'pptx') {
        return readPptxFile(target.abs, target.folderRel, signal);
      }
      if (viewerFormat === 'image') {
        throw routeError(`read_file returns text only; read this image directly at ${target.abs} with native tools if supported.`, 415, 'UNSUPPORTED_FORMAT');
      }
      if (isSpreadsheetFile(target.folderRel)) return readSpreadsheetFile(target.abs, target.folderRel, page, signal);
      if (/\.ppt$/iu.test(target.folderRel)) {
        throw routeError(`read_file does not extract legacy PowerPoint (.ppt) files; read the original file directly at ${target.abs} with native tools if supported.`, 415, 'UNSUPPORTED_FORMAT');
      }
      if (isKnownBinaryFile(target.folderRel)) {
        throw routeError(`read_file returns text only; read this binary file directly at ${target.abs} with native tools if supported.`, 415, 'UNSUPPORTED_FORMAT');
      }
      if (/\.doc$/iu.test(target.folderRel)) {
        throw routeError(`read_file does not extract legacy Word (.doc) files; read the original file directly at ${target.abs} with native tools if supported.`, 415, 'UNSUPPORTED_FORMAT');
      }
    }
    const snapshot = await readTextSnapshotAsync(target.folderRel, 'read_only_source');
    if (snapshot == null) throw routeError('not found', 404, 'FILE_NOT_FOUND');
    return {
      path: target.abs,
      format: format ?? 'txt',
      content: snapshot.content,
      ...(snapshot.encoding
        ? { encoding: snapshot.encoding, readOnly: true as const }
        : { version: snapshot.version }),
    };
  });
}

/** The workbook through the same parse the preview uses, as Markdown with
 *  sheet names, column letters and row numbers. The source stays untouched. */
async function readSpreadsheetFile(sourceAbs: string, folderRel: string, page?: ReturnType<typeof spreadsheetPage>, signal?: AbortSignal): Promise<ProjectFileRead> {
  if (!(await pathExistsAsync(folderRel))) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  const preview = await spreadsheetFilePreview(await readFileBytesBoundedAsync(sourceAbs), folderRel, signal, page);
  if (preview.kind !== 'spreadsheet') {
    const detail = preview.kind === 'invalid-spreadsheet' && preview.message ? preview.message : 'This workbook could not be read.';
    if (page) throw routeError(detail, 422, 'UNSUPPORTED_FORMAT');
    throw routeError(`${detail} Read the original file directly at ${sourceAbs} with native tools if supported.`, 422, 'UNSUPPORTED_FORMAT');
  }
  const sourceFormat = /\.ods$/i.test(folderRel) ? 'ods' : 'xlsx';
  return {
    path: sourceAbs,
    format: `${sourceFormat}-derived-md`,
    sourceFormat,
    derived: true,
    content: spreadsheetAgentText(path.basename(sourceAbs), preview.workbook),
    version: preview.version,
  };
}

/** Extract slide text, tables, and speaker notes from a `.pptx` deck as
 *  deterministic Markdown using the same on-demand worker as Documents. */
async function readPptxFile(sourceAbs: string, folderRel: string, signal?: AbortSignal): Promise<ProjectFileRead> {
  if (!(await pathExistsAsync(folderRel))) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  const version = (await fileStatVersionAsync(folderRel)) ?? undefined;
  const preview = await pptxFilePreviewFromPath(sourceAbs, folderRel, signal, version);
  if (preview.kind !== 'pptx') {
    const detail = preview.kind === 'invalid-pptx' && preview.message
      ? preview.message
      : preview.kind === 'too-large'
        ? 'This presentation is too large to extract.'
        : 'This presentation could not be read.';
    throw routeError(`${detail} Read the original file directly at ${sourceAbs} with native tools if supported.`, 422, 'UNSUPPORTED_FORMAT');
  }
  return {
    path: sourceAbs,
    format: 'pptx-derived-md',
    sourceFormat: 'pptx',
    derived: true,
    content: pptxAgentText(path.basename(sourceAbs), preview.presentation),
    version: preview.version,
  };
}

/** Read a live transient chat attachment belonging to the active agent's bound
 *  project (read-only). Extracts PDF text layers, PPTX, DOCX, XLSX, and ODS on
 *  demand without importing into the project or writing AppData preparation state. */
async function readTransientAttachmentFile(
  requestedAbs: string,
  attachment: UploadedAttachmentMatch,
  page?: ReturnType<typeof spreadsheetPage>,
  signal?: AbortSignal,
): Promise<ProjectFileRead> {
  signal?.throwIfAborted();
  const basename = path.basename(attachment.safePath);
  if (page && !isSpreadsheetFile(basename)) {
    throw routeError('A1 ranges require an XLSX or ODS workbook.', 400);
  }

  const readVerifiedBytes = async (maxBytes?: number): Promise<Buffer> => {
    const bytes = await readFileBytesBoundedAsync(attachment.safePath, maxBytes);
    signal?.throwIfAborted();
    if (createHash('sha256').update(bytes).digest('hex') !== attachment.digest) {
      throw routeError('Attachment changed. Reattach it before sending.', 409, 'ATTACHMENT_CHANGED');
    }
    return bytes;
  };

  const format = detectFormat(basename);
  if (!format) {
    const viewerFormat = detectViewerFormat(basename);
    if (viewerFormat === 'pdf') {
      const bytes = await readVerifiedBytes(READ_FILE_WAIT_MAX_BYTES.pdf);
      let result: { markdown: string; hasText: boolean; pageCount: number };
      try {
        result = await extractPdfTextInWorker(attachment.safePath, undefined, signal, {
          bytes,
          inactivityTimeoutMs: TRANSIENT_PDF_TIMEOUT_MS,
          totalTimeoutMs: TRANSIENT_PDF_TIMEOUT_MS,
        });
        signal?.throwIfAborted();
      } catch (error: unknown) {
        if (signal?.aborted) throw error;
        const rawDetail = error instanceof Error && error.message
          ? error.message.replace(/^pdf_extract \(js fallback\):\s*/u, '').trim()
          : '';
        const detail = rawDetail || 'This PDF could not be read.';
        throw routeError(
          `${detail} Read the original file directly at ${requestedAbs} with native tools if supported.`,
          422,
          'UNSUPPORTED_FORMAT',
        );
      }
      if (!result.hasText || !result.markdown.trim()) {
        throw routeError(
          `This transient PDF has no embedded text layer (it may be scanned); read this PDF directly at ${requestedAbs} with native tools if supported, or import it into your project for OCR.`,
          422,
          'UNSUPPORTED_FORMAT',
        );
      }
      return {
        path: requestedAbs,
        format: 'pdf-derived-md',
        sourceFormat: 'pdf',
        derived: true,
        readOnly: true,
        content: result.markdown,
      };
    }
    if (viewerFormat === 'docx') {
      const bytes = await readVerifiedBytes(READ_FILE_WAIT_MAX_BYTES.docx);
      try {
        const result = await extractDocxInWorker(bytes, signal);
        signal?.throwIfAborted();
        return {
          path: requestedAbs,
          format: 'docx-derived-md',
          sourceFormat: 'docx',
          derived: true,
          readOnly: true,
          content: result.markdown,
        };
      } catch (error: unknown) {
        if (signal?.aborted) throw error;
        const detail = error instanceof Error && error.message ? error.message : 'This document could not be read.';
        throw routeError(
          `${detail} Read the original file directly at ${requestedAbs} with native tools if supported.`,
          422,
          'UNSUPPORTED_FORMAT',
        );
      }
    }
    if (viewerFormat === 'pptx') {
      const intact = await verifyAttachmentDigest(attachment.safePath, attachment.digest, signal);
      if (!intact) throw routeError('Attachment changed. Reattach it before sending.', 409, 'ATTACHMENT_CHANGED');
      const preview = await pptxFilePreviewFromPath(
        attachment.safePath,
        basename,
        signal,
        `sha256:${attachment.digest}`,
      );
      if (preview.kind !== 'pptx') {
        const detail = preview.kind === 'invalid-pptx' && preview.message
          ? preview.message
          : preview.kind === 'too-large'
            ? 'This presentation is too large to extract.'
            : 'This presentation could not be read.';
        throw routeError(
          `${detail} Read the original file directly at ${requestedAbs} with native tools if supported.`,
          422,
          'UNSUPPORTED_FORMAT',
        );
      }
      return {
        path: requestedAbs,
        format: 'pptx-derived-md',
        sourceFormat: 'pptx',
        derived: true,
        readOnly: true,
        content: pptxAgentText(basename, preview.presentation),
      };
    }
    if (viewerFormat === 'image' || attachmentImageContentType(basename)) {
      throw routeError(
        `read_file returns text only; read this image directly at ${requestedAbs} with native tools if supported.`,
        415,
        'UNSUPPORTED_FORMAT',
      );
    }
    if (isSpreadsheetFile(basename)) {
      const bytes = await readVerifiedBytes();
      const preview = await spreadsheetFilePreview(bytes, basename, signal, page);
      if (preview.kind !== 'spreadsheet') {
        const detail = preview.kind === 'invalid-spreadsheet' && preview.message
          ? preview.message
          : 'This workbook could not be read.';
        if (page) throw routeError(detail, 422, 'UNSUPPORTED_FORMAT');
        throw routeError(
          `${detail} Read the original file directly at ${requestedAbs} with native tools if supported.`,
          422,
          'UNSUPPORTED_FORMAT',
        );
      }
      const sourceFormat = /\.ods$/i.test(basename) ? 'ods' : 'xlsx';
      return {
        path: requestedAbs,
        format: `${sourceFormat}-derived-md`,
        sourceFormat,
        derived: true,
        readOnly: true,
        content: spreadsheetAgentText(basename, preview.workbook),
      };
    }
    if (/\.ppt$/iu.test(basename)) {
      throw routeError(
        `read_file does not extract legacy PowerPoint (.ppt) files; read the original file directly at ${requestedAbs} with native tools if supported.`,
        415,
        'UNSUPPORTED_FORMAT',
      );
    }
    if (isKnownBinaryFile(basename)) {
      throw routeError(
        `read_file returns text only; read this binary file directly at ${requestedAbs} with native tools if supported.`,
        415,
        'UNSUPPORTED_FORMAT',
      );
    }
    if (/\.doc$/iu.test(basename)) {
      throw routeError(
        `read_file does not extract legacy Word (.doc) files; read the original file directly at ${requestedAbs} with native tools if supported.`,
        415,
        'UNSUPPORTED_FORMAT',
      );
    }
  }

  const bytes = await readVerifiedBytes();
  const decoded = decodeReadableTextBytes(basename, bytes);
  return {
    path: requestedAbs,
    format: format ?? 'txt',
    content: decoded.content,
    ...(decoded.encoding ? { encoding: decoded.encoding } : {}),
    readOnly: true,
  };
}

type UnavailableEvent = Extract<TelemetryEvent, { event: 'prepared_text_unavailable' }>;

/** Classify why prepared text is missing, optionally enqueue on-demand
 *  preparation without blocking the caller, and emit structured telemetry so
 *  native-read fallbacks stay observable. */
function observePreparedTextUnavailable(input: {
  surface: UnavailableEvent['surface'];
  sourceAbs: string;
  folderRoot: string;
  sourceFormat: 'pdf' | 'docx';
  derivedExists?: boolean;
  enqueueOnDemand?: boolean;
  origin?: UnavailableEvent['origin'];
  runtime?: UnavailableEvent['runtime'];
}): { enqueued: boolean } {
  const stopped = stoppedConversion(input.sourceAbs);
  const gap = classifyPreparedTextGap({
    sourceAbs: input.sourceAbs,
    folderRoot: input.folderRoot,
    isConversionPending: isConversionPending(input.sourceAbs),
    stopped,
    diskFull: isPreparationDiskFull(),
    activeDerivedAtBudget: isActiveDerivedAtBudget(),
    derivedExists: input.derivedExists,
  });
  const enqueued = input.enqueueOnDemand === true
    ? ensurePreparedOnDemand(input.sourceAbs, input.sourceAbs)
    : false;
  const ambient = input.origin ? { origin: input.origin, ...(input.runtime ? { runtime: input.runtime } : {}) } : projectFileOperationOrigin();
  telemetry.capture({
    event: 'prepared_text_unavailable',
    surface: input.surface,
    format: input.sourceFormat,
    reason: gap.reason,
    ...(gap.failureKind ? { failure_kind: gap.failureKind } : {}),
    origin: ambient.origin,
    ...(ambient.runtime ? { runtime: ambient.runtime } : {}),
    folder_path: filesystemPath.absolute(input.folderRoot),
    file_path: filesystemPath.absolute(input.sourceAbs),
    enqueued_on_demand: enqueued,
  });
  return { enqueued };
}

/** Pure read-only check for whether a project source already has current
 *  prepared Markdown on disk, without queueing background preparation. */
export async function hasReadyPreparedTextForNativeRead(sourceAbs: string): Promise<boolean> {
  return Boolean(await currentPreparedTextPathAsync(sourceAbs));
}

/** Check whether a prepared Markdown file is currently ready for a native Read
 *  redirect; when not ready, records structured telemetry and queues on-demand
 *  preparation without leaking preparation internals into Chat runtimes. */
export async function hasPreparedTextForNativeRead(input: {
  sourceAbs: string;
  folderRoot: string;
  folderRel: string;
  sourceFormat: 'pdf' | 'docx' | 'audio';
  runtime: NonNullable<UnavailableEvent['runtime']>;
}): Promise<boolean> {
  if (await currentPreparedTextPathAsync(input.sourceAbs)) return true;
  if (input.sourceFormat === 'audio') return false;
  const derivedPath = preparedTextCandidatePath(input.sourceAbs, input.folderRel);
  observePreparedTextUnavailable({
    surface: 'native_redirect',
    sourceAbs: input.sourceAbs,
    folderRoot: input.folderRoot,
    sourceFormat: input.sourceFormat,
    derivedExists: Boolean(derivedPath && fs.existsSync(derivedPath)),
    enqueueOnDemand: true,
    origin: 'agent',
    runtime: input.runtime,
  });
  return false;
}

/** Tells the agent whether the scheduler is doing work it can wait for. */
function preparedTextUnavailable(sourceAbs: string, sourceFormat: 'pdf' | 'docx', enqueuedNow = false): Error {
  const kind = sourceFormat.toUpperCase();
  const stopped = stoppedConversion(sourceAbs);
  if (stopped?.status !== 'cancelled' && (enqueuedNow || isConversionPending(sourceAbs))) {
    if (sourceFormat === 'docx') {
      return routeError(
        `Prepared text for this ${kind} is still being prepared; on-demand extraction is queued, so wait briefly and retry read_file instead of reading the raw binary DOCX directly (do not bulk-poll large numbers of pending files).`,
        409,
        'CONVERSION_NOT_READY',
      );
    }
    return routeError(
      `Prepared text for this ${kind} is still being prepared; on-demand extraction is queued, so for a small number of specific files you can retry read_file shortly, or read the original file directly at ${sourceAbs} with native tools if supported only when immediate inspection of this single file is essential—do not bulk-read multiple pending files with native tools.`,
      409,
      'CONVERSION_NOT_READY',
    );
  }
  if (!stopped) {
    if (sourceFormat === 'docx') {
      return routeError(
        `Prepared text for this ${kind} is not ready; retry read_file to trigger on-demand extraction instead of reading the raw binary DOCX directly.`,
        409,
        'CONVERSION_NOT_READY',
      );
    }
    return routeError(
      `Prepared text for this ${kind} is not ready; read the original file directly at ${sourceAbs} with native tools if supported.`,
      409,
      'CONVERSION_NOT_READY',
    );
  }
  const reason = stopped.status === 'cancelled'
    ? 'preparation was cancelled'
    : publicPreparationReason(sourceAbs, stopped.lastError);
  return routeError(
    `Prepared text could not be extracted from this ${kind} (${reason}); read the original file directly at ${sourceAbs} with native tools if supported.`,
    409,
    'CONVERSION_FAILED',
  );
}

function publicPreparationReason(sourceAbs: string, lastError?: string): string {
  let reason = lastError?.split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('at ')).at(-1);
  if (!reason) return 'extraction failed';
  const artifacts = [
    derivedBatchesFor(sourceAbs),
    derivedNoteFor(sourceAbs),
  ];
  const paths = new Set([...artifacts, ...artifacts.map((artifact) => path.dirname(artifact))]);
  for (const location of paths) {
    const native = path.normalize(location);
    // Python OSError renders paths using repr(), including escaped Windows
    // separators. The host may also spell the same path with forward slashes.
    reason = reason.replaceAll(native.replaceAll('\\', '\\\\'), 'preparation output')
      .replaceAll(native, 'preparation output')
      .replaceAll(filesystemPath.absolute(location), 'preparation output');
  }
  return reason.slice(0, 160).replace(/\.$/, '');
}

/** Size ceiling and wait ceiling for fast on-demand `read_file` preparation.
 *  Files within this size bound wait briefly for interactive extraction before
 *  falling back to 409 `CONVERSION_NOT_READY`; larger files return immediately
 *  while keeping background preparation queued. */
const READ_FILE_WAIT_MAX_BYTES: Record<'pdf' | 'docx', number> = RUNTIME_BUDGETS.preparation.readFileWaitMaxBytes;
const READ_FILE_WAIT_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.readFileWaitTimeoutMs;
const READ_FILE_JS_FALLBACK_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.readFileJsFallbackTimeoutMs;
const TRANSIENT_PDF_TIMEOUT_MS = RUNTIME_BUDGETS.preparation.transientPdfTimeoutMs;

/** Read-only bounded JS text-layer extraction for a project PDF whose background
 *  preparation is still queued behind the single heavy lane. Never writes to
 *  `derived.nosync` or mutates scheduler state; returns `null` for scanned,
 *  corrupt, oversized, or timed-out PDFs so callers fall back to 409 cleanly. */
async function tryFastPdfTextLayerRead(
  sourceAbs: string,
  folderRel: string,
  expectedVersion: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<ProjectFileRead | null> {
  signal?.throwIfAborted();
  let bytes: Buffer;
  try {
    bytes = await readFileBytesBoundedAsync(sourceAbs, maxBytes);
    signal?.throwIfAborted();
  } catch (error: unknown) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
  let result: { markdown: string; hasText: boolean; pageCount: number };
  try {
    result = await extractPdfTextInWorker(sourceAbs, undefined, signal, {
      bytes,
      inactivityTimeoutMs: READ_FILE_JS_FALLBACK_TIMEOUT_MS,
      totalTimeoutMs: READ_FILE_JS_FALLBACK_TIMEOUT_MS,
    });
    signal?.throwIfAborted();
  } catch (error: unknown) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (!result.hasText || !result.markdown.trim()) return null;
  const currentVersion = await fileStatVersionAsync(folderRel);
  if (!currentVersion) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  if (currentVersion !== expectedVersion) return null;
  return {
    path: sourceAbs,
    format: 'pdf-derived-md',
    sourceFormat: 'pdf',
    derived: true,
    readOnly: true,
    content: result.markdown,
    version: currentVersion,
  };
}

async function waitForPreparationBounded(
  completion: Promise<void>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<'completed' | 'timed-out'> {
  signal?.throwIfAborted();
  if (timeoutMs <= 0) return 'timed-out';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<'completed' | 'timed-out'>((resolve, reject) => {
      timer = setTimeout(() => resolve('timed-out'), timeoutMs);
      timer.unref?.();
      if (signal) {
        onAbort = () => reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      completion.then(
        () => resolve('completed'),
        () => resolve('completed'),
      );
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function readReadyDerivedMarkdown(
  sourceAbs: string,
  folderRel: string,
  sourceFormat: 'pdf' | 'docx' | 'audio',
  expectedVersion: string,
): Promise<{ read: ProjectFileRead } | { derivedExists: boolean; raced?: boolean }> {
  const derivedAbs = preparedTextCandidatePath(sourceAbs, folderRel);
  const derivedVersion = derivedAbs ? await fileAbsoluteStatVersionAsync(derivedAbs) : null;
  if (!derivedAbs || !derivedVersion) return { derivedExists: false };
  let content: string;
  try {
    content = await readUtf8FileBoundedAsync(derivedAbs);
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'FILE_TOO_LARGE') throw err;
    return { derivedExists: true };
  }
  if (await currentPreparedTextPathAsync(sourceAbs, folderRel) !== derivedAbs) {
    return { derivedExists: true };
  }
  // Reading and validating happen across filesystem awaits. The artifact and
  // source that validation certified must still be the ones this read observed.
  const [currentSource, currentDerived] = await Promise.all([
    fileStatVersionAsync(folderRel),
    fileAbsoluteStatVersionAsync(derivedAbs),
  ]);
  if (!currentSource) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  if (currentSource !== expectedVersion || currentDerived !== derivedVersion) {
    return { derivedExists: Boolean(currentDerived), raced: true };
  }
  if (isConversionTextUnavailable(sourceAbs)) {
    return { derivedExists: Boolean(currentDerived) };
  }
  return {
    read: {
      path: sourceAbs,
      format: sourceFormat === 'docx'
        ? 'docx-derived-md'
        : sourceFormat === 'audio'
          ? 'audio-derived-md'
          : 'pdf-derived-md',
      sourceFormat,
      derived: true,
      content,
      version: expectedVersion,
    },
  };
}

async function readOnDemandTranscriptFile(
  sourceAbs: string,
  folderRel: string,
  signal?: AbortSignal,
): Promise<ProjectFileRead> {
  signal?.throwIfAborted();
  const version = await fileStatVersionAsync(folderRel);
  if (!version) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  const ready = await readReadyDerivedMarkdown(sourceAbs, folderRel, 'audio', version);
  if ('read' in ready) return ready.read;
  if (isConversionPending(sourceAbs)) {
    throw routeError(
      `Transcript for this recording is currently being generated; check back shortly or read the original file directly at ${sourceAbs} with native tools if supported.`,
      409,
      'CONVERSION_NOT_READY',
    );
  }
  if (ready.derivedExists) {
    throw routeError(
      `Transcript for this recording is out of date after the recording changed; re-transcribe it in Documents or read the original file directly at ${sourceAbs} with native tools if supported.`,
      409,
      'CONVERSION_NOT_READY',
    );
  }
  throw routeError(
    `This recording has not been transcribed yet. Transcribe it in Documents to generate a searchable transcript, or read the original file directly at ${sourceAbs} with native tools if supported.`,
    415,
    'UNSUPPORTED_FORMAT',
  );
}

async function readSourceDerivedFile(
  sourceAbs: string,
  folderRoot: string,
  folderRel: string,
  sourceFormat: 'pdf' | 'docx',
  signal?: AbortSignal,
): Promise<ProjectFileRead> {
  signal?.throwIfAborted();
  const version = await fileStatVersionAsync(folderRel);
  if (!version) throw routeError('not found', 404, 'FILE_NOT_FOUND');

  const initial = await readReadyDerivedMarkdown(sourceAbs, folderRel, sourceFormat, version);
  if ('read' in initial) return initial.read;

  let derivedExists = initial.derivedExists;
  let enqueued = false;
  let requested = false;
  const maxBytes = READ_FILE_WAIT_MAX_BYTES[sourceFormat];
  let sourceBytes: number | null = null;
  try {
    sourceBytes = (await fs.promises.stat(sourceAbs)).size;
  } catch { /* handled by version check / fallback below */ }

  if (
    !initial.raced
    && sourceBytes !== null
    && sourceBytes <= maxBytes
    && !stoppedConversion(sourceAbs)
    && !isPreparationDiskFull()
  ) {
    const demand = requestPreparedOnDemand(sourceAbs, folderRel);
    requested = true;
    enqueued = demand.enqueued;
    if (demand.completion) {
      const outcome = await waitForPreparationBounded(demand.completion, READ_FILE_WAIT_TIMEOUT_MS, signal);
      signal?.throwIfAborted();
      if (outcome === 'completed') {
        const refreshedVersion = await fileStatVersionAsync(folderRel);
        if (!refreshedVersion) throw routeError('not found', 404, 'FILE_NOT_FOUND');
        const retry = await readReadyDerivedMarkdown(sourceAbs, folderRel, sourceFormat, refreshedVersion);
        if ('read' in retry) return retry.read;
        derivedExists = retry.derivedExists;
      } else if (sourceFormat === 'pdf') {
        const fastRead = await tryFastPdfTextLayerRead(sourceAbs, folderRel, version, maxBytes, signal);
        if (fastRead) return fastRead;
      }
    } else {
      // Background preparation may have finished right between the initial read
      // and `requestPreparedOnDemand`; re-check once before returning 409.
      const refreshedVersion = await fileStatVersionAsync(folderRel);
      if (!refreshedVersion) throw routeError('not found', 404, 'FILE_NOT_FOUND');
      const retry = await readReadyDerivedMarkdown(sourceAbs, folderRel, sourceFormat, refreshedVersion);
      if ('read' in retry) return retry.read;
      derivedExists = retry.derivedExists;
    }
  }

  const observation = observePreparedTextUnavailable({
    surface: 'project_read',
    sourceAbs,
    folderRoot,
    sourceFormat,
    derivedExists,
    enqueueOnDemand: !requested,
  });
  throw preparedTextUnavailable(sourceAbs, sourceFormat, enqueued || observation.enqueued);
}
