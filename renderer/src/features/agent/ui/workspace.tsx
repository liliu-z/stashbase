/** Conversation surface. Reads session state and invokes runtime actions. */
import { useCallback, useEffect, useRef } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { Button } from '@/components/ui/button';
import type { AgentCatalogPort } from '@/features/agent/application/ports';
import type { AgentSessionRuntime } from '@/features/agent/application/session-runtime';
import { honoredAccessMode } from '@/features/agent/domain/access';
import {
  agentGate,
  offersRuntimeUpdate,
  undescribedAgent,
} from '@/features/agent/domain/agent-catalog';
import {
  agentSkills,
  agentTurnIsActive,
  agentSessionIsBusy,
  agentCanChangeAgent,
  agentComposerAccepts,
} from '@/features/agent/domain/session';
import { EMPTY_CHAT_PROMPT } from '@/features/agent/domain/starters';
import { useAgentAccess } from '@/features/agent/hooks/use-agent-access';
import { useAgentCatalog, type AgentCatalogView } from '@/features/agent/hooks/use-agent-catalog';
import { useAgentModelRefresh } from '@/features/agent/hooks/use-agent-model-refresh';
import { useAgentRuntimeUpdate } from '@/features/agent/hooks/use-agent-runtime-update';
import { useAgentSignInRecovered } from '@/features/agent/hooks/use-agent-sign-in-recovery';
import { useAttentionFocus } from '@/features/agent/hooks/use-attention-focus';
import { useChangedSource, useProjectPathFor } from '@/features/agent/hooks/use-changed-source';
import { useRenameConversation } from '@/features/agent/hooks/use-conversation-history';
import { cn } from '@/lib/utils';
import { useStickToBottom } from '@/shared/runtime/use-stick-to-bottom';

import { AgentAccessDialog } from './access-dialog';
import { ChatHeader } from './chat-header';
import { ChatHistoryPopover } from './chats/history-popover';
import { AgentContextComposer } from './composer/context-composer';
import { AgentPermissionMode } from './composer/permission-mode';
import { AgentProviderControl } from './composer/provider';
import { SourceImageLoader } from './composer/source-image-preview';
import { AgentThinkingControl } from './composer/thinking';
import { connectionNotice } from './connection-notice';
import { NewChatButton } from './new-chat-button';
import { ScheduledTasksButton } from './scheduled/scheduled-tasks-button';
import { AgentTranscript } from './transcript/transcript';
import { AgentUpgradeOfferCard } from './upgrade-offer';
import { AgentReadinessNotice, AgentWorkStatus } from './work-status';
import type { AgentWorkspaceProps } from './workspace-lazy';

/** Draft first; request account or native runtime access only on Send. */
function ChatWorkspace({
  catalog,
  catalogPort,
  header = true,
  scheduledTasks,
  onOpenAgentSettings,
  onOpenAppSettings,
  onSignIn,
  onOpenExternal,
  onOpenSource,
  onReprocess,
  onReviewTurnChange,
  runtime,
  active,
}: Omit<AgentWorkspaceProps, 'catalog'> & {
  active: AgentSessionRuntime;
  catalog: AgentCatalogView;
  catalogPort: AgentCatalogPort;
}) {
  const activeId = active.id;
  const scopeEnvironment = useStore(runtime.store, (state) => state.scopeEnvironment);
  const state = useStore(
    active.store,
    useShallow((session) => ({
      agent: session.agent,
      accessMode: session.accessMode,
      activeModel: session.activeModel,
      connection: session.connection,
      delivery: session.delivery,
      draftLocked: Boolean(session.draftLocked),
      preparingPrompt: session.preparingPrompt,
      queuePaused: session.queuePaused,
      effort: session.effort,
      model: session.model,
      models: session.models,
      queuedPrompts: session.queuedPrompts,
      scope: session.scope,
      skill: session.skill,
      skillCatalog: session.skillCatalog,
      steers: session.steers,
      transcript: session.transcript,
    })),
  );
  const gate = agentGate({
    agents: catalog.agents,
    loading: catalog.loading,
    selected: state.agent,
  });
  const readyAgent = gate.kind === 'ready' ? gate.agent : null;
  const preferences = useStore(runtime.preferences);
  const preferencesUnavailable = preferences.loading || Boolean(preferences.failure);
  const selectedAgent =
    catalog.agents.find((agent) => agent.id === state.agent) ?? undescribedAgent(state.agent);
  const access = useAgentAccess({
    runtime,
    agents: catalog.agents,
    catalog: catalogPort,
    onSignIn,
    onRefresh: catalog.refresh,
    onReady: catalog.publishReady,
  });
  const runtimeUpdate = useAgentRuntimeUpdate(
    active,
    catalogPort,
    catalog.refresh,
    onOpenAgentSettings,
  );
  const modelRefresh = useAgentModelRefresh(active, catalog.refresh);
  const signedIn = useAgentSignInRecovered(
    state.transcript,
    catalog.agents.find((agent) => agent.id === state.agent)?.ready,
  );
  const activeTurn = agentTurnIsActive(state.connection);
  const busy = agentSessionIsBusy(active.store.getState());
  const reconnecting = state.connection.kind === 'reconnecting';
  const armedSkill = agentSkills(state.skillCatalog).find((skill) => skill.id === state.skill);
  const empty = state.transcript.length === 0 && !state.preparingPrompt;
  const honoredModes = readyAgent?.abilities.modes;
  useEffect(() => {
    if (!honoredModes || honoredModes.length === 0) return;
    const settled = honoredAccessMode(honoredModes, state.accessMode);
    if (settled !== state.accessMode) active.setAccessMode(settled, { persist: false });
  }, [active, honoredModes, state.accessMode]);
  const rememberedModels = readyAgent?.models;
  const unstarted = state.connection.kind === 'draft';
  useEffect(() => {
    if (unstarted && rememberedModels?.length) active.seedModels(rememberedModels);
  }, [active, rememberedModels, unstarted]);
  const promptPlaceholder = empty && armedSkill === undefined ? EMPTY_CHAT_PROMPT : null;
  const sourceFor = useChangedSource(runtime, state.scope);
  const projectPathFor = useProjectPathFor(state.scope);
  const composerRef = useRef<HTMLDivElement>(null);
  const composerShown = state.connection.kind !== 'retired' && state.connection.kind !== 'disposed';
  const editPrompt = useCallback(
    (blockId: string) => {
      if (!active.editPrompt(blockId)) return;
      requestAnimationFrame(() => {
        composerRef.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus();
      });
    },
    [active],
  );
  const logRef = useRef<HTMLDivElement>(null);
  const { followLatest, isFollowing, pauseFollowing } = useStickToBottom(logRef, activeId);
  // Sending returns a reader who scrolled up to the end, where the message lands.
  const send = (text: string, options?: { queuedId?: string }) => {
    followLatest();
    access.send(text, options);
  };
  const steer = (text: string) => {
    followLatest();
    active.steer(text);
  };
  const focusBlockId = useAttentionFocus(runtime, activeId, logRef);
  const renaming = useRenameConversation(runtime);

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-surface-2">
      <ChatHeader
        blank={!header}
        failure={renaming.failure}
        onRename={(session, title) => void renaming.rename(session, title)}
        session={active}
        trailing={
          <>
            {scheduledTasks && <ScheduledTasksButton runtime={runtime} />}
            <ChatHistoryPopover
              onOpenAgentSettings={onOpenAgentSettings}
              runtime={runtime}
              scope={state.scope}
            />
            <NewChatButton catalog={catalogPort} runtime={runtime} scope={state.scope} />
          </>
        }
      />
      {empty && <div aria-hidden className="min-h-0 grow basis-0" />}
      {/* Keep absolute labels inside the log's clipping, away from the composer.
          The log scrolls only vertically: an overflow-y scroller is otherwise
          sideways-scrollable too, and a touchpad swipe over content wider than
          the column slid the whole chat off-screen, leaving it blank. Wide
          content scrolls inside its own box instead. */}
      <div
        aria-busy={activeTurn}
        aria-live="polite"
        aria-label="Chat transcript"
        className={cn(
          'relative min-h-0 overflow-x-hidden overflow-y-auto',
          empty ? 'flex-initial' : 'flex-1',
        )}
        ref={logRef}
        role="log"
      >
        <div
          className={cn(
            'mx-auto flex min-h-full w-full max-w-[46rem] flex-col gap-3',
            empty ? 'px-4 pt-8 pb-7 max-sm:px-3' : 'px-5 pt-4 pb-6 max-sm:px-4',
          )}
        >
          {empty && !connectionNotice(state.connection) && state.connection.kind !== 'restoring' ? (
            <h2 className="text-center text-ui-28 leading-none font-semibold tracking-[-0.03em] text-foreground max-sm:text-ui-24">
              What’s on your mind?
            </h2>
          ) : (
            <AgentTranscript
              activeTurn={activeTurn}
              blocks={state.transcript}
              canFoldProcess={isFollowing}
              disclosureScope={active}
              onProcessToggle={pauseFollowing}
              focusBlockId={focusBlockId}
              key={activeId}
              modelRefresh={modelRefresh}
              onEditPrompt={composerShown ? editPrompt : undefined}
              onOpenExternal={onOpenExternal}
              onOpenSource={onOpenSource}
              onPermission={active.replyPermission}
              onContinueInNewChat={
                composerShown && !busy && state.delivery !== 'unknown'
                  ? runtime.continueInNewChat
                  : undefined
              }
              onRetry={active.retry}
              onSignIn={onOpenAgentSettings}
              onUpdateApp={onOpenAppSettings}
              onReviewTurnChange={onReviewTurnChange}
              projectPathFor={projectPathFor}
              pending={
                state.preparingPrompt ? [state.preparingPrompt, ...state.steers] : state.steers
              }
              runtimeUpdate={selectedAgent.updatable ? runtimeUpdate : undefined}
              signedIn={signedIn}
              sourceFor={sourceFor}
              transientFile={active.fileForTransient}
            />
          )}
        </div>
      </div>

      <AgentWorkStatus
        session={active}
        onOpenSettings={onOpenAgentSettings}
        onUpdateApp={onOpenAppSettings}
        onRefresh={catalog.refresh}
        runtimeUpdate={selectedAgent.updatable ? runtimeUpdate : undefined}
      />
      {state.draftLocked && activeTurn && (
        <div className="flex justify-end px-5 py-1">
          <Button
            size="compact"
            variant="tertiary"
            onClick={active.interrupt}
            disabled={reconnecting || state.delivery === 'stopping'}
          >
            Stop agent response
          </Button>
        </div>
      )}
      {composerShown && selectedAgent.updatable && selectedAgent.upgrade && (
        <AgentUpgradeOfferCard offer={selectedAgent.upgrade} runtimeUpdate={runtimeUpdate} />
      )}

      {composerShown && (
        <div className="relative shrink-0 px-4 pb-3 max-sm:px-3">
          <div className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-surface-2 to-transparent" />
          <div className="@container relative mx-auto w-full max-w-[46rem]" ref={composerRef}>
            <AgentContextComposer
              onOpenSource={onOpenSource}
              attachments={selectedAgent.abilities.attachments}
              environment={scopeEnvironment}
              maxRows={6}
              minRows={3}
              onQueueChange={(queue) =>
                active.setQueue(queue.map(({ id, text }) => ({ id, text })))
              }
              onRefreshSkills={active.refreshSkills}
              onReprocess={onReprocess}
              onSkillChange={active.setSkill}
              onStop={active.interrupt}
              onSend={send}
              onSteer={selectedAgent.abilities.steering ? steer : undefined}
              placeholder={armedSkill?.argumentHint ?? promptPlaceholder ?? 'Message your agent…'}
              placeholderIsPrompt={promptPlaceholder !== null}
              queue={state.queuedPrompts.map(({ context, id, text }) => ({
                files: context.flatMap((item) =>
                  item.kind === 'transient' ? (active.fileForTransient(item.path) ?? []) : [],
                ),
                id,
                text,
              }))}
              rightSlot={
                <>
                  <AgentProviderControl
                    activeAgent={selectedAgent}
                    startsNewChat={!agentCanChangeAgent(state)}
                    agents={
                      catalog.agents.some((agent) => agent.id === selectedAgent.id)
                        ? catalog.agents
                        : [selectedAgent, ...catalog.agents]
                    }
                    disabled={busy || reconnecting || runtimeUpdate.busy || preferencesUnavailable}
                    onAgentChange={(agent) => void runtime.chooseAgent(agent)}
                  />
                  {readyAgent && readyAgent.abilities.modes.length > 0 && (
                    <AgentPermissionMode
                      agent={readyAgent.id}
                      disabled={busy || reconnecting}
                      mode={state.accessMode}
                      modes={readyAgent.abilities.modes}
                      onChange={active.setAccessMode}
                    />
                  )}
                  {readyAgent && (
                    <AgentThinkingControl
                      activeAgent={readyAgent}
                      onEffortChange={active.setEffort}
                      onModelChange={active.setModel}
                      // Opening the control rereads the runtime list for a newly found release.
                      onRequestCatalog={() => {
                        active.start();
                        catalog.refresh();
                      }}
                      runtimeUpdate={
                        offersRuntimeUpdate(readyAgent, runtimeUpdate) ? runtimeUpdate : undefined
                      }
                      state={{
                        ...state,
                        activeTurn: busy || reconnecting || preferencesUnavailable,
                      }}
                    />
                  )}
                </>
              }
              sendable={
                !catalog.loading &&
                !catalog.error &&
                !runtimeUpdate.busy &&
                !runtimeUpdate.signIn &&
                !preferencesUnavailable &&
                agentComposerAccepts(state)
              }
              session={active}
              skills={readyAgent?.abilities.skills ?? false}
              status={busy && !reconnecting && state.delivery !== 'stopping' ? 'streaming' : 'idle'}
            />
          </div>
        </div>
      )}
      <AgentAccessDialog
        agent={access.agent}
        needsSignIn={access.needsSignIn}
        open={access.open}
        working={access.working}
        startedAt={access.startedAt}
        preparation={access.preparation}
        failure={access.failure}
        enterprise={access.enterprise}
        onConfirm={(enterprise) => void access.confirm(enterprise)}
        onCancel={access.cancel}
        onOpenSignIn={onOpenExternal}
        onStopWaiting={access.stopWaiting}
      />
      <AgentReadinessNotice
        catalog={catalog}
        preferencesFailure={preferences.failure ?? null}
        onReloadPreferences={() => void runtime.loadPreferences()}
      />
      {empty && <div aria-hidden className="min-h-0 grow-[1.3] basis-0" />}
    </div>
  );
}

export default function ManagedAgentWorkspace(props: AgentWorkspaceProps) {
  const catalog = useAgentCatalog(props.catalog, props);
  const active = useStore(props.runtime.store, (state) => props.runtime.session(state.activeId));
  const settingsWereOpen = useRef(false);
  useEffect(() => {
    if (props.settingsOpen) {
      settingsWereOpen.current = true;
    } else if (settingsWereOpen.current) {
      settingsWereOpen.current = false;
      void props.runtime.loadPreferences();
    }
  }, [props.runtime, props.settingsOpen]);
  useEffect(() => {
    props.runtime.start(catalog.readyAgents.map((agent) => agent.id));
  }, [catalog.readyAgents, props.runtime]);

  if (!active) return null;
  return (
    <SourceImageLoader.Provider value={props.loadSourceImage}>
      <ChatWorkspace active={active} {...props} catalogPort={props.catalog} catalog={catalog} />
    </SourceImageLoader.Provider>
  );
}
