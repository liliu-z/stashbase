/**
 * What each Agent turn changed in a project's Markdown files.
 *
 * The host cannot see most Agent writes. Native Write/Edit tools, Codex
 * patches and native tool writes happen outside the project file service, and a
 * shell command names no file at all. The turn lifecycle on the Agent socket is
 * the one thing every runtime shares, so the host compares the folder's
 * Markdown before a prompt reaches the runtime with what is on disk when the
 * runtime ends the turn. Anything that changed in between is the turn's,
 * including an edit the reader made during it; the review shows that edit like
 * any other and the reader keeps it.
 *
 * Recorded turns live in memory and die with the process: a durable copy of old
 * document text would need its own staleness and recovery rules. A renamed file
 * is not followed; its review answers 404 the
 * way an expired turn does.
 *
 * Tracking is best effort by design. A failed scan leaves the turn untracked
 * rather than delaying or failing it, because the Agent's work matters more
 * than the review of it.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';

import type { AgentServerEvent, AgentTurnChangedFile } from '../shared/protocols/websocket/agent-session.ts';
import { MAX_TURN_CHANGED_FILES } from '../shared/protocols/websocket/agent-session.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { readFileBytesBoundedAsync } from './active-file-operations.ts';
import { walkMarkdownSourcesAsync } from './file-listing.ts';
import { filesystemPath } from './filesystem-path.ts';
import { errorCode, errorMessage, logger } from './log.ts';
import { decodeDirectTextBytes } from './text-decoding.ts';
import { textVersion } from './text-file-transaction.ts';

const log = logger('turn-changes');

/** Baseline capture must never stall sending a prompt on slow or cloud-backed mounts. */
const DEFAULT_BASELINE_TIMEOUT_MS = RUNTIME_BUDGETS.turnChanges.baselineTimeoutMs;

/** Larger documents are not tracked for per-change prose review. */
const MAX_TRACKED_FILE_BYTES = RUNTIME_BUDGETS.turnChanges.maxTrackedFileBytes;

/** Every prompt rescans the folder, so the number of files read and held must
 *  not grow with the size of a vault. Files past either bound are untracked
 *  for that turn, never reported as created or deleted. */
const MAX_TRACKED_FILES = RUNTIME_BUDGETS.turnChanges.maxTrackedFiles;
const MAX_TRACKED_BYTES = RUNTIME_BUDGETS.turnChanges.maxTrackedBytes;

/** Enough history to review the turns of one sitting. */
const MAX_RECORDED_TURNS_PER_FOLDER = RUNTIME_BUDGETS.turnChanges.maxRecordedTurnsPerFolder;

/** A turn nobody reviews is released by age. */
const TURN_TTL_MS = RUNTIME_BUDGETS.turnChanges.turnTtlMs;

/** Coarse filesystems store mtime to the second or two. A file whose mtime is
 *  this close to when it was read could be rewritten at the same size without
 *  its mtime moving, so it is read again rather than trusted from cache. */
const RACY_MTIME_WINDOW_MS = RUNTIME_BUDGETS.turnChanges.racyMtimeWindowMs;

/** What one scan saw of one Markdown file. `version` is `textVersion` of the
 *  bytes, the token the renderer's source load returns, which is what makes
 *  the renderer's stale gate a plain string comparison. */
interface ScannedFile {
  mtimeMs: number;
  size: number;
  readAtMs: number;
  version: string;
  text: string;
}

interface FolderScan {
  /** Absolute POSIX path to the file as read. */
  files: ReadonlyMap<string, ScannedFile>;
  /** Files that exist but were past a bound or hit a transient read error. Their
   *  absence from `files` says nothing about whether the turn created or deleted them. */
  untracked: ReadonlySet<string>;
  /** Directory prefixes ('' for root, or folder-relative) whose readdir failed
   *  with a non-ENOENT error. Files beneath these prefixes are never reported as deleted. */
  unreadableDirs: ReadonlySet<string>;
  /** True when any directory or file could not be read cleanly during the scan. */
  incomplete: boolean;
}

export interface TurnBaseline {
  readonly folder: string;
  readonly scan: FolderScan;
}

export interface TurnChanges {
  turnId: string;
  files: AgentTurnChangedFile[];
  incomplete?: true;
}

/** A file the reader can open and review. `before` is the whole document
 *  before the turn, empty for a created file; `afterVersion` is what the turn
 *  left on disk. */
export interface TurnChangeBefore {
  change: 'created' | 'edited';
  before: string;
  afterVersion: string;
}

type RecordedFile = TurnChangeBefore | { change: 'deleted'; before: string };

interface RecordedTurn {
  turnId: string;
  folder: string;
  endedAt: number;
  /** Only the files the turn changed. */
  files: Map<string, RecordedFile>;
}

/** The last scan of each folder, so an unchanged file is not read again on the
 *  next prompt. Each scan builds its own map and replaces this one, so two
 *  sessions scanning the same folder never see each other's half-done work. A
 *  scan that runs out of time adds what it read, so a larger project can finish
 *  on a later prompt instead of starting over on each one. */
const scanCache = new Map<string, ReadonlyMap<string, ScannedFile>>();

/** Insertion order is end order, which the per-folder retention relies on. */
const recordedTurns = new Map<string, RecordedTurn>();

type ToolEvidence =
  | { kind: 'read' }
  | { kind: 'opaque' }
  | { kind: 'named'; paths: ReadonlySet<string> }
  | { kind: 'named-and-opaque'; paths: ReadonlySet<string> };

interface ActiveTurn {
  readonly folder: string;
  readonly folderKey: string;
  readonly toolsById: Map<string, ToolEvidence>;
  readonly directPaths: Set<string>;
  readonly overlappedPeers: Set<ActiveTurn>;
  /** Canonical path identity -> resulting version (or `'deleted'`) claimed by this turn. */
  readonly claimedChanges: Map<string, string>;
  dispatched: boolean;
  registered: boolean;
}

/** Active turns per canonical folder identity, so overlapping conversations in
 *  the same project do not attribute one conversation's edits to another. */
const activeTurnsByFolder = new Map<string, Set<ActiveTurn>>();

function createActiveTurn(folder: string): ActiveTurn {
  return {
    folder,
    folderKey: filesystemPath.identity(folder),
    toolsById: new Map(),
    directPaths: new Set(),
    overlappedPeers: new Set(),
    claimedChanges: new Map(),
    dispatched: false,
    registered: false,
  };
}

function registerActiveTurn(turn: ActiveTurn): void {
  if (turn.registered) return;
  turn.registered = true;
  let peers = activeTurnsByFolder.get(turn.folderKey);
  if (!peers) {
    peers = new Set();
    activeTurnsByFolder.set(turn.folderKey, peers);
  }
  for (const peer of peers) {
    turn.overlappedPeers.add(peer);
    peer.overlappedPeers.add(turn);
  }
  peers.add(turn);
}

function unregisterActiveTurn(turn: ActiveTurn): void {
  if (!turn.registered) return;
  turn.registered = false;
  const peers = activeTurnsByFolder.get(turn.folderKey);
  if (peers) {
    peers.delete(turn);
    if (peers.size === 0) activeTurnsByFolder.delete(turn.folderKey);
  }
  // A prompt cancelled before reaching the runtime could not have mutated disk,
  // so remove it from peers to avoid falsely treating them as concurrent.
  if (!turn.dispatched) {
    for (const peer of turn.overlappedPeers) {
      peer.overlappedPeers.delete(turn);
    }
  }
  // Drop outbound references to peers once this turn settles; still-running
  // peers keep their own reference to `turn` so they can inspect `namedPaths`
  // and `claimedChanges` until they finish too.
  turn.overlappedPeers.clear();
}

function turnNamedPathIds(turn: ActiveTurn): Set<string> {
  const paths = new Set<string>(turn.directPaths);
  for (const entry of turn.toolsById.values()) {
    if (entry.kind === 'named' || entry.kind === 'named-and-opaque') {
      for (const id of entry.paths) paths.add(id);
    }
  }
  return paths;
}

function turnHasOpaqueMutation(turn: ActiveTurn): boolean {
  for (const entry of turn.toolsById.values()) {
    if (entry.kind === 'opaque' || entry.kind === 'named-and-opaque') return true;
  }
  return false;
}

function shouldKeepConcurrentChange(
  turn: ActiveTurn,
  absPath: string,
  versionKey: string,
): boolean {
  if (turn.overlappedPeers.size === 0) return true;
  const pathId = filesystemPath.identity(absPath);
  if (turnNamedPathIds(turn).has(pathId)) return true;
  if (!turnHasOpaqueMutation(turn)) return false;
  for (const peer of turn.overlappedPeers) {
    if (turnNamedPathIds(peer).has(pathId)) return false;
    if (peer.claimedChanges.get(pathId) === versionKey) return false;
  }
  return true;
}

function resolvePathIdentity(folder: string, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return filesystemPath.identity(filesystemPath.absolute(trimmed, folder));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unwrappedToolInput(rawInput: unknown): Record<string, unknown> {
  const input = asRecord(rawInput);
  if (!input) return {};
  return asRecord(input.arguments) ?? input;
}

const READ_ONLY_TOOL_RE = /^(?:read|ls|list|glob|grep|find|search|askuserquestion|websearch|web search|webfetch|todoread|todowrite|enterplanmode|exitplanmode|skill)$/i;
const READ_ONLY_SUFFIX_RE = /(?:^|__|[:.])(?:read_file|list_directory|search_project|list_projects)$/i;
const NAMED_FILE_MUTATION_RE = /^(?:edit|multiedit|write|notebookedit|filediff)$/i;
const NAMED_FILE_MUTATION_SUFFIX_RE = /(?:^|__|[:.])(?:edit_file|write_file|delete_file|create_interactive_note)$/i;
const MOVE_FILE_SUFFIX_RE = /(?:^|__|[:.])move_file$/i;

function extractPathIds(folder: string, record: Record<string, unknown>, keys: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const key of keys) {
    const id = resolvePathIdentity(folder, record[key]);
    if (id) ids.add(id);
  }
  return ids;
}

function classifyToolEvidence(folder: string, name: string, rawInput: unknown): ToolEvidence {
  if (READ_ONLY_TOOL_RE.test(name) || READ_ONLY_SUFFIX_RE.test(name)) {
    return { kind: 'read' };
  }
  const input = unwrappedToolInput(rawInput);
  if (name === 'File change') {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    const paths = new Set<string>();
    for (const item of changes) {
      const entry = asRecord(item);
      if (!entry) continue;
      for (const id of extractPathIds(folder, entry, ['path', 'file_path', 'filePath', 'file', 'old_path', 'oldPath', 'new_path', 'newPath', 'from', 'to'])) {
        paths.add(id);
      }
    }
    return paths.size > 0 ? { kind: 'named', paths } : { kind: 'opaque' };
  }
  if (MOVE_FILE_SUFFIX_RE.test(name)) {
    const paths = extractPathIds(folder, input, ['path', 'new_path', 'newPath', 'from', 'to', 'source', 'destination', 'old_path', 'oldPath']);
    // `move_file` cascades Markdown/HTML link rewrites by default (`cascade !== false`),
    // so it may legitimately edit other Markdown files beyond source and destination.
    if (input.cascade !== false) {
      return paths.size > 0 ? { kind: 'named-and-opaque', paths } : { kind: 'opaque' };
    }
    return paths.size > 0 ? { kind: 'named', paths } : { kind: 'opaque' };
  }
  if (NAMED_FILE_MUTATION_RE.test(name) || NAMED_FILE_MUTATION_SUFFIX_RE.test(name)) {
    const paths = extractPathIds(folder, input, ['file_path', 'filePath', 'path', 'file', 'notebook_path']);
    return paths.size > 0 ? { kind: 'named', paths } : { kind: 'opaque' };
  }
  // Fail open for Bash/shell/subagent/unrecognized future tools.
  return { kind: 'opaque' };
}

function recordOutboundTurnEvent(turn: ActiveTurn, data: unknown): void {
  if (typeof data !== 'string' || !/"t":"(tool|file-diff)"/.test(data)) return;
  let parsed: { t?: unknown; id?: unknown; name?: unknown; input?: unknown; file?: unknown } | null;
  try { parsed = JSON.parse(data) as typeof parsed; } catch { return; }
  if (!parsed) return;
  if (parsed.t === 'file-diff') {
    const id = resolvePathIdentity(turn.folder, parsed.file);
    if (id) turn.directPaths.add(id);
    return;
  }
  if (parsed.t === 'tool' && typeof parsed.name === 'string') {
    const key = typeof parsed.id === 'string' && parsed.id ? parsed.id : `anon:${turn.toolsById.size}`;
    turn.toolsById.set(key, classifyToolEvidence(turn.folder, parsed.name, parsed.input));
  }
}

/** Retain entries read before a timeout alongside earlier cached reads without
 *  letting repeated aborted scans grow past the per-folder tracking bounds. */
function mergePartialScanCache(
  previous: ReadonlyMap<string, ScannedFile> | undefined,
  partial: ReadonlyMap<string, ScannedFile>,
): Map<string, ScannedFile> {
  const merged = new Map<string, ScannedFile>();
  let bytes = 0;
  for (const [abs, file] of partial) {
    if (merged.size >= MAX_TRACKED_FILES || bytes + file.size > MAX_TRACKED_BYTES) break;
    merged.set(abs, file);
    bytes += file.size;
  }
  if (previous) {
    for (const [abs, file] of previous) {
      if (merged.has(abs)) continue;
      if (merged.size >= MAX_TRACKED_FILES || bytes + file.size > MAX_TRACKED_BYTES) break;
      merged.set(abs, file);
      bytes += file.size;
    }
  }
  return merged;
}

function isUnderUnreadableDir(folder: string, absPath: string, unreadableDirs: ReadonlySet<string>): boolean {
  if (unreadableDirs.size === 0) return false;
  if (unreadableDirs.has('')) return true;
  const rel = filesystemPath.relative(folder, absPath);
  if (rel == null) return false;
  for (const prefix of unreadableDirs) {
    if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

async function scanFolder(folder: string, signal?: AbortSignal): Promise<FolderScan> {
  const previous = scanCache.get(folder);
  const files = new Map<string, ScannedFile>();
  const untracked = new Set<string>();
  const unreadableDirs = new Set<string>();
  let hadReadError = false;
  let bytes = 0;
  const scanFile = async (rel: string, full: string): Promise<void> => {
    signal?.throwIfAborted();
    const abs = filesystemPath.join(folder, rel);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(full); }
    catch (err: unknown) {
      const code = errorCode(err);
      // Gone between the directory read and the stat: absent, like any deletion.
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      // Transient I/O or permission error: never misclassify as deleted.
      untracked.add(abs);
      hadReadError = true;
      return;
    }
    if (stat.size > MAX_TRACKED_FILE_BYTES || files.size >= MAX_TRACKED_FILES || bytes + stat.size > MAX_TRACKED_BYTES) {
      untracked.add(abs);
      return;
    }
    const cached = previous?.get(abs);
    const reusable = cached
      && cached.mtimeMs === stat.mtimeMs
      && cached.size === stat.size
      && stat.mtimeMs < cached.readAtMs - RACY_MTIME_WINDOW_MS;
    let file: ScannedFile;
    if (reusable) {
      file = cached;
    } else {
      try {
        const readAtMs = Date.now();
        const content = await readFileBytesBoundedAsync(full, MAX_TRACKED_FILE_BYTES);
        // The stat precedes the read, so a write racing the read leaves a stale
        // mtime in the cache and the next scan reads the file again.
        file = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          readAtMs,
          version: textVersion(content),
          text: decodeDirectTextBytes(rel, content),
        };
      } catch {
        untracked.add(abs);
        hadReadError = true;
        return;
      }
    }
    files.set(abs, file);
    bytes += file.size;
  };
  try {
    await walkMarkdownSourcesAsync(folder, scanFile, {
      signal,
      onUnreadableDir: (rel) => {
        unreadableDirs.add(rel);
        hadReadError = true;
      },
    });
  } catch (err: unknown) {
    // Every reuse checks mtime and size, so entries from a partial scan are safe.
    if (signal?.aborted && files.size > 0) {
      scanCache.set(folder, mergePartialScanCache(scanCache.get(folder), files));
    }
    throw err;
  }
  const incomplete = hadReadError || unreadableDirs.size > 0;
  if (!incomplete) scanCache.set(folder, files);
  return { files, untracked, unreadableDirs, incomplete };
}

/** Capture the folder's Markdown as it stands before a prompt reaches the
 *  runtime. */
export async function beginTurnBaseline(folder: string, signal?: AbortSignal): Promise<TurnBaseline> {
  return { folder, scan: await scanFolder(folder, signal) };
}

/** Rescan, record what the turn changed, and say so; null when nothing did. */
export async function finishTurn(baseline: TurnBaseline, now: () => number = Date.now): Promise<TurnChanges | null> {
  return finishTurnInternal(baseline, now, null);
}

async function finishTurnInternal(
  baseline: TurnBaseline,
  now: () => number,
  activeTurn: ActiveTurn | null,
): Promise<TurnChanges | null> {
  const before = baseline.scan;
  const after = await scanFolder(baseline.folder);
  const files = new Map<string, RecordedFile>();
  const reported: AgentTurnChangedFile[] = [];
  for (const [path, file] of after.files) {
    const previous = before.files.get(path);
    if (previous ? previous.version === file.version : before.untracked.has(path) || isUnderUnreadableDir(baseline.folder, path, before.unreadableDirs)) {
      continue;
    }
    if (activeTurn && !shouldKeepConcurrentChange(activeTurn, path, file.version)) {
      continue;
    }
    const change = previous ? 'edited' : 'created';
    files.set(path, { change, before: previous?.text ?? '', afterVersion: file.version });
    reported.push({ path, change, ...countLineChanges(previous?.text ?? '', file.text) });
  }
  for (const [path, file] of before.files) {
    if (after.files.has(path) || after.untracked.has(path) || isUnderUnreadableDir(baseline.folder, path, after.unreadableDirs)) {
      continue;
    }
    if (activeTurn && !shouldKeepConcurrentChange(activeTurn, path, 'deleted')) {
      continue;
    }
    files.set(path, { change: 'deleted', before: file.text });
    reported.push({ path, change: 'deleted', ...countLineChanges(file.text, '') });
  }
  if (!files.size) return null;
  if (activeTurn) {
    for (const [changedPath, record] of files) {
      activeTurn.claimedChanges.set(
        filesystemPath.identity(changedPath),
        record.change === 'deleted' ? 'deleted' : record.afterVersion,
      );
    }
  }
  sweepExpired(now());
  const turnId = randomUUID();
  recordedTurns.set(turnId, { turnId, folder: baseline.folder, endedAt: now(), files });
  retainNewest(baseline.folder);
  reported.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const incomplete = before.incomplete || after.incomplete;
  return {
    turnId,
    files: reported.slice(0, MAX_TURN_CHANGED_FILES),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

/** The pre-turn text of one file a recorded turn changed. Reading does not
 *  consume it: the reader may review the same turn twice. */
export function turnChangeBefore(
  folder: string,
  turnId: string,
  path: string,
  now: () => number = Date.now,
): TurnChangeBefore | null {
  sweepExpired(now());
  const turn = recordedTurns.get(turnId);
  if (!turn || !filesystemPath.equal(turn.folder, folder)) return null;
  for (const [recordedPath, file] of turn.files) {
    if (!filesystemPath.equal(recordedPath, path)) continue;
    if (file.change === 'deleted') return null;
    return { change: file.change, before: file.before, afterVersion: file.afterVersion };
  }
  return null;
}

/** Removing a project, or deleting or renaming one of its folders, retires the
 *  recorded text beneath it. A retained nested project keeps its own. */
export function forgetFolderTurnChanges(folder: string, retainedRoots: readonly string[] = []): void {
  const retired = (path: string) => filesystemPath.contains(folder, path)
    && !retainedRoots.some((root) => filesystemPath.contains(root, path));
  for (const turn of [...recordedTurns.values()]) {
    for (const path of [...turn.files.keys()]) {
      if (retired(path)) turn.files.delete(path);
    }
    if (!turn.files.size) recordedTurns.delete(turn.turnId);
  }
  for (const root of [...scanCache.keys()]) {
    if (retired(root)) scanCache.delete(root);
  }
}

function sweepExpired(nowMs: number): void {
  for (const turn of [...recordedTurns.values()]) {
    if (nowMs - turn.endedAt >= TURN_TTL_MS) recordedTurns.delete(turn.turnId);
  }
}

function retainNewest(folder: string): void {
  const own = [...recordedTurns.values()].filter((turn) => filesystemPath.equal(turn.folder, folder));
  for (const turn of own.slice(0, Math.max(0, own.length - MAX_RECORDED_TURNS_PER_FOLDER))) {
    recordedTurns.delete(turn.turnId);
  }
}

/** Lines added and removed, counted as a multiset difference rather than an
 *  alignment. A moved line counts as neither, which is close enough for a
 *  summary and needs no diff dependency. */
export function countLineChanges(before: string, after: string): { additions: number; deletions: number } {
  const remaining = new Map<string, number>();
  for (const line of lines(before)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  let additions = 0;
  for (const line of lines(after)) {
    const count = remaining.get(line) ?? 0;
    if (count > 0) remaining.set(line, count - 1);
    else additions++;
  }
  let deletions = 0;
  for (const count of remaining.values()) deletions += count;
  return { additions, deletions };
}

function lines(text: string): string[] {
  if (!text) return [];
  const split = text.split(/\r?\n/);
  if (split.at(-1) === '') split.pop();
  return split;
}

function clientEventType(raw: unknown): string | null {
  try {
    const t = (JSON.parse(String(raw)) as { t?: unknown } | null)?.t;
    return typeof t === 'string' ? t : null;
  } catch {
    return null;
  }
}

/** The turn boundary an outbound event marks, if any. */
function turnBoundary(data: unknown): 'turn-start' | 'turn-end' | null {
  // Cheap filter first: every text delta passes through here, and a delta that
  // merely quotes the event is escaped, so it cannot match.
  if (typeof data !== 'string' || !/"t":"turn-(start|end)"/.test(data)) return null;
  try {
    const t = (JSON.parse(data) as { t?: unknown } | null)?.t;
    return t === 'turn-start' || t === 'turn-end' ? t : null;
  } catch { return null; }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function clientPromptTurnId(raw: unknown): string | undefined {
  try {
    const turnId = (JSON.parse(String(raw)) as { telemetryTurnId?: unknown } | null)?.telemetryTurnId;
    return typeof turnId === 'string' && UUID_RE.test(turnId) ? turnId : undefined;
  } catch {
    return undefined;
  }
}

export interface TrackAgentTurnsOptions {
  baselineTimeoutMs?: number;
  onTurnChanges?: (changes: TurnChanges, telemetryTurnId?: string) => void;
}

async function awaitWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error('Aborted');
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const onAbort = () => {
      if (done) return;
      done = true;
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.finally(() => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/**
 * Bracket every Agent turn on this socket with a baseline and a report.
 *
 * This wraps the socket rather than any runtime because it is the one seam all
 * of them pass through. Baseline capture is bounded by a short timeout so slow
 * or cloud-backed mounts never stall sending; an `interrupt` arriving before
 * the prompt has been delivered cancels the queued prompt locally and ends the
 * turn immediately without ever starting the cancelled run on the runtime.
 */
export function trackAgentTurns(
  ws: AgentRuntimeSocket,
  folder: string,
  options: TrackAgentTurnsOptions = {},
): void {
  const baselineTimeoutMs = options.baselineTimeoutMs ?? DEFAULT_BASELINE_TIMEOUT_MS;
  const emit = ws.emit.bind(ws);
  const send = ws.send.bind(ws);
  let baseline: Promise<TurnBaseline | null> | null = null;
  let baselineTurnId: string | undefined;
  let activeTurn: ActiveTurn | null = null;
  let pendingReport: Promise<void> | null = null;
  let captureAbort: AbortController | null = null;
  let captureTimer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let held: Array<[string | symbol, unknown[]]> | null = null;

  const clearPendingCapture = (): void => {
    if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
    if (captureAbort) { captureAbort.abort(); captureAbort = null; }
  };

  const clearActiveTurn = (): void => {
    if (!activeTurn) return;
    unregisterActiveTurn(activeTurn);
    activeTurn = null;
  };

  const flushHeld = (items: Array<[string | symbol, unknown[]]>): void => {
    for (const [queuedEvent, queuedArgs] of items) emit(queuedEvent, ...queuedArgs);
  };

  ws.emit = ((event: string | symbol, ...args: unknown[]): boolean => {
    if (event === 'close') {
      clearPendingCapture();
      clearActiveTurn();
      held = baseline = null;
      baselineTurnId = undefined;
      started = false;
      return emit(event, ...args);
    }
    if (held) {
      const type = event === 'message' ? clientEventType(args[0]) : null;
      if (type === 'close') {
        clearPendingCapture();
        clearActiveTurn();
        held = baseline = null;
        baselineTurnId = undefined;
        started = false;
        return emit(event, ...args);
      }
      if (type === 'interrupt') {
        // The prompt has not reached the runtime yet: cancel it locally so a
        // slow baseline never fires a cancelled prompt into an idle runtime.
        clearPendingCapture();
        clearActiveTurn();
        const queued = held;
        held = baseline = null;
        baselineTurnId = undefined;
        started = false;
        const retained = queued.filter(([queuedEvent, queuedArgs]) => {
          if (queuedEvent !== 'message') return true;
          const queuedType = clientEventType(queuedArgs[0]);
          return queuedType !== 'prompt' && queuedType !== 'steer';
        });
        flushHeld(retained);
        if (ws.readyState === ws.OPEN) {
          try { send(JSON.stringify({ t: 'turn-end', isError: false })); } catch { /* socket gone */ }
        }
        return true;
      }
      held.push([event, args]);
      return true;
    }
    const type = event === 'message' ? clientEventType(args[0]) : null;
    if (type === 'close') {
      clearPendingCapture();
      clearActiveTurn();
      baseline = null;
      baselineTurnId = undefined;
      started = false;
      return emit(event, ...args);
    }
    if (event !== 'message' || (baseline && started) || type !== 'prompt') return emit(event, ...args);
    clearPendingCapture();
    clearActiveTurn();
    held = [[event, args]];
    started = false;
    baselineTurnId = clientPromptTurnId(args[0]);
    const turn = createActiveTurn(folder);
    activeTurn = turn;
    const abort = new AbortController();
    captureAbort = abort;

    let settled = false;
    let resolveCapture!: (value: TurnBaseline | null) => void;
    const capture = new Promise<TurnBaseline | null>((resolve) => { resolveCapture = resolve; });
    const settleCapture = (value: TurnBaseline | null): void => {
      if (settled) return;
      settled = true;
      if (captureTimer) { clearTimeout(captureTimer); captureTimer = null; }
      if (captureAbort === abort) captureAbort = null;
      resolveCapture(value);
    };

    captureTimer = setTimeout(() => {
      log.debug(`baseline for ${folder} exceeded ${baselineTimeoutMs}ms; sending prompt without turn tracking`);
      abort.abort();
      settleCapture(null);
    }, baselineTimeoutMs);
    captureTimer.unref?.();

    const priorReport = pendingReport;
    void (async () => {
      if (priorReport) await awaitWithAbort(priorReport, abort.signal);
      if (activeTurn !== turn) return null;
      registerActiveTurn(turn);
      return beginTurnBaseline(folder, abort.signal);
    })()
      .then((result) => settleCapture(result))
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          log.debug(`baseline for ${folder} failed; the turn is untracked: ${errorMessage(error)}`);
        }
        settleCapture(null);
      });

    baseline = capture;
    void capture.then(() => {
      if (baseline !== capture || !held) return;
      registerActiveTurn(turn);
      turn.dispatched = true;
      const queued = held;
      held = null;
      flushHeld(queued);
    });
    return true;
  }) as typeof ws.emit;

  ws.send = ((data: Parameters<AgentRuntimeSocket['send']>[0], ...rest: unknown[]): void => {
    (send as (...args: unknown[]) => void)(data, ...rest);
    if (activeTurn) recordOutboundTurnEvent(activeTurn, data);
    if (!baseline) return;
    const boundary = turnBoundary(data);
    if (boundary === 'turn-start') {
      started = true;
      if (activeTurn) registerActiveTurn(activeTurn);
    }
    if (boundary !== 'turn-end') return;
    const pending = baseline;
    const turnId = baselineTurnId;
    const finishedTurn = activeTurn;
    baseline = null;
    baselineTurnId = undefined;
    activeTurn = null;
    started = false;
    const job = report(pending, finishedTurn, turnId);
    pendingReport = job;
    void job.finally(() => {
      if (pendingReport === job) pendingReport = null;
    });
  }) as typeof ws.send;

  async function report(
    pending: Promise<TurnBaseline | null>,
    finishedTurn: ActiveTurn | null,
    turnId?: string,
  ): Promise<void> {
    try {
      const baselineResult = await pending;
      if (!baselineResult) return;
      let changes: TurnChanges | null;
      try { changes = await finishTurnInternal(baselineResult, Date.now, finishedTurn); }
      catch (error: unknown) {
        log.debug(`rescan of ${folder} failed; the turn is untracked: ${errorMessage(error)}`);
        return;
      }
      if (!changes) return;
      try { options.onTurnChanges?.(changes, turnId); } catch { /* telemetry observer must not block delivery */ }
      if (ws.readyState !== ws.OPEN) return;
      const event: AgentServerEvent = {
        t: 'turn-changes',
        turnId: changes.turnId,
        files: changes.files,
        ...(changes.incomplete ? { incomplete: true as const } : {}),
      };
      try { send(JSON.stringify(event)); } catch { /* socket gone */ }
    } finally {
      if (finishedTurn) unregisterActiveTurn(finishedTurn);
    }
  }
}
