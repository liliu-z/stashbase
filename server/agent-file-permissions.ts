import fs from 'node:fs';
import path from 'node:path';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';

/** Files identifiable as credentials by name, including through a path alias. */
export function isSensitiveAgentReadPath(path: string): boolean {
  return path.replace(/\\/g, '/').split('/').some(segment =>
    /^(?:\.env(?:\..*)?|\.ssh|\.gnupg|\.aws|\.kube|\.docker|\.git-credentials|\.netrc|_netrc|\.npmrc|\.pypirc|application_default_credentials\.json|credentials(?:\.[a-z0-9_-]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx|kdbx))$/i.test(segment));
}

export async function isOrdinaryProjectRead(target: unknown, folder: string | null, cwd = folder): Promise<boolean> {
  if (!folder || !cwd || typeof target !== 'string' || !target.trim()) return false;
  // A native tool can resolve "link/.." after following the link, unlike
  // lexical normalization. Leave parent traversal to explicit approval.
  if (target.split(/[\\/]/).includes('..') || cwd.split(/[\\/]/).includes('..')) return false;
  try {
    const abs = filesystemPath.absolute(target, cwd);
    if (isSensitiveAgentReadPath(abs) || !await filesystemPath.containsAsync(folder, abs)) return false;
    const [project, landing] = await Promise.all([realLandingPathAsync(folder), realLandingPathAsync(abs)]);
    return !!(project && landing && !isSensitiveAgentReadPath(landing) && await filesystemPath.containsAsync(project, landing));
  } catch {
    return false;
  }
}

/** Whether a file-change grant remains entirely inside the opened folder. */
export function isWorkspaceFileChange(
  params: Record<string, unknown> | undefined,
  cwd: string | null,
): boolean {
  return isPathWithinWorkspace(typeof params?.grantRoot === 'string' ? params.grantRoot : '', cwd);
}
/** Auto mode accepts in-project blank interactive note creation via StashBase MCP. */
export function isStashbaseWorkspaceEdit(
  approval: { input: Record<string, unknown> },
  cwd: string | null,
): boolean {
  const tool = approval.input.tool;
  const args = approval.input.arguments as Record<string, unknown> | undefined;
  return String(approval.input.server ?? '').toLowerCase() === 'stashbase'
    && tool === 'create_interactive_note'
    && isPathWithinWorkspace(typeof args?.path === 'string' ? args.path : '', cwd);
}

const BUILTIN_EXTERNAL_ONLY_MCP_TOOLS = new Set([
  'list_projects',
  'create_project',
  'list_directory',
]);

/** Refuse built-in StashBase MCP calls that are unavailable or target paths
 *  outside the bound project before showing an approval card that would still
 *  be rejected by the host MCP server. */
export function stashbaseMcpOutOfScopeReason(
  tool: unknown,
  args: Record<string, unknown> | undefined,
  cwd: string | null,
): string | null {
  if (typeof tool !== 'string' || !tool) return null;
  if (tool === 'write_file' || tool === 'edit_file') {
    return 'StashBase MCP write_file and edit_file are not enabled in built-in chats; use your native Write or Edit tool instead.';
  }
  if (BUILTIN_EXTERNAL_ONLY_MCP_TOOLS.has(tool)) {
    return `StashBase MCP ${tool} is only available to external MCP clients; use your native tools instead.`;
  }
  if (tool === 'create_interactive_note') {
    if (typeof args?.path === 'string' && args.path.trim() && !isPathWithinWorkspace(args.path, cwd)) {
      return 'StashBase MCP create_interactive_note only creates notes inside the current project. Use native Write/Edit tools for explicitly requested external paths.';
    }
    return null;
  }
  if (tool === 'delete_file') {
    if (typeof args?.path === 'string' && args.path.trim() && !isPathWithinWorkspace(args.path, cwd)) {
      return 'StashBase MCP delete_file only deletes files inside the current project. Use a native tool or shell command within session permissions for explicitly requested external paths.';
    }
    return null;
  }
  if (tool === 'move_file') {
    if ([args?.path, args?.new_path].some((value) => typeof value === 'string' && value.trim() && !isPathWithinWorkspace(value, cwd))) {
      return 'StashBase MCP move_file only moves files within the current project. Use native tools or shell commands within session permissions for explicitly requested external paths.';
    }
    return null;
  }
  return null;
}

/** Protected VCS and StashBase internal directory segments that native Agent
 *  file writes must never modify in either Auto or Turbo mode. */
function isProtectedProjectSegment(segment: string): boolean {
  const folded = segment.toLowerCase();
  return folded === '.git' || folded === '.hg' || folded === '.stashbase' || folded.startsWith('.stashbase-');
}

function hasProtectedProjectSegment(relative: string): boolean {
  return relative.replace(/\\/g, '/').split('/').some((segment) => segment.length > 0 && isProtectedProjectSegment(segment));
}

export type ProjectNativeWriteClassification = 'allow' | 'ask' | 'deny';

/** Classify a native file write target for Auto mode and protected-dir checks:
 *  - `deny`: lands inside `.git`, `.hg`, or `.stashbase` (including case aliases,
 *    Windows 8.3 short names, and symlink/junction landings).
 *  - `allow`: ordinary non-protected target resolving inside the bound project.
 *  - `ask`: external target, symlink escaping the project, or unresolved path. */
export async function classifyProjectNativeWrite(
  targetPath: unknown,
  project: string | null,
  cwd = project,
): Promise<ProjectNativeWriteClassification> {
  if (!project || !cwd || typeof targetPath !== 'string' || !targetPath.trim()) return 'ask';
  let target: string;
  try {
    target = filesystemPath.absolute(targetPath, cwd);
  } catch {
    return 'ask';
  }
  try {
    const [relative, projectReal, landing] = await Promise.all([
      filesystemPath.relativeAsync(project, target),
      realLandingPathAsync(project),
      realLandingPathAsync(target),
    ]);
    const landed = projectReal && landing ? await filesystemPath.relativeAsync(projectReal, landing) : null;
    if ((relative !== null && hasProtectedProjectSegment(relative))
      || (landed !== null && hasProtectedProjectSegment(landed))) {
      return 'deny';
    }
    if (targetPath.split(/[\\/]/).includes('..') || cwd.split(/[\\/]/).includes('..')) {
      return 'ask';
    }
    if (relative !== null && landed !== null) {
      return 'allow';
    }
    return 'ask';
  } catch {
    return 'ask';
  }
}

/** Whether a native write target lands inside the project's protected
 * directories (`.git`, `.hg`, `.stashbase`). External paths return false;
 * ordinary writable project paths return false. */
export async function isProtectedProjectWriteTarget(
  targetPath: unknown,
  project: string | null,
  cwd = project,
): Promise<boolean> {
  return (await classifyProjectNativeWrite(targetPath, project, cwd)) === 'deny';
}

/** Whether `candidate` resolves inside the opened folder, following links. */
export function isPathWithinWorkspace(candidate: string, cwd: string | null): boolean {
  if (!cwd || !candidate) return false;
  const workspace = resolvedExistingPath(cwd);
  const target = resolvedExistingPath(candidate);
  if (!workspace || !target) return false;
  const relative = path.relative(workspace, target);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function resolvedExistingPath(candidate: string): string | null {
  const absolute = path.resolve(candidate);
  let existing = absolute;
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return null;
    existing = parent;
  }
  try {
    return path.resolve(fs.realpathSync.native(existing), path.relative(existing, absolute));
  } catch {
    return null;
  }
}
