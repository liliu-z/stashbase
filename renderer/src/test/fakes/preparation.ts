import { vi } from 'vite-plus/test';

import type {
  PreparationControlPort,
  PreparationStatusPort,
} from '@/features/preparation/application/ports';
import type { FolderIndexStatus } from '@/shared/domain/folder-index-status';

import { RESEARCH_FOLDER } from './workspace';

/** A settled folder: nothing queued, nothing failed, no warning. */
export function folderIndexStatus(overrides: Partial<FolderIndexStatus> = {}): FolderIndexStatus {
  return {
    conversionProgress: {},
    conversionRevision: 1,
    conversionVersions: {},
    folderPath: RESEARCH_FOLDER.path,
    indexWarning: null,
    pendingConversions: [],
    preparationFailures: [],
    total: 0,
    treeVersion: 1,
    ...overrides,
  };
}

export function preparationStatusApi(
  overrides: Partial<PreparationStatusPort> = {},
): PreparationStatusPort {
  return { load: vi.fn(async () => folderIndexStatus()), ...overrides };
}

export function preparationControlApi(
  overrides: Partial<PreparationControlPort> = {},
): PreparationControlPort {
  return {
    cancel: vi.fn(async () => true),
    continuePreparation: vi.fn(async () => undefined),
    deferPreparation: vi.fn(async () => undefined),
    prepare: vi.fn(async () => undefined),
    reprocess: vi.fn(async () => 'conversion' as const),
    sync: vi.fn(async () => true),
    ...overrides,
  };
}
