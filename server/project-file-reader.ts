import type { ProjectReadWindow } from '../shared/project-files.ts';
import { readTextSnapshotAsync } from './text-file-transaction.ts';
import path from 'node:path';
import { derivedBatchesFor, derivedHtmlFor, derivedNoteFor } from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import { runWithFolderRoot } from './folder.ts';
import { detectFormat, detectViewerFormat, isKnownBinaryFile } from './format.ts';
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
} from './conversion-dispatch.ts';
import {
  isActiveDerivedAtBudget,
  isConversionPending,
  isConversionTextUnavailable,
  isPreparationDiskFull,
} from './conversion.ts';
import { stoppedConversion } from './conversion-status.ts';
import { isCloudPlaceholderName } from './indexable.ts';
import { isSpreadsheetFile, spreadsheetAgentText, spreadsheetFilePreview, spreadsheetPage } from './spreadsheet-preview.ts';
import {
  normalizeProjectFilePath,
  routeError,
  type AgentContextFile,
} from './project-file-access.ts';
import { confirmSensitiveProjectRead, projectFileOperationOrigin } from './project-request-scope.ts';
import { classifyPreparedTextGap } from './preparation-diagnostics.ts';
import { telemetry } from './telemetry.ts';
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
  // preserving each line's original terminator.
  const lines: string[] = read.content === ''
    ? ['']
    : [
        ...(read.content.match(/[^\r\n]*(?:\r\n|\n|\r)/g) ?? []),
        ...(/[\r\n]$/.test(read.content)
          ? []
          : [read.content.slice(read.content.match(/[\s\S]*[\r\n]/)?.[0].length ?? 0)]),
      ];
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
  const target = await normalizeProjectFilePath(rawPath);
  await confirmSensitiveProjectRead(target.abs);
  if (page && !isSpreadsheetFile(target.folderRel)) throw routeError('A1 ranges require an XLSX or ODS workbook.', 400);
  return runWithFolderRoot(target.folderRoot, async () => {
    const format = detectFormat(target.folderRel);
    if (!format) {
      const viewerFormat = detectViewerFormat(target.folderRel);
      if (viewerFormat === 'pdf') {
        return readSourceDerivedFile(target.abs, target.folderRoot, target.folderRel, 'pdf');
      }
      if (viewerFormat === 'docx') {
        return readSourceDerivedFile(target.abs, target.folderRoot, target.folderRel, 'docx');
      }
      if (viewerFormat === 'image') {
        throw routeError(`read_file returns text only; read this image directly at ${target.abs} with native tools if supported.`, 415, 'UNSUPPORTED_FORMAT');
      }
      if (isSpreadsheetFile(target.folderRel)) return readSpreadsheetFile(target.abs, target.folderRel, page, signal);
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

type UnavailableEvent = Extract<TelemetryEvent, { event: 'prepared_text_unavailable' }>;

/** Classify why prepared text is missing, optionally enqueue on-demand
 *  preparation without blocking the caller, and emit structured telemetry so
 *  native-read fallbacks stay observable. */
export function observePreparedTextUnavailable(input: {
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

/** Tells the agent whether the scheduler is doing work it can wait for. */
function preparedTextUnavailable(sourceAbs: string, sourceFormat: 'pdf' | 'docx', enqueuedNow = false): Error {
  const kind = sourceFormat.toUpperCase();
  const stopped = stoppedConversion(sourceAbs);
  if (stopped?.status !== 'cancelled' && (enqueuedNow || isConversionPending(sourceAbs))) {
    return routeError(
      `Prepared text for this ${kind} is still being prepared; read the original file directly at ${sourceAbs} with native tools if supported.`,
      409,
      'CONVERSION_NOT_READY',
    );
  }
  if (!stopped) {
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
    derivedHtmlFor(sourceAbs),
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

async function readSourceDerivedFile(
  sourceAbs: string,
  folderRoot: string,
  folderRel: string,
  sourceFormat: 'pdf' | 'docx',
): Promise<ProjectFileRead> {
  const version = await fileStatVersionAsync(folderRel);
  if (!version) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  const failUnavailable = (derivedExists: boolean): Error => {
    const { enqueued } = observePreparedTextUnavailable({
      surface: 'project_read',
      sourceAbs,
      folderRoot,
      sourceFormat,
      derivedExists,
      enqueueOnDemand: true,
    });
    return preparedTextUnavailable(sourceAbs, sourceFormat, enqueued);
  };
  const derivedAbs = preparedTextCandidatePath(sourceAbs, folderRel);
  const derivedVersion = derivedAbs ? await fileAbsoluteStatVersionAsync(derivedAbs) : null;
  if (!derivedAbs || !derivedVersion) throw failUnavailable(false);
  let content: string;
  try {
    content = await readUtf8FileBoundedAsync(derivedAbs);
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'FILE_TOO_LARGE') throw err;
    throw failUnavailable(true);
  }
  if (await currentPreparedTextPathAsync(sourceAbs, folderRel) !== derivedAbs) {
    throw failUnavailable(true);
  }
  // Reading and validating happen across filesystem awaits. The artifact and
  // source that validation certified must still be the ones this read observed.
  const [currentSource, currentDerived] = await Promise.all([
    fileStatVersionAsync(folderRel),
    fileAbsoluteStatVersionAsync(derivedAbs),
  ]);
  if (!currentSource) throw routeError('not found', 404, 'FILE_NOT_FOUND');
  if (currentSource !== version || currentDerived !== derivedVersion || isConversionTextUnavailable(sourceAbs)) {
    throw failUnavailable(Boolean(currentDerived));
  }
  return {
    path: sourceAbs,
    format: sourceFormat === 'docx' ? 'docx-derived-html' : 'pdf-derived-md',
    sourceFormat,
    derived: true,
    content,
    version,
  };
}
