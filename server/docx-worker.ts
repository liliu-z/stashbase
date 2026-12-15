import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import sanitizeHtml from 'sanitize-html';
import { DOCX_STYLE_MAP, docxSanitizePolicy } from '../shared/html-sanitization.ts';

interface DocxWorkerInput {
  docxPath: string | Uint8Array;
}

async function run(): Promise<void> {
  const { docxPath } = workerData as DocxWorkerInput;
  const input = typeof docxPath === 'string'
    ? { path: docxPath }
    : { buffer: Buffer.from(docxPath) };
  const sanitizePolicy = docxSanitizePolicy();

  const rich = async () => {
    const result = await mammoth.convertToHtml(
      input,
      // Omit embedded images so derived text HTML stays compact under the 8 MiB ceiling.
      { styleMap: DOCX_STYLE_MAP, convertImage: () => Promise.resolve([]) } as unknown as Parameters<typeof mammoth.convertToHtml>[1],
    );
    const html = sanitizeHtml(result.value, {
      ...sanitizePolicy,
      transformTags: {
        input: (_tagName, attributes) => ({
          tagName: 'input',
          attribs: {
            type: 'checkbox',
            disabled: '',
            ...(Object.hasOwn(attributes, 'checked') ? { checked: '' } : {}),
          },
        }),
        img: (_tagName, attributes) => {
          const { src, ...safeAttributes } = attributes;
          if (src && !src.toLowerCase().startsWith('data:')) safeAttributes.src = src;
          return { tagName: 'img', attribs: safeAttributes };
        },
      },
    });
    return {
      html,
      messages: result.messages.map((message) => message.message || String(message)),
    };
  };

  let prepared: { html: string; messages: string[] } | undefined;
  let richError: unknown;
  try {
    prepared = await rich();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code && ['ENOENT', 'EACCES', 'EPERM'].includes(code)) throw error;
    richError = error;
  }

  if (!prepared?.html.trim()) {
    const text = await mammoth.extractRawText(input).catch(() => null);
    if (text?.value.trim()) {
      const body = text.value
        .trim()
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
      prepared = {
        html: `<p>${body.split(/\n{2,}/).join('</p><p>')}</p>`,
        messages: ['Rich DOCX conversion did not produce content; extracted plain text.'],
      };
    } else if (!prepared) {
      throw richError;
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
