/** Pure helpers for Files import conflict validation, single-item renames,
 *  and browser fallback directory walking via `webkitGetAsEntry`. */
import type {
  ImportConflict,
  LocalImportWarning,
  UploadFile,
} from '@/features/workspace/application/ports';
/** Pure helpers for Files import conflict validation, single-item renames,
 *  and browser fallback directory walking via `webkitGetAsEntry`. */
import type { WorkspaceListing } from '@/features/workspace/domain/tree';

const SKIPPED_WEB_WALK_NAMES = new Set(['.git', '.stashbase', '.ds_store']);

export interface WebEntryLike {
  readonly isDirectory?: boolean;
  readonly isFile?: boolean;
  readonly name?: string;
  createReader?(): {
    readEntries(cb: (entries: WebEntryLike[]) => void, err?: (e: unknown) => void): void;
  };
  file?(cb: (file: File) => void, err?: (e: unknown) => void): void;
}

export interface ImportConflictDialogState {
  readonly canOverwrite: boolean;
  readonly conflicts: readonly ImportConflict[];
  readonly customName: string;
  readonly error: string | null;
  readonly mode: 'single' | 'batch';
  readonly open: true;
}

export interface ImportWarningDialogState {
  readonly open: true;
  readonly warnings: readonly LocalImportWarning[];
}

function readAllDirectoryEntries(entry: WebEntryLike): Promise<WebEntryLike[]> {
  if (!entry.createReader) return Promise.resolve([]);
  const reader = entry.createReader();
  const collected: WebEntryLike[] = [];
  return new Promise((resolve, reject) => {
    const readNext = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) resolve(collected);
          else {
            collected.push(...batch);
            readNext();
          }
        },
        (err) => reject(err),
      );
    };
    readNext();
  });
}

function readWebFile(entry: WebEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    if (!entry.file) {
      reject(new Error('Dropped entry cannot be read.'));
      return;
    }
    entry.file(resolve, reject);
  });
}

export async function walkWebEntry(
  entry: WebEntryLike,
  prefix: string,
  out: UploadFile[],
): Promise<void> {
  const name = entry.name?.trim();
  if (!name || SKIPPED_WEB_WALK_NAMES.has(name.toLowerCase())) return;
  const rel = prefix ? `${prefix}/${name}` : name;
  if (entry.isDirectory) {
    const children = await readAllDirectoryEntries(entry);
    for (const child of children) {
      await walkWebEntry(child, rel, out);
    }
    return;
  }
  if (entry.isFile) {
    const file = await readWebFile(entry);
    out.push({ blob: file, name: rel });
  }
}

export function existingSiblingNames(
  listing: WorkspaceListing | undefined,
  parentPath: string,
): Set<string> {
  const names = new Set<string>();
  if (!listing) return names;
  const prefix = parentPath ? `${parentPath}/` : '';
  const record = (entryPath: string) => {
    if (prefix && !entryPath.startsWith(prefix)) return;
    const rest = prefix ? entryPath.slice(prefix.length) : entryPath;
    if (!rest || rest.includes('/')) return;
    names.add(rest.toLowerCase());
  };
  for (const file of listing.files) record(file.path);
  for (const folder of listing.folders) record(folder.path);
  return names;
}

export function renameUploadBatchSingle(
  files: readonly UploadFile[],
  conflict: ImportConflict,
  targetName: string,
): UploadFile[] {
  if (conflict.kind === 'folder') {
    const oldPrefix = `${conflict.name}/`;
    const newPrefix = `${targetName}/`;
    return files.map((file) =>
      file.name.startsWith(oldPrefix)
        ? { blob: file.blob, name: `${newPrefix}${file.name.slice(oldPrefix.length)}` }
        : file,
    );
  }
  const origDot = conflict.name.lastIndexOf('.');
  const origStem = origDot > 0 ? conflict.name.slice(0, origDot) : conflict.name;
  const nextDot = targetName.lastIndexOf('.');
  const nextStem = nextDot > 0 ? targetName.slice(0, nextDot) : targetName;
  const oldBundlePrefix = `${origStem}_files/`;
  const newBundlePrefix = `${nextStem}_files/`;
  let renamedPrimary = false;
  return files.map((file) => {
    if (!renamedPrimary && file.name === conflict.name) {
      renamedPrimary = true;
      return { blob: file.blob, name: targetName };
    }
    if (nextStem !== origStem && file.name.startsWith(oldBundlePrefix)) {
      return {
        blob: file.blob,
        name: `${newBundlePrefix}${file.name.slice(oldBundlePrefix.length)}`,
      };
    }
    return file;
  });
}

export function validateSingleRename(
  rawName: string,
  siblingNames: ReadonlySet<string>,
): string | null {
  const trimmed = rawName.trim();
  if (!trimmed) return 'Enter a name.';
  if (trimmed === '.' || trimmed === '..' || /[/\\]/u.test(trimmed)) {
    return 'Name cannot contain slashes.';
  }
  if (trimmed.toLowerCase() === '.git' || trimmed.toLowerCase() === '.stashbase') {
    return 'That name is reserved.';
  }
  if (siblingNames.has(trimmed.toLowerCase())) {
    return `“${trimmed}” already exists in this folder.`;
  }
  return null;
}
