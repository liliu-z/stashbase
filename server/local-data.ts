import os from 'node:os';
import path from 'node:path';

const APP_NAME = 'StashBase';

export function appDataRoot(): string {
  if (process.env.STASHBASE_LOCAL_DATA_ROOT?.trim()) {
    return path.resolve(process.env.STASHBASE_LOCAL_DATA_ROOT.trim());
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', APP_NAME);
  }
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), APP_NAME);
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), APP_NAME);
}

export function appStateDbPath(): string {
  return path.join(appDataRoot(), 'state', 'state.db');
}

/** The old global MFS store root. This version never opens it; it stays on
 *  disk untouched, and `reapOrphanDaemons` uses it to find a daemon left
 *  by an earlier version. */
export function globalVectorStoreDir(): string {
  return path.join(appDataRoot(), 'vector-store.nosync');
}
