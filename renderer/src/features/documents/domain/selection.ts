import type { PassageLocation } from '@/shared/domain/passage';
import type { SourceReference } from '@/shared/domain/source-reference';

/** The passage a reader selected in one source, as Markdown or plain text in
 *  the spelling of the viewer that shows it, with optional source location
 *  metadata and visual attachments (such as a rendered PDF page snapshot). */
export interface DocumentSelection {
  source: SourceReference;
  markdown: string;
  location?: PassageLocation | undefined;
  attachments?: readonly File[] | undefined;
}
