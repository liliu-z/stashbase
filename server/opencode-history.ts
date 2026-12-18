import type { FileDiff, Message, Part, Session } from '@opencode-ai/sdk';
import type { SessionBlock, SessionInfo } from '../shared/agent-sessions.ts';
import type { AgentHistoryActions } from './agent-contract.ts';
import { historyImageAttachment, restoreHistoryAttachments } from './agent-history-attachments.ts';
import { nativeErrorMessage, normalizeOpenCodeToolName } from './opencode-event-translator.ts';
import { openCodeClient, openCodeDirectoryMatchesScope } from './opencode-runtime.ts';
import { isTransientAttachmentPath } from './transient-attachments.ts';

const DATA_REQUEST = { throwOnError: true as const };

export function openCodeSessionHasContent(
  session: Pick<Session, 'title'>,
  messageCount: number,
): boolean {
  return session.title !== 'New Chat' || messageCount > 0;
}

function sessionInfo(session: Session, hasContent = session.title !== 'New Chat'): SessionInfo {
  return {
    id: session.id,
    title: session.title,
    lastModified: session.time.updated,
    hasContent,
    cwd: session.directory,
  };
}

function textOf(parts: Part[], type: 'text' | 'reasoning'): string {
  return parts.filter((part): part is Extract<Part, { type: typeof type }> => part.type === type)
    .map((part) => part.text)
    .join('');
}

/** One stored message as transcript blocks. A prompt's generated context
 * suffixes return to chips, as they do for the other runtimes' history. */
export function blocksForMessage(info: Message, parts: Part[]): SessionBlock[] {
  const blocks: SessionBlock[] = [];
  if (info.role === 'user') {
    const restored = restoreHistoryAttachments(textOf(parts.filter((part) => part.type !== 'text' || !part.synthetic), 'text'));
    for (const part of parts) {
      if (part.type !== 'file' || part.source?.type !== 'file') continue;
      const reference = part.source.path;
      if (!isTransientAttachmentPath(reference) || restored.attachments.some(item => item.path === reference)) continue;
      restored.attachments.push(historyImageAttachment(reference) ?? { path: reference, name: part.filename ?? reference.split(/[\\/]/).at(-1)! });
    }
    if (restored.text || restored.attachments.length) {
      blocks.push({
        kind: 'user',
        id: info.id,
        text: restored.text,
        ...(restored.attachments.length ? { attachments: restored.attachments } : {}),
      });
    }
    return blocks;
  }
  if (info.role === 'assistant' && info.summary) return blocks;
  const reasoning = textOf(parts, 'reasoning');
  if (reasoning) blocks.push({ kind: 'thinking', id: `${info.id}:reasoning`, text: reasoning });
  const text = textOf(parts, 'text');
  if (text) blocks.push({ kind: 'assistant', id: `${info.id}:text`, text });
  let hadIncompleteTool = false;
  for (const part of parts) {
    if (part.type !== 'tool') continue;
    if (part.state.status === 'pending') {
      hadIncompleteTool = true;
      continue;
    }
    if (part.state.status === 'running') {
      hadIncompleteTool = true;
      blocks.push({
        kind: 'tool',
        id: part.callID,
        name: normalizeOpenCodeToolName(part.tool),
        input: part.state.input,
        status: 'cancelled',
      });
      continue;
    }
    blocks.push({
      kind: 'tool',
      id: part.callID,
      name: normalizeOpenCodeToolName(part.tool),
      input: part.state.input,
      status: part.state.status === 'error'
        ? info.error?.name === 'MessageAbortedError' && part.state.error === 'Tool execution aborted' ? 'cancelled' : 'error'
        : 'done',
      result: part.state.status === 'error' ? part.state.error : part.state.output,
    });
  }
  if (info.role === 'assistant') {
    if (info.error) {
      blocks.push({
        kind: 'notice',
        id: `${info.id}:stopped`,
        text: info.error.name === 'MessageAbortedError'
          ? 'Stopped.'
          : `Stopped — ${nativeErrorMessage(info.error)}`,
      });
    } else if (
      info.finish === 'unknown'
      || info.finish === 'error'
      || hadIncompleteTool
      || (info.time !== undefined && info.time.completed === undefined)
    ) {
      blocks.push({
        kind: 'notice',
        id: `${info.id}:stopped`,
        text: 'Stopped before finishing.',
      });
    }
  }
  return blocks;
}

function blocksForDiffs(diffs: FileDiff[]): SessionBlock[] {
  return diffs.map((diff, index) => ({
    kind: 'tool',
    id: `diff:history:${index}:${diff.file}`,
    name: 'FileDiff',
    input: {
      path: diff.file,
      before: diff.before,
      after: diff.after,
      additions: diff.additions,
      deletions: diff.deletions,
    },
    status: 'done',
  }));
}

export function sessionMessagesToBlocks(
  messages: ReadonlyArray<{ info: Message; parts: Part[] }>,
  diffs: FileDiff[] = [],
): SessionBlock[] {
  const blocks: SessionBlock[] = [];
  for (let index = 0; index < messages.length; index++) {
    const { info, parts } = messages[index]!;
    const current = blocksForMessage(info, parts);
    blocks.push(...current);
    const orphanedUser = info.role === 'user' && current.length > 0;
    const orphanedTools = info.role === 'assistant' && !info.summary && info.finish === 'tool-calls';
    if (!orphanedUser && !orphanedTools) continue;
    if (current.some((block) => block.kind === 'notice')) continue;
    // If a turn ended right after a user prompt or tool calls (no subsequent
    // non-summary assistant step before the next user message or end of
    // history), it disconnected or stopped before producing a final reply.
    let nextStep: Message | undefined;
    for (let lookahead = index + 1; lookahead < messages.length; lookahead++) {
      const candidate = messages[lookahead]!.info;
      if (candidate.role === 'assistant' && candidate.summary) continue;
      nextStep = candidate;
      break;
    }
    if (!nextStep || nextStep.role === 'user') {
      blocks.push({
        kind: 'notice',
        id: `${info.id}:stopped`,
        text: 'Stopped before finishing.',
      });
    }
  }
  const diffBlocks = blocksForDiffs(diffs);
  if (diffBlocks.length === 0) return blocks;
  if (blocks.at(-1)?.kind === 'notice') {
    const trailingNotice = blocks.pop()!;
    return [...blocks, ...diffBlocks, trailingNotice];
  }
  return [...blocks, ...diffBlocks];
}

async function sessionBlocks(
  client: Awaited<ReturnType<typeof openCodeClient>>,
  id: string,
): Promise<SessionBlock[]> {
  const [messages, diffs] = await Promise.all([
    client.session.messages({ ...DATA_REQUEST, path: { id } }),
    client.session.diff({ ...DATA_REQUEST, path: { id } }),
  ]);
  return sessionMessagesToBlocks(messages.data, diffs.data);
}

async function clientFor(folder: string, retryStartup = false) {
  if (!folder) throw new Error('Open a project before reading chat history.');
  const cwd = folder;
  return { client: await openCodeClient(cwd, retryStartup), cwd };
}

async function assertSessionInScope(
  client: Awaited<ReturnType<typeof openCodeClient>>,
  id: string,
  cwd: string,
): Promise<Session> {
  const response = await client.session.get({ ...DATA_REQUEST, path: { id } });
  if (!await openCodeDirectoryMatchesScope(response.data.directory, cwd)) {
    throw new Error('The OpenCode session does not belong to this Chat scope.');
  }
  return response.data;
}

export function openCodeHistoryActions(): AgentHistoryActions {
  return {
    async list(folder) {
      const { client, cwd } = await clientFor(folder, true);
      const list = await client.session.list(DATA_REQUEST);
      const scoped = await Promise.all(list.data.map(async (session) =>
        await openCodeDirectoryMatchesScope(session.directory, cwd) ? session : null));
      return Promise.all(
        scoped
          .filter((session) => session !== null)
          .map(async (session) => {
            if (session.title !== 'New Chat') return sessionInfo(session, true);
            try {
              const messages = await client.session.messages({
                ...DATA_REQUEST,
                path: { id: session.id },
              });
              return sessionInfo(
                session,
                openCodeSessionHasContent(session, messages.data.length),
              );
            } catch {
              // A failed content probe must not hide a potentially valuable
              // conversation. Keep it visible until a later listing resolves.
              return sessionInfo(session, true);
            }
          }),
      );
    },
    async messages(id, folder) {
      const { client, cwd } = await clientFor(folder);
      await assertSessionInScope(client, id, cwd);
      return sessionBlocks(client, id);
    },
    async replay(id, folder) {
      const { client, cwd } = await clientFor(folder);
      await assertSessionInScope(client, id, cwd);
      return {
        protocol: 2,
        messages: await sessionBlocks(client, id),
        effort: null,
      };
    },
    async rename(id, title, folder) {
      const { client, cwd } = await clientFor(folder);
      await assertSessionInScope(client, id, cwd);
      const updated = await client.session.update({ ...DATA_REQUEST, path: { id }, body: { title } });
      return sessionInfo(updated.data, true);
    },
    async remove(id, folder) {
      const { client, cwd } = await clientFor(folder);
      await assertSessionInScope(client, id, cwd);
      await client.session.delete({ ...DATA_REQUEST, path: { id } });
    },
  };
}
