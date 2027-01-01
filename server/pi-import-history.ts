import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import type { AssistantMessage, ImageContent, JsonObject, TextContent, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionBlock } from '../shared/agent-sessions.ts';
import { MAX_ATTACH_FILE_BYTES } from '../shared/protocols/http/agent-context.ts';
import type { PreparedAgentAttachment } from './agent-attachments.ts';
import { historyImageAttachment, restoreHistoryAttachments } from './agent-history-attachments.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { DEFAULT_HOSTED_AGENT_PROFILE } from './hosted-agent-models.ts';
import { appDataRoot } from './local-data.ts';
import { logger } from './log.ts';
import { piPrompt } from './pi-attachments.ts';
import { isPiSessionId, PI_IMPORTED_TRANSCRIPT, piHistoryRoot, piSessionPath, piToolName, writePiSessionMetadata } from './pi-history-storage.ts';

type LegacyChat = {
  id: string;
  directory: string;
  title: string;
  time_created: number;
  time_updated: number;
  summary_diffs: string | null;
};

type LegacyMessage = {
  id: string;
  time_created: number;
  data: string;
};

interface LegacyMessageData {
  role?: string;
  error?: { name?: string };
  modelID?: string;
  summary?: { diffs?: Record<string, unknown>[] };
}

interface LegacyPart {
  type: string;
  text?: string;
  synthetic?: boolean;
  mime?: string;
  url?: string;
  filename?: string;
  source?: { type?: string; path?: string };
  tool?: string;
  callID?: string;
  state?: { status?: string; input?: JsonObject; output?: string; error?: string; attachments?: LegacyPart[] };
}

const log = logger('pi-import-history');
const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const imports = new Map<string, Promise<void>>();

function safeJsonParse<T>(raw: string): T | undefined {
  try { return JSON.parse(raw) as T; }
  catch { return undefined; }
}

function isTransientSqliteError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'errcode' in error
    ? Number((error as { errcode?: unknown }).errcode)
    : undefined;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return code === 5 || code === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(message);
}

/** Only decode bytes actually persisted in the private OpenCode transcript.
 * Source metadata is for display; importing history must never open its paths. */
function legacyAttachment(part: LegacyPart, limit = Number.POSITIVE_INFINITY): PreparedAgentAttachment | undefined {
  if (part.type !== 'file' || typeof part.mime !== 'string' || typeof part.url !== 'string') return;
  const prefix = `data:${part.mime};base64,`;
  if (!part.url.startsWith(prefix)) return;
  const encoded = part.url.slice(prefix.length);
  if (Buffer.byteLength(encoded, 'base64') > limit) return;
  const filename = part.filename ?? 'Attachment';
  const reference = part.source?.type === 'file' ? part.source.path ?? filename : filename;
  return { path: reference, filename, mime: part.mime, bytes: Buffer.from(encoded, 'base64') };
}

const ANTHROPIC_TOOL_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/** Normalize legacy tool call IDs so resumed OpenCode chats satisfy Anthropic's
 *  strict `^[a-zA-Z0-9_-]{1,64}$` tool_use_id constraint. */
function sanitizeImportedToolCallId(rawId: string, used: Map<string, string>): string {
  const existing = used.get(rawId);
  if (existing) return existing;
  if (ANTHROPIC_TOOL_ID_RE.test(rawId)) {
    used.set(rawId, rawId);
    return rawId;
  }
  const hash = createHash('sha256').update(rawId).digest('hex').slice(0, 12);
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
  const normalized = `${cleaned.slice(0, 64 - 1 - hash.length)}_${hash}`;
  used.set(rawId, normalized);
  return normalized;
}

function importMessage(manager: SessionManager, row: LegacyMessage, data: LegacyMessageData, parts: LegacyPart[], blocks: SessionBlock[], toolIdMap: Map<string, string>): void {
  const text = (type: string) => parts.flatMap(part =>
    part.type === type && !part.synthetic && typeof part.text === 'string' ? [part.text] : []).join('');
  const timestamp = row.time_created;
  if (data.role === 'user') {
    const original = text('text');
    const restored = restoreHistoryAttachments(original);
    const attachments = parts.flatMap(part => {
      const attachment = legacyAttachment(part);
      return attachment ? [attachment] : [];
    });
    for (const attachment of attachments) {
      if (!restored.attachments.some(item => item.path === attachment.path)) {
        restored.attachments.push(historyImageAttachment(attachment.path) ?? { path: attachment.path, name: attachment.filename });
      }
    }
    if (restored.text || restored.attachments.length) {
      blocks.push({ kind: 'user', id: row.id, text: restored.text, at: timestamp,
        ...(restored.attachments.length ? { attachments: restored.attachments } : {}) });
    }
    // OpenCode may turn a text attachment into a synthetic text part. It was
    // excluded from the old transcript, but remains part of the model context.
    const modelText = parts.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join('\n');
    const prompt = piPrompt(manager, modelText, attachments);
    const content: (TextContent | ImageContent)[] = [{ type: 'text', text: prompt.text }, ...prompt.images];
    manager.appendMessage({ role: 'user', content, timestamp });
    return;
  }
  if (data.role !== 'assistant') return;
  const reasoning = text('reasoning');
  if (reasoning) blocks.push({ kind: 'thinking', id: `${row.id}:reasoning`, text: reasoning });
  const prose = text('text');
  if (prose) blocks.push({ kind: 'assistant', id: `${row.id}:text`, text: prose, at: timestamp });
  const content: AssistantMessage['content'] = prose ? [{ type: 'text', text: prose }] : [];
  const toolMessages: ToolResultMessage[] = [];
  const toolPdfs: PreparedAgentAttachment[] = [];
  let toolMediaRemaining = MAX_ATTACH_FILE_BYTES;
  for (const { type, tool, callID, state } of parts) {
    if (type !== 'tool' || !tool || !callID || !state) continue;
    if (state.status !== 'completed' && state.status !== 'error') continue;
    const result = state.output ?? state.error;
    const status = state.status === 'completed' ? 'done'
      : data.error?.name === 'MessageAbortedError' && state.error === 'Tool execution aborted' ? 'cancelled' : 'error';
    const input = state.input ?? {};
    blocks.push({ kind: 'tool', id: callID, name: piToolName(tool), input, status,
      ...(result === undefined ? {} : { result }) });
    if (status === 'cancelled') continue;
    const safeCallId = sanitizeImportedToolCallId(callID, toolIdMap);
    const call: ToolCall = { type: 'toolCall', id: safeCallId, name: tool, arguments: input };
    content.push(call);
    const resultContent: ToolResultMessage['content'] = [{ type: 'text', text: result ?? '' }];
    // Native OpenCode Read stores images and PDFs on the completed tool state.
    // Pi supports image tool results directly. For PDFs retain the same
    // private persisted bytes using the provider's existing user PDF bridge.
    for (const part of state.attachments ?? []) {
      const attachment = legacyAttachment(part, toolMediaRemaining);
      if (!attachment) {
        resultContent.push({ type: 'text', text: `Saved attachment ${part.filename ?? 'from the tool result'} could not be restored from the previous history.` });
        continue;
      }
      toolMediaRemaining -= attachment.bytes.length;
      if (attachment.mime.startsWith('image/')) resultContent.push({ type: 'image', mimeType: attachment.mime, data: attachment.bytes.toString('base64') });
      else if (attachment.mime === 'application/pdf') toolPdfs.push(attachment);
      else if (attachment.mime.startsWith('text/')) resultContent.push({ type: 'text', text: `Attached text from ${attachment.filename}:\n\n${attachment.bytes.toString('utf8')}` });
      else resultContent.push({ type: 'text', text: `Saved attachment ${attachment.filename} has an unsupported media type.` });
    }
    toolMessages.push({
      role: 'toolResult', toolCallId: safeCallId, toolName: tool,
      content: resultContent, isError: status === 'error', timestamp,
    });
  }
  if (content.length) manager.appendMessage({
    role: 'assistant', api: 'openai-completions', provider: 'stashbase',
    model: data.modelID ?? DEFAULT_HOSTED_AGENT_PROFILE, usage: NO_USAGE,
    stopReason: toolMessages.length ? 'toolUse' : 'stop', content, timestamp,
  });
  for (const message of toolMessages) manager.appendMessage(message);
  if (toolPdfs.length) {
    const prompt = piPrompt(manager, 'Attached PDFs from the previous tool results:', toolPdfs);
    manager.appendMessage({ role: 'user', content: [{ type: 'text', text: prompt.text }], timestamp });
  }
}

function importDiffs(blocks: SessionBlock[], diffs: Record<string, unknown>[]): void {
  for (const [index, { file, path, before, after, additions, deletions, patch, status }] of diffs.entries()) {
    const filename = file ?? path;
    if (typeof filename !== 'string') continue;
    // Native 1.18.19 snapshots use unified patches. Use the shared patch
    // representation already understood by the transcript rather than inventing
    // full before/after file contents that the stored patch never captured.
    if (typeof patch === 'string') {
      blocks.push({ kind: 'tool', id: `diff:history:${index}:${filename}`, name: 'File change',
        input: { changes: [{ path: filename, kind: status, diff: patch, additions, deletions }] }, status: 'done' });
      continue;
    }
    blocks.push({ kind: 'tool', id: `diff:history:${index}:${filename}`, name: 'FileDiff',
      input: { path: filename, before, after, additions, deletions }, status: 'done' });
  }
}

/** One-time import of the app-private SQLite schema written by OpenCode 1.18.19. */
export function importOpenCodeHistory(): Promise<void> {
  const root = piHistoryRoot();
  const marker = path.join(root, '.opencode-import-complete');
  const source = path.join(appDataRoot(), 'opencode', 'data', 'opencode', 'opencode.db');
  if (fs.existsSync(marker) || !fs.existsSync(source)) return Promise.resolve();
  const pending = imports.get(root);
  if (pending) return pending;
  const work = importDatabase(source, root, marker).finally(() => { imports.delete(root); });
  imports.set(root, work);
  return work;
}

async function openLegacyDatabase(source: string, root: string): Promise<{
  database: import('node:sqlite').DatabaseSync;
  cleanup(): void;
}> {
  const { DatabaseSync } = await import('node:sqlite');
  const hasWal = fs.existsSync(`${source}-wal`);
  if (!hasWal) {
    return {
      database: new DatabaseSync(source, { readOnly: true, timeout: 5000 }),
      cleanup() {},
    };
  }
  // An uncheckpointed WAL database (for example after an unclean OpenCode exit)
  // may refuse read-only opens or fail to see WAL frames without creating -shm.
  // Copy the database files into a private scratch directory so SQLite can read
  // the full WAL state without ever modifying the original database.
  const scratch = path.join(root, `.import-db-${randomUUID()}`);
  fs.mkdirSync(scratch, { mode: 0o700, recursive: true });
  const copy = path.join(scratch, 'opencode.db');
  try {
    fs.copyFileSync(source, copy);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${source}${suffix}`)) fs.copyFileSync(`${source}${suffix}`, `${copy}${suffix}`);
    }
    const database = new DatabaseSync(copy, { timeout: 5000 });
    return {
      database,
      cleanup() { fs.rmSync(scratch, { recursive: true, force: true }); },
    };
  } catch (error) {
    fs.rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}

async function importDatabase(source: string, root: string, marker: string): Promise<void> {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  let handle: Awaited<ReturnType<typeof openLegacyDatabase>>;
  try {
    handle = await openLegacyDatabase(source, root);
  } catch (error) {
    log.warn('Could not open legacy OpenCode database for migration:', error);
    if (!isTransientSqliteError(error)) writeFileAtomic(marker, '1\n', { mode: 0o600 });
    return;
  }
  const { database, cleanup } = handle;
  try {
    const tables = new Set(
      (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map(row => row.name),
    );
    if (!tables.has('session') || !tables.has('message') || !tables.has('part')) {
      log.warn('Legacy OpenCode database is missing expected tables; skipping migration.');
      writeFileAtomic(marker, '1\n', { mode: 0o600 });
      return;
    }
    const sessionColumns = new Set(
      (database.prepare('PRAGMA table_info(session)').all() as { name: string }[]).map(col => col.name),
    );
    const summaryDiffsColumn = sessionColumns.has('summary_diffs') ? 'summary_diffs' : 'NULL AS summary_diffs';
    const sessions = database.prepare(`SELECT id, directory, title, time_created, time_updated, ${summaryDiffsColumn} FROM session`);
    const messages = database.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY id');
    const parts = database.prepare('SELECT data FROM part WHERE message_id = ? AND session_id = ? ORDER BY id');
    for (const chat of sessions.iterate() as Iterable<LegacyChat>) {
      if (typeof chat.id !== 'string' || !isPiSessionId(chat.id)) {
        log.warn('Skipping legacy OpenCode conversation with invalid ID.');
        continue;
      }
      if (typeof chat.directory !== 'string' || !path.isAbsolute(chat.directory)) {
        log.warn(`Skipping legacy OpenCode conversation ${chat.id} with invalid project directory.`);
        continue;
      }
      const target = piSessionPath(chat.id, root);
      if (fs.existsSync(target)) continue;
      const temp = path.join(root, `.import-${randomUUID()}`);
      try {
        const manager = SessionManager.inMemory(chat.directory);
        const blocks: SessionBlock[] = [];
        const messageDiffs: Record<string, unknown>[] = [];
        const toolIdMap = new Map<string, string>();
        for (const row of messages.iterate(chat.id) as Iterable<LegacyMessage>) {
          const data = typeof row.data === 'string' ? safeJsonParse<LegacyMessageData>(row.data) : undefined;
          if (!data || typeof data !== 'object') continue;
          const content = (parts.all(row.id, chat.id) as { data: unknown }[]).flatMap(part => {
            const parsed = typeof part.data === 'string' ? safeJsonParse<LegacyPart>(part.data) : undefined;
            return parsed && typeof parsed === 'object' ? [parsed] : [];
          });
          importMessage(manager, row, data, content, blocks, toolIdMap);
          if (data.role === 'user' && Array.isArray(data.summary?.diffs)) messageDiffs.push(...data.summary.diffs);
        }
        const sessionDiffs = typeof chat.summary_diffs === 'string'
          ? safeJsonParse<unknown>(chat.summary_diffs) : undefined;
        importDiffs(blocks, Array.isArray(sessionDiffs) && sessionDiffs.length ? sessionDiffs : messageDiffs);
        manager.appendCustomEntry(PI_IMPORTED_TRANSCRIPT, blocks);
        const createdMs = Number.isFinite(chat.time_created) ? chat.time_created : Date.now();
        const updatedMs = Number.isFinite(chat.time_updated) ? chat.time_updated : createdMs;
        const title = typeof chat.title === 'string' && chat.title.trim() ? chat.title : 'New Chat';
        const header = { ...manager.getHeader(), timestamp: new Date(createdMs).toISOString() };
        writePiSessionMetadata(temp, {
          id: chat.id, title, lastModified: updatedMs, cwd: chat.directory,
          hasContent: title !== 'New Chat' || blocks.length > 0,
        });
        writeFileAtomic(path.join(temp, 'session.jsonl'),
          [header, ...manager.getEntries()].map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
        fs.renameSync(temp, target);
      } catch (error) {
        log.warn(`Skipping legacy OpenCode conversation ${chat.id} during migration:`, error);
      } finally { fs.rmSync(temp, { recursive: true, force: true }); }
      await yieldToHost();
    }
    writeFileAtomic(marker, '1\n', { mode: 0o600 });
  } catch (error) {
    log.warn('Legacy OpenCode history migration failed; continuing without blocking chats:', error);
    if (!isTransientSqliteError(error)) {
      try { writeFileAtomic(marker, '1\n', { mode: 0o600 }); } catch { /* best-effort */ }
    }
  } finally {
    try { database.close(); } catch { /* best-effort */ }
    cleanup();
  }
}
