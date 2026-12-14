import { MAX_TEXT_READ_BYTES, textWriteSizeError } from './active-file-operations.ts';
import { normalizeFolderRelativePath } from './folder-relative-path.ts';
import { detectEditableTextFormat, detectFormat, isDelimitedTextFile, isDerivedNoteName, isKnownBinaryFile } from './format.ts';
import { fileChanged, readTextSnapshotAsync, replaceTextSnapshotAsync, withTextFileTransaction } from './text-file-transaction.ts';
import { contentSizeError, shouldIndexFilePath } from './indexable.ts';
import { errorMessage, logger } from './log.ts';
import { preserveTextSourceFormat } from './markdown-source-format.ts';
import { noteTreeChanged } from './watcher.ts';

const log = logger('file-save');

function fileWriteError(message: string, status = 400, code = 'INVALID_FILE_WRITE'): Error {
  const err = new Error(message);
  (err as any).status = status;
  (err as any).code = code;
  return err;
}

export function validateEditableFileWrite(name: string): void {
  validateTextFileWrite(name);
  if (!detectEditableTextFormat(name)) {
    throw fileWriteError('unsupported editable format', 415, 'UNSUPPORTED_FORMAT');
  }
}

function validateTextFileWrite(name: string): void {
  let normalized: string;
  try {
    normalized = normalizeFolderRelativePath(name, { writable: true, allowQuotes: true });
  } catch (err: unknown) {
    throw fileWriteError(errorMessage(err));
  }
  if (isDerivedNoteName(normalized)) {
    throw fileWriteError('cannot edit app-maintained derived notes', 400, 'DERIVED_PATH_FORBIDDEN');
  }
  if (isKnownBinaryFile(normalized)) {
    throw fileWriteError('unsupported editable format: binary files cannot be written as text', 415, 'UNSUPPORTED_FORMAT');
  }
}

/** Keyword search reads saved files directly, so a save needs no search
 *  update. It only warns when a searchable file is now too large to search. */
export function savedFileSearchWarning(name: string, content: string): string | undefined {
  // Source code, configuration and hidden paths are not searched.
  if (!detectFormat(name) || !shouldIndexFilePath(name) || !content.trim()) return undefined;
  const tooLarge = contentSizeError(content);
  if (!tooLarge) return undefined;
  log.info(`save: ${name} is not searchable: ${tooLarge}`);
  return `${tooLarge}. This file won't be searchable until you split or reduce it.`;
}

export async function saveFileContent(
  name: string,
  content: string,
  opts: { baseVersion?: string } = {},
): Promise<{ content: string; indexWarning?: string; version?: string; changed: boolean }> {
  validateEditableFileWrite(name);
  return saveTextFileContent(name, content, opts);
}

/** Agent/MCP text writes share document transactions, not editor capabilities.
 * Keep the supplied path intact, including dotfiles and extensionless names. */
export async function saveTextFileContent(
  name: string,
  content: string,
  opts: { baseVersion?: string } = {},
): Promise<{ content: string; indexWarning?: string; version?: string; changed: boolean }> {
  validateTextFileWrite(name);
  return withTextFileTransaction(name, async () => {
    const previous = await readTextSnapshotAsync(name, 'write_previous');
    const savedContent = preserveTextSourceFormat(previous?.content ?? '', content, {
      keepUnchangedLineEndings: isDelimitedTextFile(name),
    });
    const serializedBytes = Buffer.byteLength(savedContent, 'utf8');
    if (serializedBytes > MAX_TEXT_READ_BYTES) {
      throw textWriteSizeError(serializedBytes, MAX_TEXT_READ_BYTES);
    }
    // A byte-identical retry succeeds even if its original baseline is stale.
    if (previous?.content === savedContent) {
      return { ...previous, changed: false, indexWarning: savedFileSearchWarning(name, savedContent) };
    }
    if (opts.baseVersion !== undefined && (previous?.version ?? 'absent') !== opts.baseVersion) {
      throw fileChanged(previous?.version ?? null);
    }
    const saved = await replaceTextSnapshotAsync(name, savedContent, previous?.version ?? null);
    // Rewriting an existing file leaves the visible tree unchanged; bumping it
    // here made every autosave refetch and rebuild the whole project listing.
    if (!previous) noteTreeChanged();
    const indexWarning = savedFileSearchWarning(name, saved.content);
    return { ...saved, changed: true, indexWarning };
  });
}
