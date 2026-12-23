import crypto from 'node:crypto';
import type fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  SHORTCUTS_FILE_NAME,
  SHORTCUT_LIMITS,
  shortcutIdSchema,
  type ShortcutWire,
  type ShortcutDraftWire,
  type ProjectShortcutsWire,
} from '../shared/protocols/http/prompt-shortcuts.ts';
import { saveFileContent } from './file-save.ts';
import { filesystemPath } from './filesystem-path.ts';
import { registeredFolderRootsAsync, runWithFolderRoot } from './folder.ts';
import { errorCode, logger } from './log.ts';
import { fileChanged, readTextSnapshotAsync, type TextSnapshot } from './text-file-transaction.ts';

const log = logger('prompt-shortcuts');

export interface ParsedShortcuts {
  problem: string | null;
  shortcuts: ShortcutWire[];
  entries: unknown[];
  root: Record<string, unknown> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function shortcutIdFromLabel(label: string, taken: ReadonlySet<string>): string {
  const base =
    label
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 48) || 'shortcut';

  let id = base;

  for (let suffix = 2; taken.has(id); suffix += 1) {
    id = `${base}-${suffix}`;
  }

  return id;
}

function parseShortcut(
  raw: unknown,
  index: number,
  taken: Set<string>,
  seen: Set<string>,
): ShortcutWire {
  const record = isRecord(raw) ? raw : {};

  const label = typeof record.label === 'string' ? record.label.trim() : '';

  const explicitId = typeof record.id === 'string' ? record.id : '';

  const validId = shortcutIdSchema.safeParse(explicitId).success ? explicitId : '';

  const duplicate = validId !== '' && seen.has(validId);
  if (validId) seen.add(validId);

  const id =
    validId && !duplicate ? validId : shortcutIdFromLabel(label || `shortcut ${index + 1}`, taken);

  taken.add(id);

  const prompt =
    record.prompt === undefined ? label : typeof record.prompt === 'string' ? record.prompt : '';

  let problem: string | null = null;
  if (!isRecord(raw)) problem = 'This entry is not a shortcut.';
  else if (!label) problem = 'Give this shortcut a label.';
  else if (label.length > SHORTCUT_LIMITS.label) problem = 'This label is too long.';
  else if (record.id !== undefined && !validId) problem = 'Invalid shortcut id.';
  else if (duplicate) problem = 'Another shortcut uses the same id.';
  else if (!prompt.trim()) problem = 'Write a text prompt or omit it.';
  else if (prompt.length > SHORTCUT_LIMITS.prompt) problem = 'This prompt is too long.';

  return {
    id,
    label,
    prompt,
    usesLabel: record.prompt === undefined,
    problem,
  };
}

export function parseShortcutsFile(content: string | null): ParsedShortcuts {
  const empty: ParsedShortcuts = {
    entries: [],
    problem: null,
    root: null,
    shortcuts: [],
  };

  if (content === null || !content.trim()) {
    return empty;
  }

  let parsed: unknown;

  try {
    // Editable source snapshots retain the UTF-8 BOM for round-trip saves.
    parsed = JSON.parse(content.startsWith('\uFEFF') ? content.slice(1) : content);
  } catch {
    return {
      ...empty,
      problem: 'The shortcuts file is not valid JSON.',
    };
  }

  const root = isRecord(parsed) ? parsed : null;

  const list = root?.shortcuts;

  if (!Array.isArray(list)) {
    return {
      ...empty,
      root,
      problem: 'The file must list its shortcuts under "shortcuts".',
    };
  }

  // Bound work on hand-written files before generating collision suffixes.
  if (list.length > SHORTCUT_LIMITS.shortcuts) {
    return { ...empty, problem: 'Keep at most 30 entries in .shortcuts.json.' };
  }

  // Reserve even later explicit IDs before assigning any derived ones.
  const taken = new Set<string>();
  for (const item of list) {
    if (isRecord(item) && typeof item.id === 'string') taken.add(item.id);
  }
  const seen = new Set<string>();
  const shortcuts = list.map((entry, index) => parseShortcut(entry, index, taken, seen));

  return {
    entries: [...list],
    problem: null,
    root,
    shortcuts,
  };
}

const SKIP_SHORTCUT_MODULE_DIRS = new Set(['node_modules', '__pycache__', 'venv']);
const MAX_SHORTCUT_MODULE_DIRS = 20;

interface LoadedShortcutFile {
  readonly parsed: ParsedShortcuts;
  readonly relPath: string;
  readonly snapshot: TextSnapshot;
}

interface ResolvedShortcutOwner {
  readonly file: LoadedShortcutFile | null;
  readonly indexInFile: number;
  readonly rawId: string;
  readonly shortcut: ShortcutWire;
}

interface LoadedProjectShortcuts {
  readonly moduleFiles: LoadedShortcutFile[];
  readonly owners: Map<string, ResolvedShortcutOwner>;
  readonly rootParsed: ParsedShortcuts;
  readonly rootSnapshot: TextSnapshot | null;
  readonly shortcuts: ShortcutWire[];
  readonly version: string | null;
}

async function nestedProjectIdentitiesAsync(realRoot: string): Promise<Set<string>> {
  const rootIdentity = await filesystemPath.identityAsync(realRoot);
  const nested = new Set<string>();
  try {
    for (const root of await registeredFolderRootsAsync()) {
      const identity = await filesystemPath.identityAsync(root);
      if (identity !== rootIdentity) nested.add(identity);
    }
  } catch {
    /* Tests or uninitialized configs simply have no nested registered projects. */
  }
  return nested;
}

async function discoverModuleShortcutFilesAsync(folderPath: string): Promise<LoadedShortcutFile[]> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(folderPath);
  } catch {
    return [];
  }

  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(realRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const nestedProjects = await nestedProjectIdentitiesAsync(realRoot);
  const dirs = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !SKIP_SHORTCUT_MODULE_DIRS.has(entry.name.toLowerCase()),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const files: LoadedShortcutFile[] = [];
  for (const entry of dirs) {
    if (files.length >= MAX_SHORTCUT_MODULE_DIRS) break;
    const dirAbs = path.join(realRoot, entry.name);
    if (nestedProjects.has(await filesystemPath.identityAsync(dirAbs))) continue;
    const candidate = path.join(dirAbs, SHORTCUTS_FILE_NAME);
    const stat = await fs.lstat(candidate).catch(() => null);
    if (!stat?.isFile()) continue;
    const realCandidate = await fs.realpath(candidate).catch(() => null);
    if (!realCandidate || !(await filesystemPath.containsAsync(realRoot, realCandidate))) continue;
    const relPath = `${entry.name}/${SHORTCUTS_FILE_NAME}`;
    try {
      const snapshot = await readTextSnapshotAsync(relPath);
      if (!snapshot) continue;
      const parsed = parseShortcutsFile(snapshot.content);
      if (parsed.problem !== null) {
        log.warn(`ignoring invalid module shortcuts file ${relPath} in ${folderPath}: ${parsed.problem}`);
        continue;
      }
      files.push({ parsed, relPath, snapshot });
    } catch (error) {
      log.warn(`could not read module shortcuts file ${relPath} in ${folderPath}:`, error);
    }
  }
  return files;
}

function compositeShortcutsVersion(
  rootSnapshot: TextSnapshot | null,
  moduleFiles: readonly LoadedShortcutFile[],
): string | null {
  if (moduleFiles.length === 0) return rootSnapshot?.version ?? null;
  const payload = JSON.stringify([
    [SHORTCUTS_FILE_NAME, rootSnapshot?.version ?? null],
    ...moduleFiles.map((file) => [file.relPath, file.snapshot.version]),
  ]);
  return `v2:${crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

async function loadProjectShortcutsInRoot(folderPath: string): Promise<LoadedProjectShortcuts> {
  const rootSnapshot = await readTextSnapshotAsync(SHORTCUTS_FILE_NAME);
  const rootParsed = parseShortcutsFile(rootSnapshot?.content ?? null);
  const moduleFiles = await discoverModuleShortcutFilesAsync(folderPath);

  const takenIds = new Set<string>(rootParsed.shortcuts.map((item) => item.id));
  const owners = new Map<string, ResolvedShortcutOwner>();
  const moduleShortcuts: ShortcutWire[] = [];

  for (const file of moduleFiles) {
    file.parsed.shortcuts.forEach((item, indexInFile) => {
      const exposedId = takenIds.has(item.id) ? shortcutIdFromLabel(item.id, takenIds) : item.id;
      takenIds.add(exposedId);
      const shortcut: ShortcutWire = exposedId === item.id ? item : { ...item, id: exposedId };
      moduleShortcuts.push(shortcut);
      owners.set(exposedId, { file, indexInFile, rawId: item.id, shortcut });
    });
  }

  const rootFile: LoadedShortcutFile | null = rootSnapshot
    ? { parsed: rootParsed, relPath: SHORTCUTS_FILE_NAME, snapshot: rootSnapshot }
    : null;
  rootParsed.shortcuts.forEach((item, indexInFile) => {
    owners.set(item.id, { file: rootFile, indexInFile, rawId: item.id, shortcut: item });
  });

  return {
    moduleFiles,
    owners,
    rootParsed,
    rootSnapshot,
    shortcuts: [...moduleShortcuts, ...rootParsed.shortcuts],
    version: compositeShortcutsVersion(rootSnapshot, moduleFiles),
  };
}

export async function readProjectShortcuts(folderPath: string): Promise<ProjectShortcutsWire> {
  try {
    const loaded = await runWithFolderRoot(folderPath, () =>
      loadProjectShortcutsInRoot(folderPath),
    );
    const { rootParsed, shortcuts, version } = loaded;
    return {
      folderPath,
      shortcuts,
      problem: rootParsed.problem,
      version,
    };
  } catch (error) {
    if (errorCode(error) !== 'FOLDER_NOT_FOUND') {
      log.warn(`could not read ${SHORTCUTS_FILE_NAME} in ${folderPath}:`, error);
    }
    return {
      folderPath,
      shortcuts: [],
      problem: 'Could not read .shortcuts.json.',
      version: null,
    };
  }
}

export async function changeShortcut(
  folderPath: string,
  baseVersion: string | null,
  change: ShortcutDraftWire | string,
) {
  await runWithFolderRoot(folderPath, async () => {
    const loaded = await loadProjectShortcutsInRoot(folderPath);
    if (loaded.version !== baseVersion) throw fileChanged(loaded.version);

    const id = typeof change === 'string' ? change : change.id;
    if (id) {
      const owner = loaded.owners.get(id);
      if (!owner || !owner.file) throw fileChanged(loaded.version);
      const { file, indexInFile, rawId } = owner;
      if (file.parsed.problem) {
        throw Object.assign(new Error(file.parsed.problem), {
          status: 409,
          code: 'INVALID_SHORTCUT_FILE',
        });
      }
      const entries = [...file.parsed.entries];
      if (typeof change === 'string') {
        entries.splice(indexInFile, 1);
      } else {
        const old = entries[indexInFile];
        const item = {
          ...(isRecord(old) ? old : {}),
          ...change,
          id: rawId,
        };
        if (change.prompt === undefined) delete item.prompt;
        entries[indexInFile] = item;
      }
      await saveFileContent(
        file.relPath,
        `${JSON.stringify({ ...file.parsed.root, shortcuts: entries }, null, 2)}\n`,
        { baseVersion: file.snapshot.version },
      );
      return;
    }

    if (typeof change === 'string') throw fileChanged(loaded.version);
    if (loaded.rootParsed.problem) {
      throw Object.assign(new Error(loaded.rootParsed.problem), {
        status: 409,
        code: 'INVALID_SHORTCUT_FILE',
      });
    }
    if (
      loaded.rootParsed.entries.length >= SHORTCUT_LIMITS.shortcuts ||
      loaded.shortcuts.length >= SHORTCUT_LIMITS.shortcuts
    ) {
      throw Object.assign(new Error('Shortcut limit reached.'), {
        status: 400,
        code: 'SHORTCUT_LIMIT',
      });
    }
    const entries = [...loaded.rootParsed.entries];
    const takenIds = new Set(loaded.shortcuts.map((item) => item.id));
    const item = {
      ...change,
      id: shortcutIdFromLabel(change.label, takenIds),
    };
    if (change.prompt === undefined) delete item.prompt;
    entries.push(item);
    await saveFileContent(
      SHORTCUTS_FILE_NAME,
      `${JSON.stringify({ ...loaded.rootParsed.root, shortcuts: entries }, null, 2)}\n`,
      { baseVersion: loaded.rootSnapshot?.version ?? 'absent' },
    );
  });
}
