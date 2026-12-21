import { vi } from 'vite-plus/test';

import type { AppDependencies } from '@/app/dependencies';
import type { OnboardingPort } from '@/features/onboarding/public';
import type { TemplatesPort } from '@/features/templates/public';

import { agentCatalogPort, agentContextPort, agentSessionPort } from './agent';
import { documentsApi } from './documents';
import { preparationControlApi, preparationStatusApi } from './preparation';
import { exactSearchApi, indexDecisionApi } from './retrieval';
import { accountPort, agentRuntimePort, appearancePort, mcpAccessPort } from './settings';
import { folderPicker, workspaceAdapters } from './workspace';

/** The shop's port. The index answers null by default, so a test that does not
 *  care about templates still renders the bundled snapshot rather than an
 *  empty shelf. */
export function templatesPort(overrides: Partial<TemplatesPort> = {}): TemplatesPort {
  return {
    loadIndex: vi.fn(async () => null),
    ...overrides,
  };
}

export function onboardingPort(overrides: Partial<OnboardingPort> = {}): OnboardingPort {
  return {
    load: vi.fn(async () => ({
      completed: true,
      skipped: false,
      updatedAt: null,
    })),
    save: vi.fn(async (update) => ({
      completed: update.completed ?? true,
      skipped: update.skipped ?? false,
      updatedAt: '2026-12-21T00:00:00.000Z',
    })),
    ...overrides,
  };
}
/** The whole dependency graph the shell is composed from. Every port is a
 *  `vi.fn`, so a test asserts on calls without building the rest. Override
 *  one slice at a time; each slice is complete on its own. */
export function appDependencies(overrides: Partial<AppDependencies> = {}): AppDependencies {
  const adapters = overrides.workspace?.adapters ?? workspaceAdapters();
  return {
    initialAppearance: null,
    recordUsage: vi.fn(),
    agent: {
      catalog: agentCatalogPort(),
      context: agentContextPort(),
      session: agentSessionPort().port,
    },
    documents: documentsApi(),
    templates: templatesPort(),
    project: { api: adapters.project, folderPicker: folderPicker(), lifecycle: adapters.lifecycle },
    preparation: { controlApi: preparationControlApi(), statusApi: preparationStatusApi() },
    retrieval: {
      decisionApi: indexDecisionApi(),
      exactSearchApi: exactSearchApi(),
    },
    settings: {
      accountApi: accountPort(),
      agentRuntimeApi: agentRuntimePort(),
      appearanceApi: appearancePort(),
      setAppearance: async () => undefined,
      systemTextApi: { spellcheckLanguages: async () => [] },
      telemetryApi: {
        load: async () => ({ enabled: true, available: false }),
        update: async (change) => ({
          available: false,
          ...change,
        }),
      },
      mcpAccessApi: mcpAccessPort(),
      localComponentApi: {
        load: async () => ({ status: 'not-installed', error: null }),
        retry: async () => ({ status: 'downloading', error: null }),
      },
    },
    // Outside Electron, so there is no updater to reach.
    updates: null,
    workspace: { adapters, revealLabel: 'Show in file manager' },
    ...overrides,
  };
}
