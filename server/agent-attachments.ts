/** Prepare explicit transient attachments for the bundled model runtime.
 * Upload ownership stays in the attachment store; no prompt prose grants access.
 * Preparation never imports a project source or starts indexing. */
import path from 'node:path';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { readSubmittedAttachment } from './transient-attachments.ts';
import { extractDocxInWorker } from './docx.ts';
import { detectViewerFormat } from './format.ts';
import { pptxAgentText, pptxFilePreviewFromBuffer } from './pptx-preview.ts';
import { countPdfPages } from './pdf-page-count.ts';
import { isAnimatedPng, rasterImageDimensions, rasterImageType } from './raster-image.ts';
import { isSpreadsheetFile, spreadsheetAgentText, spreadsheetFilePreview } from './spreadsheet-preview.ts';

export const MAX_AGENT_ATTACHMENT_BYTES = RUNTIME_BUDGETS.indexing.maxAgentAttachmentBytes;
export const MAX_AGENT_IMAGE_BYTES = RUNTIME_BUDGETS.indexing.maxAgentImageBytes;
export const MAX_AGENT_IMAGE_DIMENSION_PX = RUNTIME_BUDGETS.indexing.maxAgentImageDimensionPx;
export const MAX_AGENT_PDF_PAGES = RUNTIME_BUDGETS.indexing.maxAgentPdfPages;
const MAX_TEXT_CHARACTERS = 200_000;

export interface PreparedAgentAttachment {
  path: string;
  filename: string;
  mime: string;
  bytes: Buffer;
}

function mediaType(bytes: Buffer): string | null {
  const imageType = rasterImageType(bytes);
  if (imageType && imageType !== 'image/avif') return imageType;
  if (bytes.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  return null;
}

export async function prepareAgentAttachments(
  paths: readonly string[], folder: string, signal: AbortSignal,
): Promise<PreparedAgentAttachment[]> {
  if (paths.length > 10) throw new Error('The StashBase Agent accepts up to 10 attachments per message.');
  const parts: PreparedAgentAttachment[] = [];
  let total = 0;
  let textLength = 0;
  let pdfPages = 0;
  for (const reference of paths) {
    signal.throwIfAborted();
    const bytes = await readSubmittedAttachment(reference, folder, signal);
    signal.throwIfAborted();
    total += bytes.length;
    if (total > MAX_AGENT_ATTACHMENT_BYTES) throw new Error('The StashBase Agent accepts up to 8 MiB of attachments per message. Put larger files in your project folder so the agent can read them in sections.');
    const filename = path.basename(reference);
    if (!bytes.length) throw new Error(`${filename} is empty. Choose a file with content.`);
    let mime = mediaType(bytes);
    let content = bytes;
    if (mime?.startsWith('image/')) {
      if (mime === 'image/png' && isAnimatedPng(bytes)) {
        throw new Error(`${filename} is an animated PNG, which the StashBase Agent cannot inspect directly. Export a static PNG or JPEG and attach it again.`);
      }
      if (bytes.length > MAX_AGENT_IMAGE_BYTES) {
        throw new Error(`${filename} exceeds the StashBase Agent’s 5 MiB image limit. Resize or compress the image before attaching it.`);
      }
      const dims = rasterImageDimensions(bytes);
      if (dims && (dims.width > MAX_AGENT_IMAGE_DIMENSION_PX || dims.height > MAX_AGENT_IMAGE_DIMENSION_PX)) {
        throw new Error(`${filename} (${dims.width}×${dims.height} px) exceeds the StashBase Agent’s ${MAX_AGENT_IMAGE_DIMENSION_PX} px image dimension limit. Resize or crop the image before attaching it.`);
      }
    }
    if (mime === 'application/pdf') {
      const pages = countPdfPages(bytes);
      if (pages !== null) {
        if (pages > MAX_AGENT_PDF_PAGES) {
          throw new Error(`${filename} has ${pages} pages, which exceeds the StashBase Agent's ${MAX_AGENT_PDF_PAGES}-page PDF attachment limit. Put larger PDFs in your project folder so the agent can read them in sections, or attach a smaller excerpt.`);
        }
        pdfPages += pages;
        if (pdfPages > MAX_AGENT_PDF_PAGES) {
          throw new Error(`The attached PDFs total ${pdfPages} pages, which exceeds the StashBase Agent's ${MAX_AGENT_PDF_PAGES}-page limit per message. Put larger PDFs in your project folder so the agent can read them in sections, or attach fewer pages.`);
        }
      }
    }
    if (!mime) {
      let text: string;
      const viewerFormat = detectViewerFormat(filename);
      if (viewerFormat === 'docx') {
        const result = await extractDocxInWorker(bytes, signal);
        text = `Extracted text from ${filename} (embedded images and page layout are not included):\n\n${result.markdown}`;
      } else if (viewerFormat === 'pptx') {
        const preview = await pptxFilePreviewFromBuffer(bytes, filename, signal);
        signal.throwIfAborted();
        if (preview.kind !== 'pptx') {
          throw new Error(`${filename}: ${preview.kind === 'invalid-pptx' && preview.message ? preview.message : 'This presentation could not be read.'}`);
        }
        text = `Extracted slides from ${filename} (embedded images and visual layout are not included):\n\n${pptxAgentText(filename, preview.presentation)}`;
      } else if (isSpreadsheetFile(filename)) {
        const preview = await spreadsheetFilePreview(bytes, filename, signal);
        signal.throwIfAborted();
        if (preview.kind !== 'spreadsheet') {
          throw new Error(`${filename}: ${preview.kind === 'invalid-spreadsheet' && preview.message ? preview.message : 'This workbook could not be read.'}`);
        }
        text = spreadsheetAgentText(filename, preview.workbook);
      } else {
        if (/\.xls$/i.test(filename)) {
          throw new Error(`${filename}: Old Excel (.xls) files aren't supported. Save it as .xlsx, .ods, or UTF-8 .csv and attach it again.`);
        }
        if (/\.doc$/i.test(filename)) {
          throw new Error(`${filename}: Old Word (.doc) files aren't supported. Save it as .docx and attach it again.`);
        }
        if (/\.ppt$/i.test(filename)) {
          throw new Error(`${filename}: Old PowerPoint (.ppt) files aren't supported. Save it as .pptx and attach it again.`);
        }
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          if (/[\x00-\x08\x0e-\x1f]/u.test(text) || viewerFormat === 'image' || viewerFormat === 'pdf' || /\.gif$/i.test(filename)) throw new Error('binary');
        } catch {
          throw new Error(`${filename}: The StashBase Agent supports UTF-8 text, PNG, JPEG, GIF, WebP, PDF, DOCX, PPTX, XLSX, and ODS attachments.`);
        }
      }
      signal.throwIfAborted();
      textLength += text.length;
      if (textLength > MAX_TEXT_CHARACTERS) throw new Error('Attachment text exceeds 200,000 characters. Put the file in your project folder so the agent can read it in sections, or attach a smaller excerpt.');
      content = Buffer.from(text);
      mime = 'text/plain';
    }
    parts.push({ path: reference, filename, mime, bytes: content });
  }
  return parts;
}
