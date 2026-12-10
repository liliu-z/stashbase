import fs from 'node:fs';
import path from 'node:path';
import { resolveWritableUnderAsync } from './file-paths.ts';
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
/** Edit mode accepts ordinary StashBase text edits and blank-note creation in the folder. */
export function isStashbaseWorkspaceEdit(
  approval: { input: Record<string, unknown> },
  cwd: string | null,
): boolean {
  const tool = approval.input.tool;
  const args = approval.input.arguments as Record<string, unknown> | undefined;
  return String(approval.input.server ?? '').toLowerCase() === 'stashbase'
    && (tool === 'write_file' || tool === 'edit_file' || tool === 'create_interactive_note')
    && isPathWithinWorkspace(typeof args?.path === 'string' ? args.path : '', cwd);
}

/** Whether a native write target lands inside the project's protected
 * directories (such as `.git` or `.stashbase`). External paths return false;
 * ordinary writable project paths return false. */
export async function isProtectedProjectWriteTarget(
  targetPath: unknown,
  project: string | null,
  cwd = project,
): Promise<boolean> {
  if (!project || !cwd || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  try {
    const target = filesystemPath.absolute(targetPath, cwd);
    const relative = await filesystemPath.relativeAsync(project, target);
    if (relative) {
      await resolveWritableUnderAsync(project, relative, 'Agent write target');
      return false;
    }
    if (relative === null) {
      const [projectReal, landing] = await Promise.all([realLandingPathAsync(project), realLandingPathAsync(target)]);
      const alias = projectReal && landing ? await filesystemPath.relativeAsync(projectReal, landing) : null;
      if (alias) await resolveWritableUnderAsync(project, alias, 'Agent write target');
    }
    return false;
  } catch {
    return true;
  }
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
