/**
 * The bound context as the Agent reads it: each source resolved to the path
 * its runtime should open, each passage quoted, appended to the typed text.
 */
import { fileCapabilitiesForPath } from '@/contracts/file-formats';
import type { AgentContextItem } from '@/features/agent/domain/context';
import type { AgentId } from '@/shared/domain/agent-id';
import { isExternalSource } from '@/shared/domain/external-source';
import { formatPassageLocationWire } from '@/shared/domain/passage';

export interface ResolvedContextFile {
  path: string;
  sourcePath: string;
  kind: 'direct' | 'derived';
  sourceFormat: string;
  available: boolean;
  reason: string;
}

export interface ResolvedContextLine {
  item: AgentContextItem;
  resolved: ResolvedContextFile | null;
}

export interface RenderPromptContextOptions {
  /** Target Agent runtime so derived-file extraction hints name the exact tool
   *  that runtime exposes (e.g. `stashbase_read_file` vs `mcp__stashbase__read_file`). */
  agent?: AgentId;
  /** Emit a `read_file` extraction hint for transient Office attachments when
   *  the runtime receives attachments only by path (external CLIs) rather than
   *  inline file parts. */
  hintTransientExtraction?: boolean;
  /** Also emit a `read_file` text-extraction hint for transient PDFs when the
   *  runtime has no native PDF reader tool (Codex). Runtimes with native visual
   *  PDF reading keep the bare path so they can inspect page layout directly. */
  hintTransientPdfExtraction?: boolean;
}

const PREPARED_FORMATS = new Set(['pdf', 'docx', 'audio']);

function transientExtractedFormat(
  filePath: string,
  includePdf = false,
): 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'ods' | null {
  const capability = fileCapabilitiesForPath(filePath);
  if (!capability) return null;
  if (includePdf && capability.id === 'pdf') return 'pdf';
  if (capability.id === 'docx' || capability.id === 'pptx') return capability.id;
  if (capability.id === 'spreadsheet') return /\.ods$/iu.test(filePath) ? 'ods' : 'xlsx';
  return null;
}

function absolutePath(item: AgentContextItem): string {
  if (item.kind === 'transient') return item.path;
  // An external file's path is already absolute; its folder is only a marker.
  return isExternalSource(item.source)
    ? item.source.path
    : `${item.source.folderPath}/${item.source.path}`;
}

function readFileToolForAgent(agent?: AgentId): string {
  if (agent === 'stashbase') return 'stashbase_read_file';
  if (agent === 'antigravity') return 'StashBase MCP read_file';
  return 'mcp__stashbase__read_file';
}

function contextLine(
  { item, resolved }: ResolvedContextLine,
  options: RenderPromptContextOptions,
): string {
  const readTool = readFileToolForAgent(options.agent);
  if (resolved?.kind === 'derived') {
    return `- ${resolved.sourcePath} (for text context, use ${readTool} with path ${resolved.path}; it returns the derived text representation for this ${resolved.sourceFormat})`;
  }
  if (resolved && !resolved.available && PREPARED_FORMATS.has(resolved.sourceFormat)) {
    return `- ${resolved.path} (StashBase text extraction is not ready; read this ${resolved.sourceFormat} directly with native tools)`;
  }
  if (options.hintTransientExtraction && item.kind === 'transient') {
    const format = transientExtractedFormat(item.path, options.hintTransientPdfExtraction);
    if (format) {
      return `- ${item.path} (for text context, use ${readTool} with path ${item.path}; it returns the derived text representation for this ${format})`;
    }
  }
  return `- ${absolutePath(item)}`;
}

/** Each passage as its file's path (with optional source location) and the
 *  quote indented under it, one `> ` per line, which history replay reads back
 *  line by line. */
function passageLines(item: Extract<AgentContextItem, { kind: 'passage' }>): string {
  const quote = item.quote
    .split(/\r?\n/u)
    .map((line) => (line ? `  > ${line}` : '  >'))
    .join('\n');
  const locationSuffix = formatPassageLocationWire(item.location);
  return `- ${absolutePath(item)}${locationSuffix ? ` (${locationSuffix})` : ''}\n${quote}`;
}

/** The wire prompt: the typed text, then any `Selected passages:`, then the
 *  `Attached files:` suffix every runtime and history replay understand. */
export function renderPromptContext(
  text: string,
  lines: readonly ResolvedContextLine[],
  options: RenderPromptContextOptions = {},
): string {
  const blocks: string[] = [];
  const passages = lines.flatMap(({ item }) => (item.kind === 'passage' ? [item] : []));
  const files = lines.filter(({ item }) => item.kind !== 'passage');
  if (passages.length > 0)
    blocks.push(`Selected passages:\n${passages.map(passageLines).join('\n')}`);
  if (files.length > 0)
    blocks.push(`Attached files:\n${files.map((line) => contextLine(line, options)).join('\n')}`);
  if (blocks.length === 0) return text;
  return `${text}${text ? '\n\n' : ''}${blocks.join('\n\n')}`;
}
