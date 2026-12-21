/** The agent feature's ports: the services a conversation, its catalog,
 *  and context reach through, each implemented in
 *  `infrastructure/`. */

import type {
  AgentContextExtra,
  AgentHistoryExtra,
} from '@/features/agent/application/failure-messages';
import type { AgentAccessMode } from '@/features/agent/domain/access';
import type { AgentCatalog } from '@/features/agent/domain/agent-catalog';
import type { AgentHistoryEntry } from '@/features/agent/domain/conversation-history';
import type { ResolvedContextFile as ResolvedContextText } from '@/features/agent/domain/prompt-context';
import type { ProjectShortcuts, ShortcutDraft } from '@/features/agent/domain/prompt-shortcuts';
import type {
  ProjectSchedule,
  ScheduledRunOutcome,
  ScheduledTaskDraft,
} from '@/features/agent/domain/scheduled-tasks';
import type {
  AgentId,
  AgentScope,
  AgentSessionEvent,
  AgentTranscriptBlock,
} from '@/features/agent/domain/session';
import type { AgentSessionCommand } from '@/features/agent/domain/session-command';
import type { AgentPreparationRequestOptions } from '@/shared/domain/agent-sign-in';
import { featureErrorClass, type FeatureError } from '@/shared/domain/feature-error';
import type { SourceReference } from '@/shared/domain/source-reference';

export interface AgentCatalogPort {
  /** Setup and chat read readiness immediately. Chat also refreshes model information. */
  listAgents(signal: AbortSignal, view?: 'setup' | 'chat'): Promise<AgentCatalog>;
  /** Starts a preparation step, or `stop`s waiting on one the reader started,
   *  such as a browser sign-in; the answer is the catalog that follows. */
  prepareAgent(
    id: AgentId,
    action: 'bootstrap' | 'login' | 'stop' | 'update',
    signal: AbortSignal,
    options?: AgentPreparationRequestOptions,
  ): Promise<AgentCatalog>;
}

interface AgentReplay {
  transcript: AgentTranscriptBlock[];
  effort: string | null;
}

export interface AgentSocket {
  close(): void;
  send?(command: AgentSessionCommand): boolean;
  sendConfirmed?(command: AgentSessionCommand, received: () => void): boolean;
  reattach?(): void;
}

export interface AgentConnectionListener {
  telemetryTurnId?(): string | undefined;
  onEvent(event: AgentSessionEvent): void;
  onClose(reconnectWithinMs?: number): void;
  onReattached?(): void;
  onReattachRefused?(): void;
  onInvalidResponse(): void;
}

/** What opening a session needs: which runtime, over which scope, and the
 *  optional turn settings. Named here rather than restated at the call sites,
 *  so the adapter that builds the socket URL maps this one shape. */
export interface AgentConnectRequest {
  agent: AgentId;
  scope: AgentScope;
  resume?: string | undefined;
  effort?: string | undefined;
  model?: string | undefined;
  access?: AgentAccessMode | undefined;
}

export interface AgentSessionPort {
  connect(request: AgentConnectRequest, listener: AgentConnectionListener): AgentSocket;
  list(agent: AgentId, scope: AgentScope, signal: AbortSignal): Promise<AgentHistoryEntry[]>;
  replay(entry: AgentHistoryEntry, signal: AbortSignal): Promise<AgentReplay>;
  rename(entry: AgentHistoryEntry, title: string, signal: AbortSignal): Promise<AgentHistoryEntry>;
  remove(entry: AgentHistoryEntry, signal: AbortSignal): Promise<void>;
}

export interface AgentReconnectScheduler {
  wait(delayMs: number, signal: AbortSignal): Promise<void>;
  jitter(delayMs: number): number;
}

export type AgentSessionError = FeatureError;
export const AgentSessionError = featureErrorClass('AgentSessionError');

export type AgentHistoryError = FeatureError<AgentHistoryExtra>;
export const AgentHistoryError = featureErrorClass<AgentHistoryExtra>('AgentHistoryError');

export type AgentContextError = FeatureError<AgentContextExtra>;
export const AgentContextError = featureErrorClass<AgentContextExtra>('AgentContextError');

/** The domain's resolved file plus the member folder label the route names. */
export interface ResolvedContextFile extends ResolvedContextText {
  readonly folder: string;
}

export interface AgentUploadOutcome {
  readonly error?: string | undefined;
  readonly name: string;
  readonly path?: string | undefined;
}

export type AgentAttachmentSource = 'composer' | 'drop_chat' | 'paste';

export interface AgentContextPort {
  /** Resolves one project source to what the Agent should read. A missing
   *  file is `not-found`; a format the Agent cannot read is `unsupported`. */
  resolve(
    source: SourceReference,
    signal: AbortSignal,
    telemetryTurnId?: string,
  ): Promise<ResolvedContextFile>;
  /** Uploads transient files outside every project folder; outcomes follow
   *  request order. */
  upload(
    files: File[],
    signal: AbortSignal,
    folderPath: string,
    source?: AgentAttachmentSource,
  ): Promise<AgentUploadOutcome[]>;
}

/** Explicit choices only: opening history and catalog readiness never write this. */
export interface ProjectAgentPreference {
  scope: string;
  agent: AgentId;
  accessMode?: AgentAccessMode | undefined;
  models?: Partial<Record<AgentId, string | null | undefined>> | undefined;
  efforts?: Partial<Record<AgentId, string | null | undefined>> | undefined;
}

export interface AgentPreferencesPort {
  load(signal: AbortSignal): Promise<{
    defaultAgent: AgentId;
    defaultAccessMode?: AgentAccessMode | undefined;
    defaultModels?: ProjectAgentPreference['models'];
    defaultEfforts?: ProjectAgentPreference['efforts'];
    projects: ProjectAgentPreference[];
  }>;
  save(
    scope: AgentScope,
    agent: AgentId,
    signal: AbortSignal,
    change?: { model?: string | null; effort?: string | null; accessMode?: AgentAccessMode },
  ): Promise<void>;
}

export const ShortcutsError = featureErrorClass<'conflict' | 'invalid-shortcut' | 'limit'>(
  'ShortcutsError',
);
export interface ShortcutsPort {
  read(folder: string, signal: AbortSignal): Promise<ProjectShortcuts>;
  save(
    folder: string,
    baseVersion: string | null,
    shortcut: ShortcutDraft,
    signal: AbortSignal,
  ): Promise<ProjectShortcuts>;
  remove(
    folder: string,
    baseVersion: string | null,
    shortcutId: string,
    signal: AbortSignal,
  ): Promise<ProjectShortcuts>;
  dismissSuggestion(
    folder: string,
    suggestionId: string,
    signal: AbortSignal,
  ): Promise<ProjectShortcuts>;
}

/** `conflict`: the task file changed since it was read. `invalid-file`: the
 *  file cannot be read as tasks, so the form will not write it. `invalid-task`:
 *  the task itself was refused. `not-found`: the task left the file. */
export type ScheduledTasksExtra = 'conflict' | 'invalid-file' | 'invalid-task' | 'not-found';
export type ScheduledTasksError = FeatureError<ScheduledTasksExtra>;
export const ScheduledTasksError = featureErrorClass<ScheduledTasksExtra>('ScheduledTasksError');

/** Run now's answer: how the run went, or why it could not be asked for. */
export type ScheduledRunNowResult =
  | { readonly ok: true; readonly outcome: ScheduledRunOutcome }
  | { readonly ok: false; readonly message: string };

/** A project's task list: read and edited through the server, which owns the
 *  task file and this computer's switches; Run now goes through main, which
 *  owns every run. */
export interface ScheduledTasksPort {
  read(folderPath: string, signal: AbortSignal): Promise<ProjectSchedule>;
  save(
    folderPath: string,
    baseVersion: string | null,
    draft: ScheduledTaskDraft,
    signal: AbortSignal,
  ): Promise<{ schedule: ProjectSchedule; taskId: string }>;
  remove(
    folderPath: string,
    baseVersion: string | null,
    taskId: string,
    signal: AbortSignal,
  ): Promise<ProjectSchedule>;
  setEnabled(
    folderPath: string,
    taskId: string,
    enabled: boolean,
    signal: AbortSignal,
  ): Promise<ProjectSchedule>;
  runNow(folderPath: string, taskId: string): Promise<ScheduledRunNowResult>;
  stopRun(
    folderPath: string,
    taskId: string,
    runId: string,
    signal: AbortSignal,
  ): Promise<ProjectSchedule>;
}
