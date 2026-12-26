import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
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
import { piPrompt } from './pi-attachments.ts';
import { PI_IMPORTED_TRANSCRIPT, piHistoryRoot, piSessionPath, piToolName, writePiSessionMetadata } from './pi-history-storage.ts';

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

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const imports = new Map<string, Promise<void>>();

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

function importMessage(manager: SessionManager, row: LegacyMessage, data: LegacyMessageData, parts: LegacyPart[], blocks: SessionBlock[]): void {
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
    const call: ToolCall = { type: 'toolCall', id: callID, name: tool, arguments: input };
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
      role: 'toolResult', toolCallId: callID, toolName: tool,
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

async function importDatabase(source: string, root: string, marker: string): Promise<void> {
  const [{ DatabaseSync }, { SessionManager }] = await Promise.all([
    import('node:sqlite'), import('@earendil-works/pi-coding-agent'),
  ]);
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  const database = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    const sessions = database.prepare('SELECT id, directory, title, time_created, time_updated, summary_diffs FROM session');
    const messages = database.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY id');
    const parts = database.prepare('SELECT data FROM part WHERE message_id = ? AND session_id = ? ORDER BY id');
    for (const chat of sessions.iterate() as Iterable<LegacyChat>) {
      if (!path.isAbsolute(chat.directory)) throw new Error('An OpenCode conversation has an invalid project directory.');
      const target = piSessionPath(chat.id, root);
      if (fs.existsSync(target)) continue;
      const temp = path.join(root, `.import-${randomUUID()}`);
      const manager = SessionManager.inMemory(chat.directory);
      const blocks: SessionBlock[] = [];
      const messageDiffs: Record<string, unknown>[] = [];
      for (const row of messages.iterate(chat.id) as Iterable<LegacyMessage>) {
        const data = JSON.parse(row.data) as LegacyMessageData;
        const content = (parts.all(row.id, chat.id) as { data: string }[]).map(part => JSON.parse(part.data) as LegacyPart);
        importMessage(manager, row, data, content, blocks);
        if (data.role === 'user' && Array.isArray(data.summary?.diffs)) messageDiffs.push(...data.summary.diffs);
      }
      const sessionDiffs = chat.summary_diffs ? JSON.parse(chat.summary_diffs) as unknown : undefined;
      importDiffs(blocks, Array.isArray(sessionDiffs) && sessionDiffs.length ? sessionDiffs : messageDiffs);
      manager.appendCustomEntry(PI_IMPORTED_TRANSCRIPT, blocks);
      const header = { ...manager.getHeader(), timestamp: new Date(chat.time_created).toISOString() };
      try {
        writePiSessionMetadata(temp, {
          id: chat.id, title: chat.title, lastModified: chat.time_updated, cwd: chat.directory,
          hasContent: chat.title !== 'New Chat' || blocks.length > 0,
        });
        writeFileAtomic(path.join(temp, 'session.jsonl'),
          [header, ...manager.getEntries()].map(entry => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
        fs.renameSync(temp, target);
      } finally { fs.rmSync(temp, { recursive: true, force: true }); }
      await yieldToHost();
    }
    writeFileAtomic(marker, '1\n', { mode: 0o600 });
  } finally { database.close(); }
}
