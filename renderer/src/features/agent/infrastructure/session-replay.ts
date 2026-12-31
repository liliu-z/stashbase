import {
  addContextItem,
  passageContextItem,
  type AgentContextItem,
} from '@/features/agent/domain/context';
import { fileContextItem } from '@/features/agent/domain/draft-context';
import { changedSource } from '@/features/agent/domain/file-change';
import type { AgentScope } from '@/features/agent/domain/session';
import type { AgentTranscriptBlock } from '@/features/agent/domain/session-transcript';
import type { AgentSessionBlockWire } from '@/protocols/http/agent-sessions';

/** One replayed block in the feature's terms. Image previews are server
 *  routes, absolutized here where the origin is known. Project files and
 *  selected passages inside the chat's folder replay as bound context, so they
 *  keep their chip or tile and remain reusable on edit; uploads and paths
 *  outside the folder stay transient attachments. */
export function replayedBlock(
  block: AgentSessionBlockWire,
  scope: AgentScope,
  serverOrigin: string,
): AgentTranscriptBlock {
  if (block.kind !== 'user' || !block.attachments) return block;
  const attachments = block.attachments.map(({ location, quote, ...attachment }) => ({
    attachment: attachment.previewUrl
      ? { ...attachment, previewUrl: new URL(attachment.previewUrl, serverOrigin).href }
      : attachment,
    location,
    quote,
  }));
  let context: AgentContextItem[] = [];
  for (const { attachment, location, quote } of attachments) {
    const source = attachment.previewUrl ? null : changedSource(scope, attachment.path);
    const transient: AgentContextItem = {
      dims: attachment.dims,
      kind: 'transient',
      name: attachment.name,
      path: attachment.path,
      previewUrl: attachment.previewUrl,
    };
    const item =
      quote !== undefined
        ? ((source ? passageContextItem(source, quote, location) : null) ?? transient)
        : source
          ? fileContextItem(source)
          : transient;
    context = addContextItem(context, item);
  }
  if (!context.some((item) => item.kind !== 'transient')) {
    return { ...block, attachments: attachments.map(({ attachment }) => attachment) };
  }
  const { attachments: _replayed, ...rest } = block;
  return { ...rest, context };
}
