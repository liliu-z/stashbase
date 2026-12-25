/**
 * HTTP-layer helpers used by every route module: error envelope,
 * folder-open gate, and the OS file-manager
 * spawn (used by the reveal route).
 *
 * Kept separate from the route files so they can be imported without
 * pulling in Express route registration side effects.
 */
import express from 'express';
import childProcess from 'node:child_process';
import path from 'node:path';
import { logger, errorMessage, errorCode } from './log.ts';
import { filesystemPath } from './filesystem-path.ts';
import { getCurrentFolder, runWithFolderRoot, runWithWindowId, WINDOW_ID_HEADER } from './folder.ts';

const log = logger('http');

export { HttpError, type HttpErrorOptions } from './http-error.ts';

/** Standard error envelope: `{ error: string, code?: string }` with an
 *  HTTP status code chosen by the situation. `NO_FOLDER` translates a
 *  thrown `requireCurrentFolder` failure from the files layer into the
 *  conventional 412 the client expects. */
export function sendError(res: express.Response, err: unknown): void {
  if (res.locals) res.locals.diagnosticError = err;
  if (errorCode(err) === 'NO_FOLDER') {
    res.status(412).json({ error: 'no folder open', code: 'NO_FOLDER' });
    return;
  }
  if (errorCode(err) === 'FOLDER_NOT_FOUND') {
    res.status(404).json({ error: 'folder not found', code: 'FOLDER_NOT_FOUND' });
    return;
  }
  if (errorCode(err) === 'FILE_CHANGED') {
    res.status(409).json({
      error: errorMessage(err),
      code: 'FILE_CHANGED',
      currentVersion: (err as { currentVersion?: unknown }).currentVersion ?? null,
    });
    return;
  }
  if (errorCode(err) === 'ENAMETOOLONG') {
    res.status(400).json({
      error: 'file path is too long for this filesystem',
      code: 'PATH_TOO_LONG',
    });
    return;
  }
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number' && status >= 400 && status <= 599) {
    const code = typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined;
    res.status(status).json({ error: errorMessage(err), ...(code ? { code } : {}) });
    return;
  }
  res.status(500).json({ error: errorMessage(err) });
}

/** Mutating active-folder routes accept an optional explicit `?folder=`.
 *  Present, it must name the window's active folder: a mismatch is a lost
 *  renderer scope and answers `409 FOLDER_CHANGED`, never permission to act
 *  on the window's newer folder. Absent, the window's folder applies for
 *  callers that predate explicit scope. Captures the active root BEFORE any
 *  await and returns it on success, or null after responding. */
export async function guardExplicitFolder(
  req: express.Request,
  res: express.Response,
): Promise<string | null> {
  const pinned = getCurrentFolder();
  const rawFolder = typeof req.query.folder === 'string' ? req.query.folder : '';
  if (rawFolder) {
    let matchesActiveFolder = false;
    if (pinned && filesystemPath.isAbsolute(rawFolder)) {
      try {
        matchesActiveFolder = await filesystemPath.equalAsync(pinned, rawFolder);
      } catch {
        // A missing or malformed expected folder is a lost renderer scope,
        // never permission to fall through to the window's newer folder.
      }
    }
    if (!matchesActiveFolder) {
      res.status(409).json({
        code: 'FOLDER_CHANGED',
        error: 'the requested folder is no longer active in this window',
      });
      return null;
    }
  }
  if (!pinned) {
    res.status(412).json({ error: 'no folder open', code: 'NO_FOLDER' });
    return null;
  }
  return pinned;
}

/** Pin the window's active folder before any async work and run `fn` inside
 *  `runWithFolderRoot(pinned, ...)` so an in-flight mutation can never drift
 *  onto a different project if the window switches while waiting on a lock. */
export async function withGuardedActiveFolder(
  req: express.Request,
  res: express.Response,
  fn: (folderRoot: string) => Promise<void> | void,
): Promise<void> {
  const pinned = await guardExplicitFolder(req, res);
  if (!pinned) return;
  try {
    await runWithFolderRoot(pinned, () => fn(pinned));
  } catch (err: unknown) {
    if (!res.headersSent) sendError(res, err);
  }
}

/** Wraps an async Express handler so rejected promises and synchronous throws
 *  are forwarded to Express's error pipeline via `next(err)`. */
export function asyncHandler(
  fn: (req: express.Request, res: express.Response, next: express.NextFunction) => Promise<unknown> | unknown,
): express.RequestHandler {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch(next);
  };
}

/** Express middleware: 412 when no folder is currently open. Mounted on
 *  the path prefixes (/api/files, /api/folders, …) that
 *  rely on `getCurrentFolder()` returning a value. Routes that work
 *  before a folder is open (welcome screen) stay outside the prefix. */
const FOLDER_EXPLICIT_ROUTES = new Set([
  'POST /api/files/prepare',
  'POST /api/files/reprocess',
  'POST /api/files/cancel-preparation',
]);

function hasFolderScopedAssetPath(req: express.Request): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const routePath = `${req.baseUrl}${req.path}`;
  return /^\/asset(?:-derived)?\/(?:__window\/[^/]+\/)?__folder\/[^/]+\//u.test(
    routePath,
  );
}

export const requireFolder: express.RequestHandler = (req, res, next) => {
  if (!getCurrentFolder()) {
    const route = `${req.method.toUpperCase()} ${req.baseUrl}${req.path}`;
    const explicitFolder = req.body?.folder;
    if (
      hasFolderScopedAssetPath(req) ||
      (FOLDER_EXPLICIT_ROUTES.has(route) &&
        typeof explicitFolder === 'string' &&
        explicitFolder.trim())
    ) {
      return next();
    }
    return res.status(412).json({ error: 'no folder open', code: 'NO_FOLDER' });
  }
  next();
};

export const withWindowContext: express.RequestHandler = (req, _res, next) => {
  // The header is the primary channel — every fetch via `api.ts` sets
  // it. Browser-loaded URLs (`<img src="/asset/…">`, iframe src) can't
  // attach custom headers, so assets carry either a legacy `?windowId=`
  // query or the path form `/asset/__window/<id>/...`. The path form is
  // required for iframe `<base href>` because relative image/css/font
  // URLs inherit the base path, but not its query string.
  const header = req.header(WINDOW_ID_HEADER);
  const fromQuery = typeof req.query.windowId === 'string' ? req.query.windowId : undefined;
  const fromAssetPath = assetWindowIdFromPath(req.path);
  runWithWindowId(header ?? fromQuery ?? fromAssetPath, next);
};

function assetWindowIdFromPath(reqPath: string): string | undefined {
  const prefix = reqPath.startsWith('/asset/__window/')
    ? '/asset/__window/'
    : null;
  if (!prefix) return undefined;
  const rest = reqPath.slice(prefix.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  try {
    return decodeURIComponent(rest.slice(0, slash));
  } catch {
    return undefined;
  }
}

/** Open the OS file manager focused on the given absolute path. macOS
 *  `open -R` selects the file in Finder; Windows uses `explorer /select`;
 *  Linux falls back to opening the containing directory since most
 *  desktops don't have a portable "reveal one file" command. */
/** The file-manager command that shows `absPath` selected. Explorer parses its
 *  own command line: Node's automatic quoting of a spaced argument hides the
 *  `/select,` switch, and an unquoted comma splits the path, so on Windows the
 *  path is quoted inside the switch and passed verbatim. */
export function fileManagerRevealCommand(absPath: string, platform: NodeJS.Platform = process.platform): {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
} {
  if (platform === 'darwin') return { command: 'open', args: ['-R', absPath] };
  if (platform === 'win32') {
    return {
      command: 'explorer.exe',
      args: [`/select,"${path.win32.normalize(absPath)}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { command: 'xdg-open', args: [path.dirname(absPath)] };
}

export function revealInOsFileManager(absPath: string): void {
  const { command: cmd, args, windowsVerbatimArguments } = fileManagerRevealCommand(absPath);
  const proc = childProcess.spawn(cmd, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments });
  proc.on('error', (err) => {
    log.warn(`reveal: spawn ${cmd} failed:`, err);
  });
  proc.unref();
}
