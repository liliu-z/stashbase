import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import { DOCX_STYLE_MAP } from '../shared/html-sanitization.ts';
import { docxHtmlToMarkdown } from './docx-markdown.ts';
import { buildDocxReviewMarkdown } from './docx-review.ts';

interface DocxWorkerInput {
  docxPath: string | Uint8Array;
}

/** OLE Compound File header used by password-protected/Purview-encrypted OOXML
 * containers and legacy `.doc` files renamed to `.docx`. */
const OLE_COMPOUND_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENCRYPTED_DOCX_ERROR =
  'This Word document is password-protected, encrypted, or uses an older Word format.';

function isOleCompoundDocx(source: string | Uint8Array): boolean {
  if (typeof source !== 'string') {
    return source.byteLength >= OLE_COMPOUND_SIGNATURE.length
      && Buffer.from(source.buffer, source.byteOffset, OLE_COMPOUND_SIGNATURE.length).equals(OLE_COMPOUND_SIGNATURE);
  }
  const fd = fs.openSync(source, 'r');
  try {
    const header = Buffer.allocUnsafe(OLE_COMPOUND_SIGNATURE.length);
    const read = fs.readSync(fd, header, 0, header.length, 0);
    return read === OLE_COMPOUND_SIGNATURE.length && header.equals(OLE_COMPOUND_SIGNATURE);
  } finally {
    fs.closeSync(fd);
  }
}

async function run(): Promise<void> {
  const { docxPath } = workerData as DocxWorkerInput;
  if (isOleCompoundDocx(docxPath)) {
    throw new Error(ENCRYPTED_DOCX_ERROR);
  }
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
    // Headers, footers and pending-revision notices are extra context; a
    // failure here must never break the main conversion.
    try {
      const review = buildDocxReviewMarkdown(docxPath);
      if (review) {
        prepared = {
          markdown: [prepared.markdown.trim(), review].filter(Boolean).join('\n\n'),
          messages: prepared.messages,
        };
      }
    } catch (error) {
      prepared.messages.push(
        `Could not extract DOCX headers, footers or tracked-change status: ${error instanceof Error ? error.message : String(error)}`,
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
