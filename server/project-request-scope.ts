import { AsyncLocalStorage } from 'node:async_hooks';
import {
  attributedAgentInTurbo,
  attributedAgentSession,
  captureAgentProjectApprovalTurn,
  requestAgentProjectApproval,
  type AttributedAgentId,
  type AttributedAgentSession,
} from './agent-session-registry.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';
import { isSensitiveAgentReadPath } from './agent-file-permissions.ts';
import { ProjectOperationError } from './project-operations/errors.ts';

// Absence is an external caller; null is an attributed Chat with no project.
const requestScope = new AsyncLocalStorage<{ folder: string | null; runtime: AttributedAgentId; session: AttributedAgentSession;
  signal?: AbortSignal; turn_id?: string; runtime_version?: string }>();
const requestOrigin = new AsyncLocalStorage<'mcp' | 'http'>();

export function withAgentProjectScope<T>(sessionId: string | undefined, work: () => T, origin: 'mcp' | 'http' = 'http', signal?: AbortSignal): T {
  if (sessionId == null) return requestOrigin.run(origin, work);
  const session = attributedAgentSession(sessionId);
  if (!session) throw new ProjectOperationError('The Chat session is no longer available.', 409, 'SESSION_UNAVAILABLE');
  const turn = captureAgentProjectApprovalTurn(session);
  const lifetime = signal && turn ? AbortSignal.any([signal, turn]) : signal ?? turn;
  return requestScope.run({ folder: session.boundFolder(), runtime: session.agentId, session, signal: lifetime, ...session.diagnosticContext?.() }, work);
}

/** Transport hints never establish agent identity or change access. Only the
 * live session already accepted for project scope supplies a runtime. */
export function projectFileOperationOrigin(): { origin: 'agent' | 'mcp' | 'http'; runtime?: AttributedAgentId } {
  const session = requestScope.getStore();
  return session ? { origin: 'agent', runtime: session.runtime } : { origin: requestOrigin.getStore() ?? 'http' };
}

/** Snapshot only: never resolve a session again after an operation has failed. */
export function currentProjectDiagnosticScope(): { folder: string | null | undefined; runtime?: AttributedAgentId; turn_id?: string; runtime_version?: string } {
  const scope = requestScope.getStore();
  if (!scope) return { folder: undefined };
  const { folder, runtime, turn_id, runtime_version } = scope;
  return { folder, runtime, turn_id, runtime_version };
}

/** True when this request runs inside an attributed built-in Agent chat. */
export function isAttributedAgentRequest(): boolean {
  return Boolean(requestScope.getStore());
}

/** Bound project folder of the active built-in Agent chat, or null for
 * external/unattributed requests and project-less chats. */
export function currentAgentProjectFolder(): string | null {
  return requestScope.getStore()?.folder ?? null;
}

/** Explicit native grants never expand the StashBase MCP project boundary. */
export async function confirmSensitiveProjectRead(target: string): Promise<void> {
  const scope = requestScope.getStore();
  if (!scope || !scope.folder) return;
  if (attributedAgentInTurbo(scope.session)) return;
  const landing = await realLandingPathAsync(target);
  if (!isSensitiveAgentReadPath(target) && !(landing && isSensitiveAgentReadPath(landing))) return;
  const decision = await requestAgentProjectApproval(scope.session, {
    name: 'Read', title: 'Allow the agent to read this sensitive path?',
    input: { path: target, ...(landing && !filesystemPath.equal(landing, target) ? { resolved_path: landing } : {}) },
  }, scope.signal);
  if (!decision.allowed) throw new ProjectOperationError('Reading this sensitive path requires approval.', 403, 'READ_APPROVAL_REQUIRED');
  const current = await realLandingPathAsync(target);
  if (current !== landing || scope.signal?.aborted || !scope.session.turnInFlight()) {
    throw new ProjectOperationError('The approved read is no longer available. Request it again if needed.', 409, 'READ_APPROVAL_STALE');
  }
}

/** Search operations must select the conversation's exact namespace. */
export function assertProjectScope(folder: string): void {
  assertScopeAllows(folder, filesystemPath.equal);
}

/** A file remains inside its parent project even when a child folder is also
 * registered. Registration chooses its owner; it does not change containment. */
export function assertProjectPath(sourcePath: string): void {
  assertScopeAllows(sourcePath, filesystemPath.contains);
}

function assertScopeAllows(target: string, allows: (root: string, target: string) => boolean): void {
  const scope = requestScope.getStore();
  if (!scope) return;
  if (!scope.folder) {
    throw new ProjectOperationError('Open a project before accessing its files.', 400, 'FOLDER_REQUIRED');
  }
  if (!allows(scope.folder, target)) {
    throw new ProjectOperationError(
      'This path is outside the conversation project. StashBase MCP tools stay scoped to the bound project; use native file tools for explicitly requested external paths.',
      403,
      'PROJECT_SCOPE_MISMATCH',
    );
  }
}
