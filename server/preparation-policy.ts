/**
 * Per-folder automatic preparation policy persisted under AppData.
 *
 * When a project has more than `AUTO_PREPARE_PAUSE_THRESHOLD` unprepared
 * PDF/DOCX files on discovery, StashBase asks before queueing background work
 * and stores the user's decision here so subsequent focus syncs and restarts
 * honor it without nagging.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write.ts';
import { filesystemPath } from './filesystem-path.ts';
import { appDataRoot } from './local-data.ts';
import { logger } from './log.ts';

const log = logger('preparation-policy');

export type FolderPreparationPolicy = 'approved' | 'on_demand';

interface StoredPolicyEntry {
  folder: string;
  policy: FolderPreparationPolicy;
  updatedAt: string;
}

type StoredPolicyMap = Record<string, StoredPolicyEntry>;

let cachedPath: string | null = null;
let cachedPolicies: StoredPolicyMap | null = null;

function policyFilePath(): string {
  return path.join(appDataRoot(), 'state', 'preparation-policy.json');
}

function loadPolicies(): StoredPolicyMap {
  const file = policyFilePath();
  if (cachedPolicies && cachedPath === file) return cachedPolicies;
  let loaded: StoredPolicyMap = {};
  try {
    if (fs.existsSync(file)) {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
          const row = value as Record<string, unknown>;
          if (
            typeof row.folder === 'string'
            && (row.policy === 'approved' || row.policy === 'on_demand')
            && typeof row.updatedAt === 'string'
          ) {
            loaded[key] = {
              folder: row.folder,
              policy: row.policy,
              updatedAt: row.updatedAt,
            };
          }
        }
      }
    }
  } catch (err: unknown) {
    log.warn('failed to read preparation policy store; defaulting to prompt-on-threshold', err);
    loaded = {};
  }
  cachedPath = file;
  cachedPolicies = loaded;
  return loaded;
}

function savePolicies(policies: StoredPolicyMap): void {
  const file = policyFilePath();
  try {
    writeFileAtomic(file, JSON.stringify(policies, null, 2));
    cachedPath = file;
    cachedPolicies = policies;
  } catch (err: unknown) {
    log.warn('failed to save preparation policy store', err);
  }
}

export function getFolderPreparationPolicy(folderRoot: string): FolderPreparationPolicy | undefined {
  const key = filesystemPath.identity(filesystemPath.absolute(folderRoot));
  return loadPolicies()[key]?.policy;
}

export function setFolderPreparationPolicy(folderRoot: string, policy: FolderPreparationPolicy): void {
  const abs = filesystemPath.absolute(folderRoot);
  const key = filesystemPath.identity(abs);
  const next = {
    ...loadPolicies(),
    [key]: { folder: abs, policy, updatedAt: new Date().toISOString() },
  };
  savePolicies(next);
}

export function clearFolderPreparationPolicy(folderRoot: string): void {
  const key = filesystemPath.identity(filesystemPath.absolute(folderRoot));
  const current = loadPolicies();
  if (!(key in current)) return;
  const next = { ...current };
  delete next[key];
  savePolicies(next);
}

export function resetPreparationPolicyCache(): void {
  cachedPath = null;
  cachedPolicies = null;
}
