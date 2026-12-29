/**
 * Antigravity conversation history.
 *
 * `agy` keeps its conversations in a private store with no listing or
 * transcript interface (its `/resume` picker is interactive only). StashBase
 * therefore records, in app data, the Antigravity conversations its own chats
 * start: their project, title and the turns as the chat showed them. Resuming
 * still continues the native conversation by id; this record only lets the
 * chat list and replay find it. Removing a chat removes the record, not the
 * conversation inside Antigravity.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write.ts';
import { filesystemPath } from './filesystem-path.ts';
import { appDataRoot } from './local-data.ts';
import type { AgentHistoryActions } from './agent-contract.ts';
import { restoreHistoryAttachments, type RestoredAttachment } from './agent-history-attachments.ts';
import { logger } from './log.ts';

const log = logger('antigravity-history');

export type AntigravityHistoryBlock =
  | { kind: 'user'; id: string; text: string; attachments?: RestoredAttachment[]; at?: number }
  | { kind: 'assistant'; id: string; text: string; at?: number }
  | { kind: 'notice'; id: string; text: string }
  | { kind: 'tool'; id: string; name: string; input: Record<string, unknown>; status: 'done' | 'error' | 'cancelled'; result?: string };

interface ConversationRecord {
  version: 1;
  id: string;
  folder: string;
  title: string;
  manualTitle?: boolean;
  createdAt: number;
  updatedAt: number;
  blocks: AntigravityHistoryBlock[];
}

interface AntigravitySessionRow {
  id: string;
  title: string;
  lastModified: number;
  hasContent: boolean;
  cwd: string;
}

/** A tool's recorded output is for orientation on replay, not a copy of
 * everything it read. */
const MAX_TOOL_RESULT_CHARS = 16_000;
const MAX_TOOL_INPUT_STRING_CHARS = 16_000;

class SessionNotFoundError extends Error {
  readonly status = 404;
  constructor() { super('session not found for current folder'); }
}

class HistoryIntegrityError extends Error {
  readonly status = 500;
  readonly code: string;
  constructor(message: string, code: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'HistoryIntegrityError';
    this.code = code;
  }
}

export interface AntigravityHistoryDeps {
  readFileSync?: (file: string, encoding: BufferEncoding) => string;
}

function antigravityHistoryDirectory(): string {
  return path.join(appDataRoot(), 'agent-history', 'antigravity');
}

function validId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id) && !id.includes('..');
}

function recordFile(id: string, directory: string): string {
  if (!validId(id)) throw Object.assign(new Error('Invalid Antigravity conversation id.'), { status: 400 });
  return path.join(directory, `${id}.json`);
}

function parseRecordPayload(raw: string, file: string): ConversationRecord {
  let parsed: Partial<ConversationRecord>;
  try {
    parsed = JSON.parse(raw) as Partial<ConversationRecord>;
  } catch (error) {
    throw new HistoryIntegrityError(`Corrupt Antigravity history record ${file}`, 'CORRUPT_HISTORY', { cause: error });
  }
  if (parsed?.version !== 1 || typeof parsed.id !== 'string' || typeof parsed.folder !== 'string'
    || !Array.isArray(parsed.blocks)) {
    throw new HistoryIntegrityError(`Invalid Antigravity history schema in ${file}`, 'INVALID_HISTORY');
  }
  return {
    version: 1,
    id: parsed.id,
    folder: parsed.folder,
    title: typeof parsed.title === 'string' ? parsed.title : '',
    ...(parsed.manualTitle === true ? { manualTitle: true } : {}),
    createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    blocks: parsed.blocks,
  };
}

/** Strict read before mutating or appending: only a confirmed ENOENT returns
 * null (safe to create fresh). Any I/O failure, corrupt JSON, invalid schema,
 * or ownership mismatch throws so original bytes on disk are preserved. */
function readRecordStrict(
  file: string,
  expectedId: string,
  expectedFolder: string,
  readFile: (file: string, encoding: BufferEncoding) => string,
): ConversationRecord | null {
  let raw: string;
  try {
    raw = readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const record = parseRecordPayload(raw, file);
  if (record.id !== expectedId) {
    throw new HistoryIntegrityError(
      `Antigravity history record id mismatch (${record.id} !== ${expectedId})`,
      'HISTORY_ID_MISMATCH',
    );
  }
  if (!sameFolder(record.folder, expectedFolder)) {
    throw new HistoryIntegrityError(
      `Antigravity history record belongs to another project`,
      'HISTORY_FOLDER_MISMATCH',
    );
  }
  return record;
}

/** Tolerant read for directory listing and title lookup: skips unreadable or
 * corrupt individual records without breaking the rest of the chat list. */
function readRecordTolerant(
  file: string,
  readFile: (file: string, encoding: BufferEncoding) => string,
): ConversationRecord | null {
  try {
    return parseRecordPayload(readFile(file, 'utf8'), file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`unreadable Antigravity history ${file}:`, error);
    return null;
  }
}

function sameFolder(a: string, b: string): boolean {
  try { return filesystemPath.equal(a, b); } catch { return false; }
}

function toRow(record: ConversationRecord): AntigravitySessionRow {
  return {
    id: record.id,
    title: record.title || firstUserText(record) || record.id,
    lastModified: record.updatedAt,
    hasContent: record.blocks.length > 0,
    cwd: record.folder,
  };
}

function firstUserText(record: ConversationRecord): string {
  const first = record.blocks.find((block) => block.kind === 'user');
  return first?.kind === 'user' ? first.text.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 80) ?? '' : '';
}

function bounded(block: AntigravityHistoryBlock): AntigravityHistoryBlock {
  if (block.kind !== 'tool') return block;
  const input = Object.fromEntries(Object.entries(block.input).map(([key, value]) => [
    key,
    typeof value === 'string' && value.length > MAX_TOOL_INPUT_STRING_CHARS ? `${value.slice(0, MAX_TOOL_INPUT_STRING_CHARS)}…` : value,
  ]));
  const result = block.result && block.result.length > MAX_TOOL_RESULT_CHARS
    ? `${block.result.slice(0, MAX_TOOL_RESULT_CHARS)}…`
    : block.result;
  return { ...block, input, ...(result !== undefined ? { result } : {}) };
}

/** The record keeps each prompt as sent; replay lifts its `Attached files:`
 * and `Selected passages:` blocks back into cards, as the other runtimes'
 * history does, so a preview link is minted at read time. Turns that stopped
 * before producing a closing reply or notice (for example, a session closed
 * mid-turn) surface an explicit stopped notice on replay. */
function replayBlocks(blocks: readonly AntigravityHistoryBlock[]): AntigravityHistoryBlock[] {
  const out: AntigravityHistoryBlock[] = [];
  const existingIds = new Set(blocks.map((block) => block.id));
  let turnPendingReply = false;
  let noticeSeq = 0;

  const nextNoticeId = (): string => {
    let candidate = `replay-stopped-${noticeSeq++}`;
    while (existingIds.has(candidate)) candidate = `replay-stopped-${noticeSeq++}`;
    existingIds.add(candidate);
    return candidate;
  };

  const finalizeTurn = () => {
    if (turnPendingReply) {
      out.push({ kind: 'notice', id: nextNoticeId(), text: 'Stopped before finishing.' });
    }
    turnPendingReply = false;
  };

  for (const block of blocks) {
    if (block.kind === 'user') {
      finalizeTurn();
      turnPendingReply = true;
      const restored = restoreHistoryAttachments(block.text);
      out.push(restored.attachments.length
        ? { ...block, text: restored.text, attachments: restored.attachments }
        : block);
      continue;
    }
    out.push(block);
    if (block.kind === 'tool') {
      turnPendingReply = true;
    } else if (block.kind === 'assistant' || block.kind === 'notice') {
      turnPendingReply = false;
    }
  }
  finalizeTurn();
  return out;
}

/** Writes to one conversation apply in order; different conversations do
 * not wait for each other. */
const writes = new Map<string, Promise<void>>();

export interface AntigravityHistoryStore {
  /** Append one turn's blocks, creating the record on the first turn. */
  appendTurn(id: string, folder: string, blocks: AntigravityHistoryBlock[], title?: string): Promise<void>;
  /** The title a resumed conversation already carries. */
  title(id: string): string | null;
  /** Verify recorded folder ownership before resuming a known conversation. */
  folderCheck?(id: string, folder: string): 'match' | 'mismatch' | 'not-found';
  actions(): AgentHistoryActions;
}

export function createAntigravityHistoryStore(
  directoryOverride?: string,
  deps: AntigravityHistoryDeps = {},
): AntigravityHistoryStore {
  // Resolved per use, so app data moved after import (tests, a custom root) is honoured.
  const dir = () => directoryOverride ?? antigravityHistoryDirectory();
  const readFile = (file: string, encoding: BufferEncoding) =>
    (deps.readFileSync ?? fs.readFileSync)(file, encoding);
  const serialize = (id: string, write: () => void): Promise<void> => {
    const next = (writes.get(id) ?? Promise.resolve()).then(write, write);
    const settled = next.catch((error) => { log.warn(`Antigravity history write failed for ${id}:`, error); });
    writes.set(id, settled);
    void settled.finally(() => { if (writes.get(id) === settled) writes.delete(id); });
    return next;
  };

  const scoped = (id: string, folder: string): ConversationRecord => {
    const record = readRecordTolerant(recordFile(id, dir()), readFile);
    if (!record || !sameFolder(record.folder, folder)) throw new SessionNotFoundError();
    return record;
  };

  const scopedStrict = (id: string, folder: string): ConversationRecord => {
    const record = readRecordStrict(recordFile(id, dir()), id, folder, readFile);
    if (!record) throw new SessionNotFoundError();
    return record;
  };

  return {
    appendTurn(id, folder, blocks, title) {
      return serialize(id, () => {
        const file = recordFile(id, dir());
        const now = Date.now();
        const current = readRecordStrict(file, id, folder, readFile);
        const record: ConversationRecord = current
          ?? { version: 1, id, folder, title: '', createdAt: now, updatedAt: now, blocks: [] };
        if (!record.title && title) record.title = title;
        const existingIds = new Set(record.blocks.map((block) => block.id));
        const incoming = blocks
          .filter((block) => !existingIds.has(block.id))
          .map(bounded);
        if (current && incoming.length === 0) return;
        record.blocks.push(...incoming);
        record.updatedAt = now;
        writeFileAtomic(file, JSON.stringify(record));
      });
    },
    title(id) {
      if (!validId(id)) return null;
      return readRecordTolerant(recordFile(id, dir()), readFile)?.title || null;
    },
    folderCheck(id, folder) {
      if (!validId(id)) return 'not-found';
      const record = readRecordTolerant(recordFile(id, dir()), readFile);
      if (!record) return 'not-found';
      return sameFolder(record.folder, folder) ? 'match' : 'mismatch';
    },
    actions() {
      return {
        async list(folder) {
          let names: string[];
          const directory = dir();
          try { names = await fs.promises.readdir(directory); } catch { return []; }
          return names
            .filter((name) => name.endsWith('.json'))
            .map((name) => readRecordTolerant(path.join(directory, name), readFile))
            .filter((record): record is ConversationRecord => !!record && sameFolder(record.folder, folder))
            .map(toRow)
            .sort((a, b) => b.lastModified - a.lastModified);
        },
        async messages(id, folder) {
          return replayBlocks(scoped(id, folder).blocks);
        },
        async replay(id, folder) {
          return { protocol: 2, messages: replayBlocks(scoped(id, folder).blocks), effort: null };
        },
        async rename(id, title, folder) {
          scoped(id, folder);
          let row: AntigravitySessionRow | null = null;
          await serialize(id, () => {
            const record = scopedStrict(id, folder);
            record.title = title;
            record.manualTitle = true;
            writeFileAtomic(recordFile(id, dir()), JSON.stringify(record));
            row = toRow(record);
          });
          return row;
        },
        async remove(id, folder) {
          scoped(id, folder);
          await serialize(id, () => {
            scoped(id, folder);
            fs.rmSync(recordFile(id, dir()), { force: true });
          });
        },
      };
    },
  };
}

export const antigravityHistory = createAntigravityHistoryStore();
