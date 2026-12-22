// Bounded ZIP reader facade for PowerPoint (.pptx) archives.
import {
  DEFAULT_MAX_OOXML_FILE_BYTES,
  normalizeZipEntryName,
  openOoxmlArchive,
} from './ooxml-zip.mjs';

export const MAX_PPTX_FILE_BYTES = DEFAULT_MAX_OOXML_FILE_BYTES;
export { normalizeZipEntryName };

export function openPptxArchive(source) {
  return openOoxmlArchive(source, {
    label: 'presentation',
    formatName: 'PowerPoint (.pptx)',
    maxFileBytes: MAX_PPTX_FILE_BYTES,
    tooLargeMessage: 'This presentation is too large to preview. Open it in a presentation app.',
    legacyMessage: 'This presentation is password-protected or uses an older PowerPoint format.',
  });
}
