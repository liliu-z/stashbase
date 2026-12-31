/**
 * Single source of truth for StashBase's own MCP project tools and their
 * read/write/visibility classification.
 *
 * Shared by the MCP server (`mcp/project-server.ts`), built-in Agent
 * permission rules (`server/agent-file-permissions.ts`), and Antigravity ACP
 * semantic tool routing (`server/antigravity-protocol.ts`) so adding or
 * renaming a tool updates every caller together.
 */
import type { AgentId } from './agent-protocol.ts';

type StashbaseMcpToolKind = 'read' | 'write' | 'move' | 'delete' | 'project';

interface StashbaseMcpToolSpec {
  readonly kind: StashbaseMcpToolKind;
  /** Whether built-in Agent sessions advertise this tool in `ListTools`
   *  (external MCP clients always see every tool). */
  readonly builtInVisible: boolean;
}

const STASHBASE_MCP_TOOLS = {
  list_projects: { kind: 'read', builtInVisible: false },
  list_directory: { kind: 'read', builtInVisible: false },
  read_file: { kind: 'read', builtInVisible: true },
  search_project: { kind: 'read', builtInVisible: true },
  write_file: { kind: 'write', builtInVisible: false },
  edit_file: { kind: 'write', builtInVisible: false },
  create_interactive_note: { kind: 'write', builtInVisible: true },
  move_file: { kind: 'move', builtInVisible: true },
  delete_file: { kind: 'delete', builtInVisible: true },
  create_project: { kind: 'project', builtInVisible: false },
} as const satisfies Record<string, StashbaseMcpToolSpec>;

export type StashbaseMcpToolName = keyof typeof STASHBASE_MCP_TOOLS;

/** Exact tool name (or MCP server + tool label) exposed to the model for a
 *  StashBase project tool in a given built-in Agent runtime. */
export function stashbaseRuntimeToolName(
  tool: StashbaseMcpToolName,
  runtime?: AgentId,
): string {
  switch (runtime) {
    case 'stashbase':
      return `stashbase_${tool}`;
    case 'claude':
    case 'codex':
      return `mcp__stashbase__${tool}`;
    case 'antigravity':
      return `StashBase MCP ${tool}`;
    default:
      return `mcp__stashbase__${tool}`;
  }
}

const entries = Object.entries(STASHBASE_MCP_TOOLS) as Array<[StashbaseMcpToolName, StashbaseMcpToolSpec]>;

export const STASHBASE_MCP_TOOL_NAMES: ReadonlySet<string> = new Set(entries.map(([name]) => name));

export const STASHBASE_MCP_READ_TOOLS: ReadonlySet<string> = new Set(
  entries.filter(([, spec]) => spec.kind === 'read').map(([name]) => name),
);

export const STASHBASE_MCP_WRITE_TOOLS: ReadonlySet<string> = new Set(
  entries.filter(([, spec]) => spec.kind === 'write').map(([name]) => name),
);

export const STASHBASE_BUILTIN_AGENT_MCP_TOOLS: ReadonlySet<string> = new Set(
  entries.filter(([, spec]) => spec.builtInVisible).map(([name]) => name),
);
