import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { SessionBlock, SessionInfo } from '../shared/agent-sessions.ts';
import type { AgentHistoryActions } from './agent-contract.ts';
import { restoreHistoryAttachments } from './agent-history-attachments.ts';
import { filesystemPath } from './filesystem-path.ts';
import { logger } from './log.ts';
import { piPromptAttachmentId, piPromptDetails } from './pi-attachments.ts';
import { isPiSessionId, PI_DIFF_ENTRY, PI_IMPORTED_TRANSCRIPT, piHistoryRoot, piSessionPath,
  piToolName, readPiSessionMetadata, writePiSessionMetadata } from './pi-history-storage.ts';
export { PI_DIFF_ENTRY, piHistoryRoot, piSessionPath, piToolName } from './pi-history-storage.ts';

interface ConversationOwner {
  manager?: SessionManager;
  retire(): Promise<void>;
  renamed(title: string): void;
}
const log = logger('pi-history');
const active = new Map<string, ConversationOwner>();
const removing = new Set<string>();
function projectSession(id: string, folder: string): SessionInfo {
  const info = readPiSessionMetadata(piSessionPath(id));
  if (!info.cwd || !filesystemPath.equal(info.cwd, folder)) {
    throw new Error('This StashBase Agent conversation does not belong to this project.');
  }
  return info;
}

async function openManager(id: string, folder: string): Promise<SessionManager> {
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  const directory = piSessionPath(id);
  const file = path.join(directory, 'session.jsonl');
  const manager = fs.existsSync(file) ? SessionManager.open(file, directory) : SessionManager.open(file, directory, folder);
  if (!filesystemPath.equal(manager.getCwd(), folder)) {
    throw new Error('This StashBase Agent conversation does not belong to this project.');
  }
  return manager;
}

export async function openPiConversation(folder: string, resume: string | undefined, owner: ConversationOwner) {
  if (resume) await readyHistory();
  const id = resume ?? randomUUID();
  const directory = piSessionPath(id);
  if (removing.has(directory) || active.has(directory)) throw new Error('This StashBase Agent conversation is already open in another chat.');
  active.set(directory, owner);
  try {
    const info = resume ? projectSession(id, folder)
      : { id, title: 'New Chat', lastModified: Date.now(), cwd: folder, hasContent: false };
    const manager = await openManager(id, folder);
    if (!resume) writePiSessionMetadata(directory, info);
    owner.manager = manager;
    return {
      info, manager,
      update(title?: string, hasContent?: boolean): SessionInfo {
        const previous = readPiSessionMetadata(directory);
        const current = { ...previous, lastModified: Date.now(), hasContent: hasContent || previous.hasContent,
          ...(title && previous.title === 'New Chat' ? { title } : {}) };
        writePiSessionMetadata(directory, current);
        return current;
      },
      close() { if (active.get(directory) === owner) active.delete(directory); },
    };
  } catch (error) {
    active.delete(directory);
    throw error;
  }
}

function piTranscript(manager: SessionManager): SessionBlock[] {
  const attachments = piPromptDetails(manager);
  const tools = new Map<string, Extract<SessionBlock, { kind: 'tool' }>>();
  const branch = manager.getBranch();
  const importIndex = branch.findIndex(entry => entry.type === 'custom' && entry.customType === PI_IMPORTED_TRANSCRIPT);
  const imported = branch[importIndex];
  const blocks: SessionBlock[] = imported?.type === 'custom' && Array.isArray(imported.data) ? [...imported.data] : [];
  for (const entry of branch.slice(importIndex + 1)) {
    if (entry.type === 'custom' && entry.customType === PI_DIFF_ENTRY) {
      blocks.push({ kind: 'tool', id: entry.id, name: 'FileDiff', input: entry.data as Record<string, unknown>, status: 'done' });
    }
    if (entry.type !== 'message') continue;
    const { message } = entry;
    if (message.role === 'user') {
      const text = typeof message.content === 'string' ? message.content
        : message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
      const reference = piPromptAttachmentId(text);
      const data = reference ? attachments.get(reference) : undefined;
      const restored = restoreHistoryAttachments(data?.text ?? text);
      for (const attachment of data?.attachments ?? []) {
        if (!restored.attachments.some(item => item.path === attachment.path)) restored.attachments.push(attachment);
      }
      if (restored.text || restored.attachments.length) {
        blocks.push({ kind: 'user', id: entry.id, text: restored.text, at: message.timestamp,
          ...(restored.attachments.length ? { attachments: restored.attachments } : {}) });
      }
    }
    if (message.role === 'assistant') {
      for (const [index, part] of message.content.entries()) {
        const id = `${entry.id}:${index}`;
        if (part.type === 'text' && part.text) blocks.push({ kind: 'assistant', id, text: part.text, at: message.timestamp });
        if (part.type === 'thinking' && part.thinking) blocks.push({ kind: 'thinking', id, text: part.thinking });
        if (part.type === 'toolCall') {
          const tool = { kind: 'tool' as const, id: part.id, name: piToolName(part.name), input: part.arguments,
            status: 'cancelled' as const };
          tools.set(part.id, tool);
          blocks.push(tool);
        }
      }
    }
    if (message.role === 'toolResult') {
      const tool = tools.get(message.toolCallId);
      if (tool) {
        tool.result = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
        tool.status = message.isError ? (/abort|cancel/i.test(tool.result) ? 'cancelled' : 'error') : 'done';
      }
    }
  }
  return blocks;
}

async function readyHistory(): Promise<void> {
  const { importOpenCodeHistory } = await import('./pi-import-history.ts');
  await importOpenCodeHistory();
}

export function piHistoryActions(): AgentHistoryActions {
  async function messages(id: string, folder: string): Promise<SessionBlock[]> {
    await readyHistory();
    projectSession(id, folder);
    const manager = active.get(piSessionPath(id))?.manager ?? await openManager(id, folder);
    return piTranscript(manager);
  }

  return {
    async list(folder) {
      await readyHistory();
      const root = piHistoryRoot();
      if (!fs.existsSync(root)) return [];
      const entries = fs.readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && isPiSessionId(entry.name));
      const sessions: SessionInfo[] = [];
      for (const entry of entries) {
        try {
          const info = readPiSessionMetadata(path.join(root, entry.name));
          if (info.cwd && filesystemPath.equal(info.cwd, folder)) sessions.push(info);
        } catch (error) {
          log.warn(`Skipping unreadable StashBase Agent conversation metadata ${entry.name}:`, error);
        }
      }
      return sessions.sort((left, right) => right.lastModified - left.lastModified);
    },
    messages,
    async replay(id, folder) { return { protocol: 2, messages: await messages(id, folder), effort: null }; },
    async rename(id, title, folder) {
      await readyHistory();
      const info = { ...projectSession(id, folder), title, hasContent: true, lastModified: Date.now() };
      const directory = piSessionPath(id);
      if (removing.has(directory)) throw new Error('This conversation is being removed.');
      writePiSessionMetadata(directory, info);
      active.get(directory)?.renamed(title);
      return info;
    },
    async remove(id, folder) {
      await readyHistory();
      projectSession(id, folder);
      const directory = piSessionPath(id);
      if (removing.has(directory)) throw new Error('This conversation is already being removed.');
      removing.add(directory);
      try {
        await active.get(directory)?.retire();
        const retired = path.join(piHistoryRoot(), `.deleted-${randomUUID()}`);
        fs.renameSync(directory, retired);
        fs.rmSync(retired, { recursive: true });
      } finally { removing.delete(directory); }
    },
  };
}
