import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProtectedWorkspaceDirSegment } from '../shared/protected-paths.ts';
import { STASHBASE_MCP_WRITE_TOOLS } from '../shared/stashbase-mcp-tools.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';
import { registeredRootForAbs } from './folder.ts';
import { attachRoot, resolveUploadedAttachmentForFolder } from './transient-attachments.ts';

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

/** True for an exact live transient chat attachment uploaded for `folder`.
 *  Use ONLY for read-only file-inspection tools (never shell writes/cd/exec). */
function isAllowedTransientAttachmentRead(target: unknown, folder: string | null): boolean {
  if (!folder || typeof target !== 'string' || !target.trim()) return false;
  if (target.split(/[\\/]/).includes('..')) return false;
  if (!filesystemPath.isAbsolute(target)) return false;
  return Boolean(resolveUploadedAttachmentForFolder(target, folder));
}

/** True for ordinary non-sensitive reads inside system temp roots (`/tmp` or
 *  `os.tmpdir()`), excluding StashBase's private transient-attachment root and
 *  any other registered StashBase project folder. */
export async function isOrdinaryTempRead(target: unknown, folder: string | null, cwd = folder): Promise<boolean> {
  if (!cwd || typeof target !== 'string' || !target.trim()) return false;
  if (target.split(/[\\/]/).includes('..') || cwd.split(/[\\/]/).includes('..')) return false;
  try {
    const abs = filesystemPath.absolute(target, cwd);
    if (isSensitiveAgentReadPath(abs)) return false;
    const landing = await realLandingPathAsync(abs);
    if (!landing || isSensitiveAgentReadPath(landing)) return false;

    const projectReal = folder ? await realLandingPathAsync(folder) : null;
    const tempCandidates = process.platform === 'win32'
      ? [os.tmpdir()]
      : ['/tmp', os.tmpdir()];
    const tempRoots = (await Promise.all(tempCandidates.map(realLandingPathAsync))).filter((root): root is string => Boolean(root));
    let inTemp = false;
    for (const root of tempRoots) {
      // If the bound project itself lives inside a temp root, never treat sibling
      // folders in that same temp root as auto-allowed scratch space.
      if (projectReal && await filesystemPath.containsAsync(root, projectReal)) continue;
      if (await filesystemPath.containsAsync(root, landing)) {
        inTemp = true;
        break;
      }
    }
    if (!inTemp) return false;

    // Never bypass project-bound transient attachment isolation.
    if (await isInsideAttachmentRoot(abs, landing)) return false;

    // Never silently read another registered StashBase project that happens to live under temp.
    const registered = registeredRootForAbs(abs) ?? registeredRootForAbs(landing);
    if (registered) {
      const registeredReal = await realLandingPathAsync(registered);
      const sameProject = Boolean(
        (folder && await filesystemPath.sameExistingPathAsync(registered, folder))
        || (projectReal && registeredReal && await filesystemPath.sameExistingPathAsync(registeredReal, projectReal)),
      );
      if (!sameProject) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function isInsideAttachmentRoot(abs: string, landing: string | null): Promise<boolean> {
  const attachments = await realLandingPathAsync(attachRoot());
  return (await filesystemPath.containsAsync(attachRoot(), abs))
    || Boolean(attachments && landing && await filesystemPath.containsAsync(attachments, landing));
}

interface ResolvedNonSensitiveRead {
  readonly abs: string;
  readonly inAttachmentRoot: boolean;
  readonly landing: string | null;
}

async function resolveNonSensitiveLocalRead(
  target: unknown,
  folder: string | null,
  cwd: string | null,
): Promise<ResolvedNonSensitiveRead | null> {
  if (typeof target !== 'string' || !target.trim()) return null;
  const base = cwd ?? folder;
  if (!base && !filesystemPath.isAbsolute(target)) return null;
  try {
    const abs = base ? filesystemPath.absolute(target, base) : filesystemPath.absolute(target);
    if (isSensitiveAgentReadPath(abs)) return null;
    const landing = await realLandingPathAsync(abs);
    if (landing && isSensitiveAgentReadPath(landing)) return null;
    return {
      abs,
      inAttachmentRoot: await isInsideAttachmentRoot(abs, landing),
      landing,
    };
  } catch {
    return null;
  }
}

/** True for any non-sensitive local file read (lexical and symlink landing),
 *  while keeping sensitive credential paths and other projects' private
 *  transient chat attachments gated behind explicit approval. */
export async function isAllowedAgentFileRead(target: unknown, folder: string | null, cwd = folder): Promise<boolean> {
  const resolved = await resolveNonSensitiveLocalRead(target, folder, cwd);
  if (!resolved) return false;
  if (!resolved.inAttachmentRoot) return true;
  return isAllowedTransientAttachmentRead(resolved.abs, folder)
    || Boolean(resolved.landing && isAllowedTransientAttachmentRead(resolved.landing, folder));
}

/** True for any non-sensitive local directory search/listing (lexical and
 *  symlink landing), excluding sensitive credential paths and StashBase's
 *  private transient-attachment store. */
export async function isAllowedAgentDirRead(target: unknown, folder: string | null, cwd = folder): Promise<boolean> {
  const resolved = await resolveNonSensitiveLocalRead(target, folder, cwd);
  return Boolean(resolved && !resolved.inAttachmentRoot);
}

/** Whether a file-change grant remains entirely inside the opened folder. */
export function isWorkspaceFileChange(
  params: Record<string, unknown> | undefined,
  cwd: string | null,
): boolean {
  return isPathWithinWorkspace(typeof params?.grantRoot === 'string' ? params.grantRoot : '', cwd);
}
const STASHBASE_WORKSPACE_EDIT_TOOLS = STASHBASE_MCP_WRITE_TOOLS;

/** Auto mode accepts in-project text edits and blank interactive note creation via StashBase MCP. */
export function isStashbaseWorkspaceEdit(
  approval: { input: Record<string, unknown> },
  cwd: string | null,
): boolean {
  const tool = approval.input.tool;
  const args = approval.input.arguments as Record<string, unknown> | undefined;
  return String(approval.input.server ?? '').toLowerCase() === 'stashbase'
    && typeof tool === 'string'
    && STASHBASE_WORKSPACE_EDIT_TOOLS.has(tool)
    && isPathWithinWorkspace(typeof args?.path === 'string' ? args.path : '', cwd);
}

/** Whether a StashBase MCP tool writes to a target path that must respect
 *  protected project directories (`.git`, `.hg`, `.stashbase`). */
export function isStashbaseWriteTool(tool: unknown): tool is string {
  return typeof tool === 'string' && STASHBASE_WORKSPACE_EDIT_TOOLS.has(tool);
}

/** Protected VCS and StashBase internal directory segments that native Agent
 *  file writes must never modify in either Auto or Turbo mode. */
function isProtectedProjectSegment(segment: string): boolean {
  return isProtectedWorkspaceDirSegment(segment);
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
