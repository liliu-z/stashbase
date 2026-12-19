import { readFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import { DOCX_STYLE_MAP } from '../shared/html-sanitization.ts';
import { docxHtmlToMarkdown } from './docx-markdown.ts';
import { buildDocxReviewMarkdown } from './docx-review.ts';

interface DocxWorkerInput {
  docxPath: string | Uint8Array;
}

async function run(): Promise<void> {
  const { docxPath } = workerData as DocxWorkerInput;
  const input = typeof docxPath === 'string'
    ? { path: docxPath }
    : { buffer: Buffer.from(docxPath) };

  const rich = async (): Promise<{ markdown: string; messages: string[] }> => {
    const result = await mammoth.convertToHtml(
      input,
      // Omit embedded images so derived Markdown stays compact and text-only.
      { styleMap: DOCX_STYLE_MAP, convertImage: () => Promise.resolve([]) } as unknown as Parameters<typeof mammoth.convertToHtml>[1],
    );
    return {
      markdown: docxHtmlToMarkdown(result.value),
      messages: result.messages.map((message) => message.message || String(message)),
    };
  };

  let prepared: { markdown: string; messages: string[] } | undefined;
  let richError: unknown;
  try {
    prepared = await rich();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code && ['ENOENT', 'EACCES', 'EPERM'].includes(code)) throw error;
    richError = error;
  }

  if (!prepared?.markdown.trim()) {
    const text = await mammoth.extractRawText(input).catch(() => null);
    if (text?.value.trim()) {
      const normalized = text.value
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
      prepared = {
        markdown: normalized,
        messages: ['Rich DOCX conversion did not produce content; extracted plain text.'],
      };
    } else if (!prepared) {
      throw richError;
    }
  }

  if (prepared) {
    // Headers, footers and pending revisions are extra context; a failure here
    // must never break the main conversion.
    try {
      const buffer = typeof docxPath === 'string' ? readFileSync(docxPath) : Buffer.from(docxPath);
      const review = buildDocxReviewMarkdown(buffer);
      if (review) {
        prepared = {
          markdown: [prepared.markdown.trim(), review].filter(Boolean).join('\n\n'),
          messages: prepared.messages,
        };
      }
    } catch (error) {
      prepared.messages.push(
        `Could not extract DOCX headers, footers or tracked changes: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  parentPort?.postMessage({ ok: true, ...prepared });
}

void run().catch((error: unknown) => {
  parentPort?.postMessage({
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  });
});