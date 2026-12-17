/**
 * Pure Agent Contract types, capabilities, and scope/binding validators.
 *
 * Kept free of runtime discovery, CLI installers, WebSocket continuity, and
 * telemetry so adapters, history modules, and executors can import the
 * contract without dragging in the process control plane.
 *
 * Live adapter registration, discovery, and WebSocket attachment live in
 * `server/agent-registry.ts`.
 */
import type { AgentId } from '../shared/agent-protocol.ts';
import { AGENT_ACCESS_MODES, type AgentAccessMode, type AgentModelCatalog, type AgentUpgradeOffer } from '../shared/agent-runtime.ts';
import type { AgentBootstrapStatus } from '../shared/agent-runtime.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { filesystemPath } from './filesystem-path.ts';

export {
  isAgentQuestionToolCall,
  type AgentClientEvent,
  type AgentId,
  type AgentModel,
  type AgentServerEvent,
  type AgentSkill,
} from '../shared/agent-protocol.ts';
export { AGENT_ACCESS_MODES, type AgentAccessMode };

export type AgentRuntimeState = 'available' | 'unavailable' | 'failed';

export function isAgentAccessMode(value: unknown): value is AgentAccessMode {
  return typeof value === 'string' && (AGENT_ACCESS_MODES as readonly string[]).includes(value);
}

/** The name a native adapter gives a new conversation: the prompt's first
 * non-blank line, whitespace collapsed, at most 60 characters. */
export function nativeSessionTitle(prompt: string): string {
  const firstLine = prompt.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  const compact = firstLine.replace(/\s+/g, ' ');
  return compact.length > 60 ? `${compact.slice(0, 60).trimEnd()}…` : compact;
}

/** Effort identifiers are runtime-owned opaque strings. Keep the URL boundary
 * bounded and free of control characters without narrowing future runtimes to
 * a StashBase-maintained enum. */
export function parseAgentEffort(value: unknown): string | undefined {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 64
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/.test(value)
    ? value
    : undefined;
}

interface AgentCapabilities {
  connection: true;
  prompts: true;
  interrupt: true;
  transcript: true;
  approvals: true;
  history: true;
  attachments: boolean;
  /** The permission promises this runtime can honor; empty hides the control. */
  modes: readonly AgentAccessMode[];
  effort: boolean;
  /** The runtime can enumerate native models and accept an explicit choice;
   * the adapter owns whether that choice begins a session or a later turn. */
  models: boolean;
  skills: boolean;
  steering: boolean;
  titleHint: boolean;
}

export interface AgentConnectionOptions {
  windowId: string;
  telemetryConnectionId?: string;
  effort?: string;
  resume?: string;
  access?: AgentAccessMode;
  /** Undefined deliberately means "use the runtime's configured default". */
  model?: string;
  /** Registered project folder captured at connection time. */
  folder?: string;
}

export type AgentSessionFolderResolution =
  | { ok: true; folder?: string }
  | { ok: false; message: string };

/** Resolve an optional explicit session folder against project membership. */
export function resolveAgentSessionFolder(
  requested: unknown,
  memberRoots: readonly string[],
): AgentSessionFolderResolution {
  if (requested == null) return { ok: true };
  if (typeof requested !== 'string') return { ok: false, message: 'folder must be a project folder path' };
  if (!requested.trim()) return { ok: true };
  if (!filesystemPath.isAbsolute(requested)) return { ok: false, message: 'folder must be an absolute project folder path' };
  for (const root of memberRoots) {
    try {
      if (filesystemPath.equal(root, requested)) return { ok: true, folder: root };
    } catch {
      // A malformed candidate cannot equal a member root; keep checking.
    }
  }
  return { ok: false, message: 'folder is not a registered project folder' };
}

/** A session always belongs to one registered project. */
type AgentSessionScope = { kind: 'folder'; path: string };
export type AgentSessionScopeResolution =
  | { ok: true; scope: AgentSessionScope }
  | { ok: false; message: string };

export function resolveAgentSessionScope(
  requestedScope: unknown,
  requestedFolder: unknown,
  memberRoots: readonly string[],
): AgentSessionScopeResolution {
  if (requestedScope != null) return { ok: false, message: 'scope is unsupported; select a project folder' };
  const result = resolveAgentSessionFolder(requestedFolder, memberRoots);
  if (!result.ok) return result;
  return result.folder
    ? { ok: true, scope: { kind: 'folder', path: result.folder } }
    : { ok: false, message: 'Open a project before starting a chat.' };
}

/** Native adapters pin the project before starting their process. */
export function resolveSessionBinding(options: {
  folder?: string;
  currentFolder: string | null;
}): { cwd: string } {
  const cwd = options.folder ?? options.currentFolder;
  if (!cwd) throw new Error('Open a project before starting a chat.');
  return { cwd };
}

export interface AgentHistoryActions {
  list(folder: string): Promise<unknown[]>;
  messages(id: string, folder: string): Promise<unknown[]>;
  replay?(id: string, folder: string): Promise<unknown>;
  rename(id: string, title: string, folder: string): Promise<unknown>;
  remove(id: string, folder: string): Promise<void>;
}

export interface AgentAdapter {
  id: AgentId;
  label: string;
  vendor: string;
  runtime?: () => Omit<AgentRuntimeDescriptor, 'id' | 'label' | 'vendor' | 'endpoint' | 'capabilities'>;
  capabilities: AgentCapabilities;
  attach(ws: AgentRuntimeSocket, options: AgentConnectionOptions): void;
  stop(windowId?: string): void;
  stopFolder(folderAbs: string): void;
  history: AgentHistoryActions;
}

/** The registry entry shape both runtime session sets satisfy. */
export type AgentSessionTermination = {
  kind: 'scope-removed';
  folder: string;
};

export interface AgentRuntimeDescriptor {
  id: AgentId;
  label: string;
  vendor: string;
  installHint: string;
  launchCommand: string;
  endpoint: '/ws/agent';
  installed: boolean;
  source: 'bundled' | 'system' | null;
  state: AgentRuntimeState;
  bootstrap: AgentBootstrapStatus;
  version?: string | null;
  metadataPending?: true;
  updatable?: boolean;
  availableVersion?: string;
  error?: string;
  capabilities: AgentCapabilities;
  catalog?: AgentModelCatalog;
  upgrade?: AgentUpgradeOffer;
}
