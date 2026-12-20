import type { z } from 'zod';
import type { agentContextFileResponseSchema } from './protocols/http/agent-context.ts';
import type {
  genericFilePreviewResponseSchema,
  pptxPresentationSchema,
  pptxPreviewResponseSchema,
  pptxSlideSchema,
  spreadsheetViewSchema,
  WORKSPACE_ENTRY_AVAILABILITIES,
  WORKSPACE_FILE_KINDS,
} from './protocols/http/files.ts';

/**
 * File-shaped contracts the server reports about a folder's contents.
 *
 * Workspace listings report visible filesystem entries truthfully. A
 * `generic` file is present in the workbench but deliberately outside Search
 * and automatic Agent context. Entry metadata records cases where the source
 * can be identified but must not be read or mutated through normal document
 * flows.
 */

export type WorkspaceFileKind = (typeof WORKSPACE_FILE_KINDS)[number];
export type WorkspaceEntryAvailability = (typeof WORKSPACE_ENTRY_AVAILABILITIES)[number];

/**
 * One source resolved for Agent retrieval. `path` is the absolute source
 * identity accepted by read_file; `sourcePath` is its folder-relative label.
 * The host alone locates prepared text. Availability failures stay in-band
 * so one unavailable attachment does not fail the whole context request.
 */
export type AgentContextFile = z.infer<typeof agentContextFileResponseSchema>;

export type SpreadsheetView = z.infer<typeof spreadsheetViewSchema>;
export type GenericFilePreview = z.infer<typeof genericFilePreviewResponseSchema>;
export type PptxSlide = z.infer<typeof pptxSlideSchema>;
export type PptxPresentation = z.infer<typeof pptxPresentationSchema>;
export type PptxPreview = z.infer<typeof pptxPreviewResponseSchema>;

/** Upload reports per file rather than failing the batch: one rejected
 *  file must not discard the rest of a multi-file drop. */
interface UploadResultEntry {
  file: string;
  error?: string;
}

export interface UploadResult {
  files: UploadResultEntry[];
}

/** Parse one optional public read-window bound. HTTP query parameters arrive
 * as strings while MCP arguments arrive as numbers; both transports must
 * reject malformed supplied values instead of silently widening to a whole
 * file read. */
function parseProjectFileLineBound(raw: unknown, name: 'offset' | 'limit'): number | undefined {
  if (raw === undefined) return undefined;
  if ((typeof raw !== 'string' && typeof raw !== 'number') || (typeof raw === 'string' && !raw.trim())) {
    throw Object.assign(new Error(`${name} must be a positive integer`), { status: 400 });
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw Object.assign(new Error(`${name} must be a positive integer`), { status: 400 });
  }
  return value;
}

/** A worksheet range and a Markdown line window have different coordinates. */
export type ProjectReadWindow =
  | { offset?: number; limit?: number; sheet?: never; range?: never }
  | { sheet: string; range: string; offset?: never; limit?: never };

export function parseProjectReadWindow(input: Record<string, unknown>): ProjectReadWindow | undefined {
  const offset = parseProjectFileLineBound(input.offset, 'offset');
  const limit = parseProjectFileLineBound(input.limit, 'limit');
  if (input.sheet === undefined && input.range === undefined) {
    return offset == null && limit == null ? undefined : { offset, limit };
  }
  const { sheet, range } = input;
  if (typeof sheet !== 'string' || !sheet || sheet.length > 255 || typeof range !== 'string'
    || !/^[A-Za-z]{1,3}[1-9]\d{0,6}(?::[A-Za-z]{1,3}[1-9]\d{0,6})?$/.test(range)
    || offset != null || limit != null) {
    throw Object.assign(new Error('Use a visible sheet and an A1 range without offset or limit.'), { status: 400 });
  }
  return { sheet, range };
}
