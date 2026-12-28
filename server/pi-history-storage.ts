import fs from 'node:fs';
import path from 'node:path';
import type { SessionInfo } from '../shared/agent-sessions.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { appDataRoot } from './local-data.ts';

export const PI_DIFF_ENTRY = 'stashbase-file-diff';
export const PI_IMPORTED_TRANSCRIPT = 'stashbase-imported-transcript';

export function isPiSessionId(id: string): boolean {
  return /^[a-z\d_-]{1,128}$/i.test(id);
}

export function piHistoryRoot(): string {
  return path.join(appDataRoot(), 'pi', 'sessions');
}

export function piSessionPath(id: string, root = piHistoryRoot()): string {
  if (!isPiSessionId(id)) throw new Error('Invalid StashBase Agent conversation ID.');
  return path.join(root, id);
}

export function readPiSessionMetadata(directory: string): SessionInfo {
  const value = JSON.parse(fs.readFileSync(path.join(directory, 'chat.json'), 'utf8')) as SessionInfo;
  if (value.id !== path.basename(directory) || typeof value.cwd !== 'string'
      || !path.isAbsolute(value.cwd) || typeof value.title !== 'string'
      || !Number.isFinite(value.lastModified) || typeof value.hasContent !== 'boolean') {
    throw new Error('This StashBase Agent conversation could not be read.');
  }
  return value;
}

export function writePiSessionMetadata(directory: string, info: SessionInfo): void {
  fs.mkdirSync(directory, { mode: 0o700, recursive: true });
  writeFileAtomic(path.join(directory, 'chat.json'), JSON.stringify(info), { mode: 0o600 });
}

/** Stable names for transcript, tool and permission cards. The legacy importer
 * accepts OpenCode's aliases as well as Pi's current tool vocabulary. */
export function piToolName(name: string): string {
  switch (name.toLowerCase()) {
    case 'bash': return 'Bash';
    case 'read': return 'Read';
    case 'write': return 'Write';
    case 'edit': case 'patch': case 'apply_patch': return 'Edit';
    case 'multiedit': case 'multi_edit': return 'MultiEdit';
    case 'glob': case 'find': case 'list': case 'ls': return 'Glob';
    case 'grep': return 'Grep';
    case 'webfetch': case 'web_fetch': return 'WebFetch';
    case 'websearch': case 'web_search': return 'WebSearch';
    case 'todowrite': case 'todo_write': return 'TodoWrite';
    case 'todoread': case 'todo_read': return 'TodoRead';
    case 'question': return 'AskUserQuestion';
    default: return name;
  }
}
