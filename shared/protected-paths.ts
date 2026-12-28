/**
 * Shared classification for product-owned internal directories (`.stashbase*`)
 * and protected VCS metadata directories (`.git`, `.hg`, `.svn`).
 *
 * Centralizing these predicates makes intentional policy differences between
 * write protection, Files visibility, and folder imports explicit at every
 * call site instead of repeating raw string checks.
 */

/** Product-owned state directories that user writes and browsing never enter. */
export function isStashbaseInternalDirSegment(segment: string): boolean {
  const folded = segment.toLowerCase();
  return folded === '.stashbase' || folded.startsWith('.stashbase-');
}

/** Version-control metadata directories protected from Agent/project mutations. */
function isProtectedVcsDirSegment(
  segment: string,
  options: { includeSvn?: boolean } = {},
): boolean {
  const folded = segment.toLowerCase();
  return folded === '.git'
    || folded === '.hg'
    || (options.includeSvn === true && folded === '.svn');
}

/** Workspace directories native Agent writes must never modify in Auto or Turbo. */
export function isProtectedWorkspaceDirSegment(segment: string): boolean {
  return isProtectedVcsDirSegment(segment) || isStashbaseInternalDirSegment(segment);
}

/** Hidden directories that never surface in Files even when hidden files are shown. */
export function isProtectedHiddenDirSegment(segment: string): boolean {
  return isProtectedVcsDirSegment(segment, { includeSvn: true }) || isStashbaseInternalDirSegment(segment);
}
