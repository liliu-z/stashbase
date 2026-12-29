/**
 * Concurrent-turn attribution for folder-scoped Markdown change tracking.
 *
 * When only one turn runs in a folder, every Markdown diff between its
 * baseline and rescan belongs to that turn (including reader edits and shell
 * scripts). When multiple conversations overlap in the same folder, this
 * module uses the outbound `tool` and `file-diff` events observed on each
 * socket to keep one conversation's edits from being attributed to another.
 *
 * Unknown or shell tools fail open as opaque mutations, and `(path, version)`
 * claims prevent duplicate attribution even when two concurrent turns both
 * run opaque commands.
 */
import { filesystemPath } from './filesystem-path.ts';

type ToolEvidence =
  | { kind: 'read' }
  | { kind: 'opaque' }
  | { kind: 'named'; paths: ReadonlySet<string> }
  | { kind: 'named-and-opaque'; paths: ReadonlySet<string> };

export interface ActiveTurn {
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

/** Active turns per canonical folder identity. */
const activeTurnsByFolder = new Map<string, Set<ActiveTurn>>();

export function createActiveTurn(folder: string): ActiveTurn {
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

export function registerActiveTurn(turn: ActiveTurn): void {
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

export function unregisterActiveTurn(turn: ActiveTurn): void {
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

export function shouldKeepConcurrentChange(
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

export function recordClaimedChange(turn: ActiveTurn, absPath: string, versionKey: string): void {
  turn.claimedChanges.set(filesystemPath.identity(absPath), versionKey);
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

export function recordOutboundTurnEvent(turn: ActiveTurn, data: unknown): void {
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
