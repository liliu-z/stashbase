/**
 * Everything the workspace window is built from, resolved once at startup.
 *
 * The app names one adapter record per feature and nothing below it: which
 * port sits on HTTP, which on a desktop bridge, and how many of them there are
 * is each feature's own business, so a feature that gains a transport does not
 * change this file. What stays here is the wiring a feature cannot do for
 * itself — the bridges and the server origin it is handed — and the few
 * capabilities that belong to the desktop shell rather than to any feature.
 */
import type { ComponentProps } from 'react';

import { createAgentPreferencesAdapter, type AgentPreferencesPort } from '@/features/agent/public';
import {
  createAgentCatalogAdapter,
  createAgentContextAdapter,
  createAgentSessionAdapter,
  createSpeechAdapter,
  type VoiceTypingPorts,
  createShortcutsAdapter,
  createScheduledTasksAdapter,
  type AgentCatalogPort,
  type AgentContextPort,
  type AgentSessionPort,
  type ShortcutsPort,
  type ScheduledTasksPort,
} from '@/features/agent/public';
import { createDocumentAdapters, type DocumentAdapters } from '@/features/documents/public';
import {
  createPreparationControlAdapter,
  createPreparationStatusAdapter,
  type PreparationControlPort,
  type PreparationStatusPort,
} from '@/features/preparation/public';
import { createPublishAdapter, type PublishPort } from '@/features/publish/public';
import {
  createExactSearchAdapter,
  createIndexDecisionAdapter,
  type ExactSearchPort,
  type IndexDecisionPort,
} from '@/features/retrieval/public';
import { createTelemetryAdapter, type TelemetryPort } from '@/features/settings/public';
import {
  createAccountAdapter,
  createAgentRuntimeAdapter,
  createAppearanceAdapter,
  createSyncSettingsAdapter,
  type SyncSettingsPort,
  createSystemTextAdapter,
  createMcpAccessAdapter,
  createLocalComponentAdapter,
  createVoiceModelAdapter,
  type VoiceModelPort,
  type LocalComponentPort,
  type AccountPort,
  type AgentRuntimePort,
  type AppearancePort,
  type SystemTextPort,
  type McpAccessPort,
} from '@/features/settings/public';
import { createTemplatesIndexAdapter, type TemplatesPort } from '@/features/templates/public';
import { createUpdatesAdapter, type UpdatesPort } from '@/features/updates/public';
import {
  createWorkspaceAdapters,
  FileTree,
  ProjectWelcome,
  type WorkspaceAdapters,
  type ProjectFolderPickerPort,
} from '@/features/workspace/public';
import { createAgentSignInBrowser } from '@/platform/agent-sign-in-browser';
import { createSpeechCapture } from '@/platform/audio/speech-capture';
import { readBridge } from '@/platform/electron/bridge';
import { createExternalNavigation } from '@/platform/electron/external-navigation';
import { fileManagerLabel } from '@/platform/electron/file-manager';
import { createFolderPicker } from '@/platform/electron/folder-picker';
import { createNotificationsAdapter } from '@/platform/electron/notifications';
import type { WindowLifecycleBridge } from '@/platform/electron/window-lifecycle';
import { createErrorReporter, type ErrorReporter } from '@/platform/error-reporting';
import { createHttpClient } from '@/platform/http/client';
import { fetchAgentCatalogWire } from '@/platform/http/endpoints';
import { createUsageRecorder } from '@/platform/telemetry';
import type { AgentSignInBrowserActions } from '@/shared/domain/agent-sign-in';
import type { AppearanceSurface } from '@/shared/domain/appearance';
import { featureErrorClass } from '@/shared/domain/feature-error';
import type {
  DesktopNotificationsPort,
  NotificationPreferencesPort,
} from '@/shared/domain/notifications';

/** The folder chrome's dependencies, as the welcome screen declares them;
 *  the folder window's sidebar takes only the project port from the set. */
type ProjectChrome = Pick<ComponentProps<typeof ProjectWelcome>, 'api' | 'lifecycle'> & {
  folderPicker: ProjectFolderPickerPort;
};

export interface AppDependencies {
  notifications?: DesktopNotificationsPort & NotificationPreferencesPort;
  reportError?: ErrorReporter | undefined;
  /** The appearance the desktop remembered for this window's first paint;
   *  null on a first launch. */
  initialAppearance: AppearanceSurface | null;
  recordUsage: ReturnType<typeof createUsageRecorder>;
  signInBrowser?: AgentSignInBrowserActions;
  onInputActivity?: WindowLifecycleBridge['onInputActivity'];
  agent: {
    voice?: VoiceTypingPorts;
    /** Which runtimes a conversation can open on. Settings reads the same
     *  endpoint through its own port for its own question. */
    catalog: AgentCatalogPort;
    preferences?: AgentPreferencesPort;
    context: AgentContextPort;
    /** Default's optional model tools. */
    session: AgentSessionPort;
    shortcuts?: ShortcutsPort;
    /** The project's scheduled tasks, for its task list. */
    scheduledTasks?: ScheduledTasksPort;
  };
  documents: {
    adapters: DocumentAdapters;
    createId: () => string;
    openExternal(href: string): Promise<boolean>;
  };
  /** The shop, and the whole take-this-copy action it does not own itself. */
  templates: TemplatesPort;
  publish?: PublishPort | undefined;
  project: ProjectChrome;
  preparation: {
    controlApi: PreparationControlPort;
    statusApi: PreparationStatusPort;
  };
  retrieval: {
    decisionApi: IndexDecisionPort;
    exactSearchApi: ExactSearchPort;
  };
  settings: {
    syncApi?: SyncSettingsPort;
    registeredSyncApi?: SyncSettingsPort;
    voiceModelApi?: VoiceModelPort;
    accountApi: AccountPort;
    agentRuntimeApi: AgentRuntimePort;
    appearanceApi: AppearancePort;
    /** Hands the applied appearance to the desktop's native chrome and
     *  spellchecker. */
    setAppearance: WindowLifecycleBridge['setAppearance'];
    systemTextApi: SystemTextPort;
    telemetryApi: TelemetryPort;
    mcpAccessApi: McpAccessPort;
    localComponentApi: LocalComponentPort;
  };
  /** Keeping this build current; null outside Electron or when the build has no updater. */
  updates: UpdatesPort | null;
  workspace: {
    adapters: WorkspaceAdapters;
    /** What this platform calls the app that reveals a file. */
    revealLabel: ComponentProps<typeof FileTree>['revealLabel'];
  };
}

const AgentSignInPollError = featureErrorClass('AgentSignInPollError');

export function createDependencies(): AppDependencies {
  const bridge = readBridge();
  // Telemetry and error-reporting transports stay uninstrumented so a local
  // diagnostic timeout cannot feed back into /api/log/client-error.
  const backgroundHttp = createHttpClient(bridge.runtime.serverOrigin);
  const reportError = createErrorReporter(backgroundHttp);
  const http = createHttpClient(bridge.runtime.serverOrigin, fetch, reportError);
  const externalNavigation = createExternalNavigation(bridge.externalNavigation);
  const recordUsage = createUsageRecorder(backgroundHttp);
  const signInBrowser = createAgentSignInBrowser({
    openExternalDetailed: externalNavigation.openDetailed,
    pollCatalog: (signal) =>
      fetchAgentCatalogWire(http, { error: AgentSignInPollError }, signal, 'setup'),
    recordUsage,
  });
  const workspace = createWorkspaceAdapters({
    http,
    project: bridge.project,
    serverOrigin: bridge.runtime.serverOrigin,
    workspaceSession: bridge.workspaceSession,
  });
  return {
    ...(bridge.notifications
      ? { notifications: createNotificationsAdapter(bridge.notifications) }
      : {}),
    reportError,
    initialAppearance: bridge.runtime.appearance ?? null,
    recordUsage,
    signInBrowser,
    onInputActivity: bridge.windowLifecycle.onInputActivity,
    agent: {
      ...(bridge.speech
        ? {
            voice: {
              speech: createSpeechAdapter(http),
              capture: createSpeechCapture(bridge.speech),
            },
          }
        : {}),
      catalog: createAgentCatalogAdapter(http, signInBrowser),
      preferences: createAgentPreferencesAdapter(http),
      context: createAgentContextAdapter(http, bridge.runtime.serverOrigin),
      session: createAgentSessionAdapter(http, bridge.runtime.serverOrigin),
      shortcuts: createShortcutsAdapter(http),
      scheduledTasks: createScheduledTasksAdapter(http, bridge.scheduledTasks),
    },
    documents: {
      adapters: createDocumentAdapters({
        documentExport: bridge.documentExport,
        externalFiles: bridge.externalFiles,
        http,
        serverOrigin: bridge.runtime.serverOrigin,
        windowLifecycle: bridge.windowLifecycle,
      }),
      createId: () => globalThis.crypto.randomUUID(),
      openExternal: externalNavigation.open,
    },
    templates: createTemplatesIndexAdapter(http, bridge.runtime.serverOrigin),
    publish: createPublishAdapter(http),
    project: {
      api: workspace.project,
      folderPicker: createFolderPicker(bridge.project, reportError),
      lifecycle: workspace.lifecycle,
    },
    preparation: {
      controlApi: createPreparationControlAdapter(http),
      statusApi: createPreparationStatusAdapter(http),
    },
    retrieval: {
      decisionApi: createIndexDecisionAdapter(http),
      exactSearchApi: createExactSearchAdapter(http),
    },
    settings: {
      syncApi: createSyncSettingsAdapter(http),
      registeredSyncApi: createSyncSettingsAdapter(http, true),
      voiceModelApi: createVoiceModelAdapter(http),
      accountApi: createAccountAdapter(http, bridge.runtime.serverOrigin),
      agentRuntimeApi: createAgentRuntimeAdapter(http, signInBrowser),
      appearanceApi: createAppearanceAdapter(http),
      setAppearance: (appearance) => bridge.windowLifecycle.setAppearance(appearance),
      systemTextApi: createSystemTextAdapter(bridge.textServices),
      telemetryApi: createTelemetryAdapter(http),
      mcpAccessApi: createMcpAccessAdapter(http),
      localComponentApi: createLocalComponentAdapter(http),
    },
    updates: bridge.updates ? createUpdatesAdapter(bridge.updates, reportError) : null,
    workspace: { adapters: workspace, revealLabel: fileManagerLabel() },
  };
}
