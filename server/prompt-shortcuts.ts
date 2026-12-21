import fs from 'node:fs/promises';
import {
  SHORTCUTS_FILE_NAME,
  SHORTCUT_LIMITS,
  isProjectInstructionFileName,
  shortcutIdSchema,
  type ShortcutWire,
  type ShortcutSuggestionWire,
  type ShortcutDraftWire,
  type ProjectShortcutsWire,
} from '../shared/protocols/http/prompt-shortcuts.ts';
import { saveFileContent } from './file-save.ts';
import { runWithFolderRoot } from './folder.ts';
import { errorCode, logger } from './log.ts';
import { fileChanged, readTextSnapshotAsync } from './text-file-transaction.ts';

const log = logger('prompt-shortcuts');

const PROJECT_MEMORY_SUGGESTION: ShortcutSuggestionWire = {
  id: 'set-up-project-memory',
  label: 'Set up project memory',
  prompt: [
    'Look through this folder to understand what this project is for, then draft a concise `AGENTS.md` tailored to it:',
    '1. Briefly state what this project is about, your role and responsibilities here, and how we should work together.',
    "2. Include clear rules so I don't have to repeat myself—save project background, facts, and preferences in `context/`, save repeatable workflows in `workflows/`, and record explicit ongoing rules in `AGENTS.md` (linking any files you update).",
    '',
    "Ask 1–2 short questions only if the project's goal isn't clear from the files. Show me the draft first, and once I approve, save `AGENTS.md` (and a `CLAUDE.md` containing `@AGENTS.md`). Only create `context/` or `workflows/` when saving the first file there—don't leave empty folders behind.",
  ].join('\n'),
};

async function hasRootInstructionFileAsync(folderPath: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(folderPath, { withFileTypes: true });
    return entries.some(
      (entry) =>
        (entry.isFile() || entry.isSymbolicLink()) && isProjectInstructionFileName(entry.name),
    );
  } catch {
    // Unreadable or unavailable roots must not surface write-oriented suggestions.
    return true;
  }
}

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

export async function readProjectShortcuts(folderPath: string): Promise<ProjectShortcutsWire> {
  try {
    const snapshot = await runWithFolderRoot(folderPath, () =>
      readTextSnapshotAsync(SHORTCUTS_FILE_NAME),
    );
    const { shortcuts, problem } = parseShortcutsFile(snapshot?.content ?? null);
    const suggestions =
      snapshot === null && problem === null && !(await hasRootInstructionFileAsync(folderPath))
        ? [PROJECT_MEMORY_SUGGESTION]
        : [];
    return { folderPath, shortcuts, suggestions, problem, version: snapshot?.version ?? null };
  } catch (error) {
    if (errorCode(error) !== 'FOLDER_NOT_FOUND') {
      log.warn(`could not read ${SHORTCUTS_FILE_NAME} in ${folderPath}:`, error);
    }
    return {
      folderPath,
      shortcuts: [],
      suggestions: [],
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
    const current = await readTextSnapshotAsync(SHORTCUTS_FILE_NAME);
    if ((current?.version ?? null) !== baseVersion) throw fileChanged(current?.version ?? null);
    const { entries, shortcuts, root, problem } = parseShortcutsFile(current?.content ?? null);
    if (problem)
      throw Object.assign(new Error(problem), { status: 409, code: 'INVALID_SHORTCUT_FILE' });
    const id = typeof change === 'string' ? change : change.id;
    const index = shortcuts.findIndex((item) => item.id === id);
    if (id && index < 0) throw fileChanged(baseVersion);
    if (typeof change === 'string') entries.splice(index, 1);
    else {
      if (!id && entries.length >= SHORTCUT_LIMITS.shortcuts)
        throw Object.assign(new Error('Shortcut limit reached.'), {
          status: 400,
          code: 'SHORTCUT_LIMIT',
        });
      const old = entries[index];
      const item = {
        ...(isRecord(old) ? old : {}),
        ...change,
        id: id ?? shortcutIdFromLabel(change.label, new Set(shortcuts.map((item) => item.id))),
      };
      if (change.prompt === undefined) delete item.prompt;
      entries[index < 0 ? entries.length : index] = item;
    }
    await saveFileContent(
      SHORTCUTS_FILE_NAME,
      JSON.stringify({ ...root, shortcuts: entries }, null, 2) + '\n',
      { baseVersion: baseVersion ?? 'absent' },
    );
  });
}
