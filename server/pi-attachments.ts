import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import { MAX_AGENT_ATTACHMENT_BYTES, MAX_AGENT_PDF_PAGES, type PreparedAgentAttachment } from './agent-attachments.ts';
import { historyImageAttachment, type RestoredAttachment } from './agent-history-attachments.ts';
import { filesystemPath } from './filesystem-path.ts';
import { countPdfPages } from './pdf-page-count.ts';

const PI_PROMPT_ENTRY = 'stashbase-prompt';
const MARKER = /\n\n\[StashBase attachment reference ([\da-f-]{36})\]$/u;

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

/** Pi's OpenAI-completions adapter serializes tool media in a synthetic user
 * image_url, the same data URL the hosted broker uses for PDF file parts.
 * The actual MIME stays application/pdf; only the text result is shown in UI. */
export async function readPiPdf(file: string, signal?: AbortSignal) {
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
    return {
      content: [
        { type: 'text' as const, text: `Read PDF file: ${path.basename(file)}` },
        { type: 'image' as const, mimeType: 'application/pdf', data: bytes.toString('base64') },
      ],
      details: undefined,
    };
  } finally {
    await handle.close();
  }
}

/** Media after the last successful assistant reply must reach the provider
 * before summarization, even when submitted in an earlier prompt. */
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
    } else if (message.role === 'user' || message.role === 'toolResult') {
      unread ||= typeof message.content === 'string' ? hasPdf(message.content)
        : message.content.some(part => part.type === 'image' || (part.type === 'text' && hasPdf(part.text)));
    }
  }
  return unread;
}

/** Pi has text and image blocks. Keep the gateway's existing PDF wire format at
 * the provider boundary, using only this session's admitted attachment bytes. */
export function withPiPdfParts(payload: unknown, manager: SessionManager): unknown {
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
      return [
        { ...block, text: block.text.replace(MARKER, '') },
        ...attachment.pdfs.map(({ filename, data }) => ({
          type: 'file', file: { filename, file_data: `data:application/pdf;base64,${data}` },
        })),
      ];
    });
    message.content = replaced;
  }
  return request;
}
