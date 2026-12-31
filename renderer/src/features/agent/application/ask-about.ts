import type { AgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import { passageContextItem } from '@/features/agent/domain/context';
import { agentScopesEqual, type AgentScope } from '@/features/agent/domain/session';
import { isExternalSource } from '@/shared/domain/external-source';
import type { PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';

export interface AskAboutOptions {
  location?: PassageLocation | undefined;
  attachments?: readonly File[] | undefined;
}

/** Binds a passage of a document to the chat in its folder and moves the
 *  reader's caret to that chat's composer. A passage validates only against
 *  its own folder, so a chat about another folder gives way to a new one. An
 *  external file belongs to no folder, so its passage goes to the chat
 *  beside it. */
export function askAbout(
  workspace: AgentWorkspaceRuntime,
  source: SourceReference,
  quote: string,
  options?: AskAboutOptions,
): void {
  const item = passageContextItem(source, quote, options?.location);
  if (!item) return;
  const active = workspace.activeSession();
  const activeScope = active.store.getState().scope;
  let session = active;
  if (isExternalSource(source)) {
    if (activeScope.kind !== 'folder') session = workspace.newChat();
  } else {
    const scope: AgentScope = { kind: 'folder', path: source.folderPath };
    if (!agentScopesEqual(activeScope, scope)) session = workspace.newChat(undefined, scope);
  }
  session.addContext(item);
  if (options?.attachments && options.attachments.length > 0) {
    void session.attachFiles([...options.attachments], 'composer');
  }
  session.requestComposerFocus();
}
