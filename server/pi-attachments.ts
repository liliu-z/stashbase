import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssistantMessage, ImageContent, ToolResultMessage } from '@earendil-works/pi-ai';
import type { SessionBoundaryDraft, SessionManager } from '@earendil-works/pi-coding-agent';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { MAX_AGENT_ATTACHMENT_BYTES, MAX_AGENT_PDF_PAGES, type PreparedAgentAttachment } from './agent-attachments.ts';
import { historyImageAttachment, type RestoredAttachment } from './agent-history-attachments.ts';
import { filesystemPath } from './filesystem-path.ts';
import { countPdfPages } from './pdf-page-count.ts';

const PI_PROMPT_ENTRY = 'stashbase-prompt';
const PI_RETIRED_PDF_ENTRY = 'stashbase-retired-pdfs';
const MARKER = /\n\n\[StashBase attachment reference ([\da-f-]{36})\]$/u;
const SYNTHETIC_TOOL_IMAGE_TEXT = 'Attached image(s) from tool result:';

interface PiPromptDetails {
  id: string;
  text: string;
  attachments: RestoredAttachment[];
  pdfs: { filename: string; data: string }[];
}

export function piPrompt(
  manager: SessionManager, text: string, attachments: readonly PreparedAgentAttachment[],
): { text: string; images: ImageContent[] } {
  if (!attachments.length) return { text, images: [] };
  const details: PiPromptDetails = { id: randomUUID(), text, attachments: [], pdfs: [] };
  const images: ImageContent[] = [];
  const additions: string[] = [];
  for (const { path, filename, mime, bytes } of attachments) {
    details.attachments.push(historyImageAttachment(path) ?? { path, name: filename });
    if (mime.startsWith('image/')) images.push({ type: 'image', mimeType: mime, data: bytes.toString('base64') });
    else if (mime === 'application/pdf') details.pdfs.push({ filename, data: bytes.toString('base64') });
    else additions.push(`Attached text from ${filename}:\n\n${bytes.toString('utf8')}`);
  }
  manager.appendCustomEntry(PI_PROMPT_ENTRY, details);
  return { text: [text, ...additions, `[StashBase attachment reference ${details.id}]`].join('\n\n'), images };
}

export function piPromptDetails(manager: SessionManager): Map<string, PiPromptDetails> {
  const details = new Map<string, PiPromptDetails>();
  for (const entry of manager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== PI_PROMPT_ENTRY) continue;
    const value = entry.data as PiPromptDetails | undefined;
    if (typeof value?.id === 'string' && typeof value.text === 'string'
        && Array.isArray(value.attachments) && Array.isArray(value.pdfs)) details.set(value.id, value);
  }
  return details;
}

export function piPromptAttachmentId(text: string): string | undefined {
  return text.match(MARKER)?.[1];
}

/** Load previously retired user-attached PDF prompt IDs persisted on the active branch. */
export function piRetiredPdfIds(manager: SessionManager): Set<string> {
  const retired = new Set<string>();
  for (const entry of manager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== PI_RETIRED_PDF_ENTRY) continue;
    const data = entry.data as { ids?: unknown } | undefined;
    if (!Array.isArray(data?.ids)) continue;
    for (const id of data.ids) {
      if (typeof id === 'string' && id) retired.add(id);
    }
  }
  return retired;
}

/** Persist newly retired PDF prompt IDs so resumed chats never resurrect them. */
export function retirePiPdfIds(
  manager: SessionManager,
  ids: Iterable<string>,
  retired: Set<string>,
): void {
  const added: string[] = [];
  for (const id of ids) {
    if (!id || retired.has(id)) continue;
    retired.add(id);
    added.push(id);
  }
  if (added.length > 0) {
    manager.appendCustomEntry(PI_RETIRED_PDF_ENTRY, { ids: added });
  }
}

/** Tracks cumulative raw media (PDFs & images) currently alive in Pi's active
 *  context projection plus any concurrent in-flight `read` reservations so
 *  parallel tool batches cannot flood the model window past attachment budgets. */
export class PiNativeMediaBudget {
  private readonly pending = new Map<string, { bytes: number; pages: number }>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly manager: SessionManager) {}

  /** Run a short budget check + reservation exclusively across concurrent reads. */
  async runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private activeUsage(): { bytes: number; pages: number } {
    let bytes = 0;
    let pages = 0;
    const committedCallIds = new Set<string>();
    for (const message of this.manager.buildSessionProjection().messages) {
      if (message.role !== 'toolResult' || !Array.isArray(message.content)) continue;
      const mediaBlocks = message.content.filter((part): part is ImageContent => part.type === 'image');
      if (!mediaBlocks.length) continue;
      committedCallIds.add(message.toolCallId);
      const details = message.details as { rawBytes?: unknown; pdfPages?: unknown } | undefined;
      if (typeof details?.rawBytes === 'number' && Number.isFinite(details.rawBytes) && details.rawBytes > 0) {
        bytes += details.rawBytes;
      } else {
        for (const block of mediaBlocks) bytes += Math.floor((block.data.length * 3) / 4);
      }
      if (mediaBlocks.some(block => block.mimeType === 'application/pdf')) {
        if (typeof details?.pdfPages === 'number' && Number.isFinite(details.pdfPages) && details.pdfPages > 0) {
          pages += details.pdfPages;
        } else {
          pages += 1;
        }
      }
    }
    for (const [id, reserved] of this.pending) {
      if (committedCallIds.has(id)) {
        this.pending.delete(id);
        continue;
      }
      bytes += reserved.bytes;
      pages += reserved.pages;
    }
    return { bytes, pages };
  }

  reserve(toolCallId: string, filename: string, rawBytes: number, pdfPages: number | null): void {
    const active = this.activeUsage();
    if (active.bytes + rawBytes > MAX_AGENT_ATTACHMENT_BYTES) {
      throw new Error(
        `Cannot load ${filename} directly: active raw images and PDFs in this conversation would exceed the Agent’s 8 MiB limit. Use stashbase_read_file to read extracted text from project documents in sections, or finish working with the loaded files first.`,
      );
    }
    if (pdfPages !== null && active.pages + pdfPages > MAX_AGENT_PDF_PAGES) {
      throw new Error(
        `Cannot load ${filename} (${pdfPages} pages) directly: the active conversation already holds ${active.pages} pages of raw PDFs (limit ${MAX_AGENT_PDF_PAGES} pages). Use stashbase_read_file to read extracted text from project PDFs in sections, or finish working with the loaded PDFs first.`,
      );
    }
    this.pending.set(toolCallId, { bytes: rawBytes, pages: pdfPages ?? 0 });
  }

  release(toolCallId: string): void {
    this.pending.delete(toolCallId);
  }

  clearPending(): void {
    this.pending.clear();
  }
}

/** Pi's OpenAI-completions adapter serializes tool media in a synthetic user
 * image_url, the same data URL the hosted broker uses for PDF file parts.
 * The actual MIME stays application/pdf; only the text result is shown in UI. */
export async function readPiPdf(
  file: string,
  signal?: AbortSignal,
  options?: { budget?: PiNativeMediaBudget; toolCallId?: string },
) {
  signal?.throwIfAborted();
  const assertPath = async (expected: fs.Stats) => {
    const landing = await fs.promises.realpath(file);
    const current = await fs.promises.lstat(file);
    if (!filesystemPath.equal(landing, file) || !current.isFile()
        || current.dev !== expected.dev || current.ino !== expected.ino) {
      throw new Error('The PDF path changed after approval.');
    }
  };
  const expected = await fs.promises.lstat(file);
  await assertPath(expected);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const handle = await fs.promises.open(file, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new Error('The PDF path changed after approval.');
    }
    await assertPath(opened);
    if (opened.size > MAX_AGENT_ATTACHMENT_BYTES) throw new Error('The PDF is larger than the Agent’s 8 MiB attachment limit. Use stashbase_read_file to read extracted text from large project PDFs in sections.');
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    await assertPath(opened);
    signal?.throwIfAborted();
    if (offset !== bytes.length || opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) {
      throw new Error('The PDF changed while it was being read. Try again.');
    }
    if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('This file does not contain a recognized PDF header.');
    const pages = countPdfPages(bytes);
    if (pages !== null && pages > MAX_AGENT_PDF_PAGES) {
      throw new Error(`${path.basename(file)} has ${pages} pages, which exceeds the Agent’s ${MAX_AGENT_PDF_PAGES}-page PDF limit. Use stashbase_read_file to read extracted text from large project PDFs in sections.`);
    }
    const filename = path.basename(file);
    if (options?.budget && options.toolCallId) {
      const { budget, toolCallId } = options;
      await budget.runExclusive(() => budget.reserve(toolCallId, filename, opened.size, pages));
    }
    return {
      content: [
        { type: 'text' as const, text: `Read PDF file: ${filename}` },
        { type: 'image' as const, mimeType: 'application/pdf', data: bytes.toString('base64') },
      ],
      details: { filename, rawBytes: opened.size, ...(pages !== null ? { pdfPages: pages } : {}) },
    };
  } finally {
    await handle.close();
  }
}

/** User-attached media after the last successful assistant reply must reach the
 * provider before lossy summarization. Disk-backed `toolResult` media can
 * always be re-read from disk and must never block compaction into a deadlock. */
export function piContextHasUnreadMedia(manager: SessionManager): boolean {
  const details = piPromptDetails(manager);
  const hasPdf = (text: string) => {
    const id = piPromptAttachmentId(text);
    return id !== undefined && Boolean(details.get(id)?.pdfs.length);
  };
  let unread = false;
  for (const message of manager.buildSessionProjection().messages) {
    if (message.role === 'assistant' && (message.stopReason === 'stop' || message.stopReason === 'toolUse')) {
      unread = false;
    } else if (message.role === 'user') {
      unread ||= typeof message.content === 'string' ? hasPdf(message.content)
        : message.content.some(part => part.type === 'image' || (part.type === 'text' && hasPdf(part.text)));
    }
  }
  return unread;
}

/** Collect user-attached PDF prompt IDs that have already been answered by a
 *  subsequent assistant reply, so overflow compaction can retire their raw
 *  bytes even if Pi's 15-token marker estimate keeps them in the retained tail. */
export function piAnsweredPdfPromptIds(manager: SessionManager): Set<string> {
  const details = piPromptDetails(manager);
  const answered = new Set<string>();
  const pending = new Set<string>();
  const collectIds = (content: string | readonly { type: string; text?: string }[]) => {
    const texts = typeof content === 'string' ? [content]
      : content.flatMap(part => part.type === 'text' && typeof part.text === 'string' ? [part.text] : []);
    for (const text of texts) {
      const id = piPromptAttachmentId(text);
      if (id && details.get(id)?.pdfs.length) pending.add(id);
    }
  };
  for (const message of manager.buildSessionProjection().messages) {
    if (message.role === 'user') {
      collectIds(message.content);
    } else if (message.role === 'assistant' && (message.stopReason === 'stop' || message.stopReason === 'toolUse')) {
      for (const id of pending) answered.add(id);
      pending.clear();
    }
  }
  return answered;
}

function toolResultLabel(message: ToolResultMessage): string {
  const details = message.details as { filename?: unknown } | undefined;
  if (typeof details?.filename === 'string' && details.filename) return details.filename;
  const text = message.content.find(part => part.type === 'text')?.text ?? '';
  const match = text.match(/^Read (?:PDF|image) file(?:\s*\[[^\]]+\])?:\s*(.+)$/im);
  return match?.[1]?.trim() || message.toolName;
}

function messageTextChars(message: ToolResultMessage): number {
  let chars = 0;
  for (const part of message.content) {
    if (part.type === 'text') chars += part.text.length;
  }
  return chars;
}

function usageContextTokens(message: AssistantMessage): number {
  const usage = message.usage;
  if (!usage) return 0;
  return usage.totalTokens || (usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
}

/** Plan non-destructive `context_edit` drafts at `turn_end` to keep Pi's active
 *  model context bounded without altering stored UI transcript history:
 *  - On overflow/length failure: strip binary media from all active `toolResult`s
 *    so overflow recovery and subsequent turns can never deadlock on giant PDFs.
 *  - Under context pressure (>= trigger watermark): strip binary media from
 *    already-consumed `toolResult`s and prune old oversized text `toolResult`s
 *    while preserving recent tool outputs and keeping low-pressure prompt caches hot. */
export function planPiTurnEndContextEdits(
  manager: SessionManager,
  options: {
    message: AssistantMessage;
    messageEntryId: string;
    contextWindow: number;
    isOverflowFailure: boolean;
  },
): SessionBoundaryDraft[] {
  const projection = manager.buildSessionProjection();
  const entries = projection.entries;
  if (entries.length === 0) return [];
  const drafts: SessionBoundaryDraft[] = [];

  if (options.isOverflowFailure) {
    for (const entry of entries) {
      const toolMsg = entry.messages.find((msg): msg is ToolResultMessage => msg.role === 'toolResult');
      if (!toolMsg || !toolMsg.content.some(part => part.type === 'image')) continue;
      const label = toolResultLabel(toolMsg);
      drafts.push({
        type: 'context_edit',
        targetId: entry.sourceEntry.id,
        replacement: {
          content: [{
            type: 'text',
            text: `[Media omitted from active context after context limit: ${label}. Call stashbase_read_file or read again if needed.]`,
          }],
        },
      });
    }
    return drafts;
  }

  // Never mutate prefix mid-tool-loop (`toolUse`): keeping active tool loops
  // strictly append-only preserves Claude prompt caches and thinking prefix bindings.
  if (options.message.stopReason !== 'stop') return [];
  const currentTokens = usageContextTokens(options.message);
  const triggerTokens = Math.min(
    RUNTIME_BUDGETS.pi.contextPruneTriggerTokens,
    Math.floor(options.contextWindow * 0.65),
  );
  if (currentTokens < triggerTokens) return [];

  const assistantIndex = entries.findIndex(entry => entry.sourceEntry.id === options.messageEntryId);
  if (assistantIndex <= 0) return [];

  const editedIds = new Set<string>();
  // 1. Strip binary media from toolResults strictly prior to this assistant step
  //    (the model has already consumed them).
  for (let i = 0; i < assistantIndex; i++) {
    const entry = entries[i]!;
    const toolMsg = entry.messages.find((msg): msg is ToolResultMessage => msg.role === 'toolResult');
    if (!toolMsg || !toolMsg.content.some(part => part.type === 'image')) continue;
    editedIds.add(entry.sourceEntry.id);
    const label = toolResultLabel(toolMsg);
    drafts.push({
      type: 'context_edit',
      targetId: entry.sourceEntry.id,
      replacement: {
        content: [{
          type: 'text',
          text: `[Earlier media omitted from active context: ${label}. Re-read with stashbase_read_file or read if needed.]`,
        }],
      },
    });
  }

  // 2. Prune older oversized text toolResults at turn boundaries while protecting recent tool context.
  const protectChars = RUNTIME_BUDGETS.pi.contextPruneProtectTokens * 4;
  const minPruneChars = RUNTIME_BUDGETS.pi.contextPruneMinToolChars;
  let recentToolChars = 0;
  const textCandidates: Array<{ targetId: string; toolName: string; chars: number }> = [];
  for (let i = assistantIndex - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (editedIds.has(entry.sourceEntry.id)) continue;
    const toolMsg = entry.messages.find((msg): msg is ToolResultMessage => msg.role === 'toolResult');
    if (!toolMsg) continue;
    const chars = messageTextChars(toolMsg);
    if (recentToolChars < protectChars) {
      recentToolChars += chars;
      continue;
    }
    if (chars >= minPruneChars) {
      textCandidates.push({ targetId: entry.sourceEntry.id, toolName: toolMsg.toolName, chars });
    }
  }
  const totalPrunedChars = textCandidates.reduce((sum, item) => sum + item.chars, 0);
  if (totalPrunedChars >= minPruneChars * 2) {
    for (const item of textCandidates) {
      drafts.push({
        type: 'context_edit',
        targetId: item.targetId,
        replacement: {
          content: [{
            type: 'text',
            text: `[Earlier ${item.toolName} output cleared to save context. Re-run the tool if you need it again.]`,
          }],
        },
      });
    }
  }
  return drafts;
}

/** Pi has text and image blocks. Keep the gateway's existing PDF wire format at
 * the provider boundary, using only this session's admitted attachment bytes. */
function withPiPdfParts(
  payload: unknown,
  manager: SessionManager,
  retiredPdfIds?: ReadonlySet<string>,
): unknown {
  if (!payload || typeof payload !== 'object') return;
  const request = payload as { messages?: Array<{ role: string; content: unknown }> };
  if (!Array.isArray(request.messages)) return;
  const details = piPromptDetails(manager);
  if (!details.size) return;
  for (const message of request.messages) {
    if (message.role !== 'user') continue;
    const content = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }] : message.content;
    if (!Array.isArray(content)) continue;
    const replaced = content.flatMap((part: unknown) => {
      const block = part as { type?: string; text?: string } | null;
      if (block?.type !== 'text' || typeof block.text !== 'string') return [part];
      const id = piPromptAttachmentId(block.text);
      if (!id) return [part];
      const attachment = details.get(id);
      if (!attachment) return [part];
      const cleaned = block.text.replace(MARKER, '');
      if (retiredPdfIds?.has(id)) {
        const names = attachment.pdfs.map(pdf => pdf.filename).join(', ');
        const note = names
          ? `[Earlier attached PDF omitted after context limit: ${names}.]`
          : '[Earlier attached PDF omitted after context limit.]';
        const text = cleaned.trim().length > 0 ? `${cleaned}\n\n${note}` : note;
        return [{ ...block, text }];
      }
      const pdfParts = attachment.pdfs.map(({ filename, data }) => ({
        type: 'file', file: { filename, file_data: `data:application/pdf;base64,${data}` },
      }));
      // Avoid emitting empty `{ type: 'text', text: '' }` blocks on PDF-only prompts,
      // which Anthropic Messages API rejects with HTTP 400.
      if (cleaned.trim().length === 0 && pdfParts.length > 0) {
        return pdfParts;
      }
      return [
        { ...block, text: cleaned },
        ...pdfParts,
      ];
    });
    message.content = replaced;
  }
  return request;
}

function isSyntheticToolImageUserMessage(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
  index: number,
): boolean {
  const message = messages[index];
  if (message?.role !== 'user' || index <= 0 || messages[index - 1]?.role !== 'tool') return false;
  if (!Array.isArray(message.content) || message.content.length < 2) return false;
  const first = message.content[0] as { type?: unknown; text?: unknown } | undefined;
  return first?.type === 'text' && first.text === SYNTHETIC_TOOL_IMAGE_TEXT;
}

/** Whether a projected assistant message actually survives `pi-ai`'s
 *  `transformMessages` + `convertMessages` into the outgoing wire array. */
function assistantSurvivesWireSerialization(message: AssistantMessage): boolean {
  if (message.stopReason === 'error' || message.stopReason === 'aborted') return false;
  return message.content.some(part =>
    (part.type === 'text' && part.text.trim().length > 0) || part.type === 'toolCall',
  );
}

/** Count how many wire-visible assistant messages in the current projection were
 *  generated before the latest compaction entry, and whether any earlier context
 *  edit mutated the active branch prefix. */
function piPrefixMutationState(manager: SessionManager): {
  hasPrefixMutation: boolean;
  preCompactionAssistantCount: number;
} {
  const branch = manager.getBranch();
  let latestCompactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]?.type === 'compaction') {
      latestCompactionIdx = i;
      break;
    }
  }
  const projection = manager.buildSessionProjection();
  const hasContextEdit = projection.entries.some(entry => entry.sourceEntry.type === 'context_edit');
  let preCompactionAssistantCount = 0;
  if (latestCompactionIdx >= 0) {
    const branchIndexById = new Map<string, number>();
    for (let i = 0; i < branch.length; i++) branchIndexById.set(branch[i]!.id, i);
    for (const entry of projection.entries) {
      const idx = branchIndexById.get(entry.sourceEntry.id);
      if (idx === undefined || idx >= latestCompactionIdx) continue;
      for (const message of entry.messages) {
        if (message.role === 'assistant' && assistantSurvivesWireSerialization(message)) {
          preCompactionAssistantCount++;
        }
      }
    }
  }
  return {
    hasPrefixMutation: latestCompactionIdx >= 0 || hasContextEdit,
    preCompactionAssistantCount,
  };
}

function stripAssistantReasoningFields(message: Record<string, unknown>): void {
  delete message.reasoning_details;
  delete message.reasoning_opaque;
  delete message.reasoning_content;
  delete message.reasoning;
  delete message.reasoning_text;
}

/** Strip replayed thinking signatures/fields that are guaranteed stale after a
 *  conversation prefix mutation (compaction, `context_edit`, retired PDFs, or
 *  session resume), and enforce a safe `max_tokens` floor so context clamping
 *  never collapses below Claude thinking headroom. */
export function preparePiProviderRequest(
  payload: unknown,
  manager: SessionManager,
  options?: {
    retiredPdfIds?: ReadonlySet<string>;
    resumed?: boolean;
    minMaxTokens?: number;
    maxTokensLimit?: number;
  },
): unknown {
  const updated = withPiPdfParts(payload, manager, options?.retiredPdfIds) ?? payload;
  if (!updated || typeof updated !== 'object') return updated;
  const request = updated as {
    max_tokens?: unknown;
    messages?: Array<{ role?: string; content?: unknown; [key: string]: unknown }>;
  };
  if (typeof request.max_tokens === 'number' && options?.minMaxTokens && request.max_tokens < options.minMaxTokens) {
    const cap = options.maxTokensLimit ?? options.minMaxTokens;
    request.max_tokens = Math.min(cap, options.minMaxTokens);
  }
  if (!Array.isArray(request.messages) || request.messages.length === 0) return updated;

  const { hasPrefixMutation, preCompactionAssistantCount } = piPrefixMutationState(manager);
  const stripPriorTurns = hasPrefixMutation
    || Boolean(options?.retiredPdfIds?.size)
    || Boolean(options?.resumed);
  if (!stripPriorTurns && preCompactionAssistantCount === 0) return updated;

  // Skip Pi's synthetic tool-result image `user` messages so reading an image/PDF
  // mid-turn never strips the active turn's own valid thinking signature.
  let lastRealUserIndex = -1;
  for (let i = request.messages.length - 1; i >= 0; i--) {
    if (request.messages[i]?.role === 'user' && !isSyntheticToolImageUserMessage(request.messages, i)) {
      lastRealUserIndex = i;
      break;
    }
  }

  let assistantSeen = 0;
  for (let i = 0; i < request.messages.length; i++) {
    const message = request.messages[i];
    if (message?.role !== 'assistant') continue;
    const isPreCompaction = assistantSeen < preCompactionAssistantCount;
    assistantSeen++;
    if (isPreCompaction || (stripPriorTurns && i < lastRealUserIndex)) {
      stripAssistantReasoningFields(message);
    }
  }
  return updated;
}
