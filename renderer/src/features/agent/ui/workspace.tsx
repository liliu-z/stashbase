/** Conversation surface. Reads session state and invokes runtime actions. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentProps,
  type DragEvent,
} from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';

import { Button } from '@/components/ui/button';
import type { AgentCatalogPort } from '@/features/agent/application/ports';
import type { AgentSessionRuntime } from '@/features/agent/application/session-runtime';
import { honoredAccessMode } from '@/features/agent/domain/access';
import {
  agentGate,
  DEFAULT_AGENT_ID,
  undescribedAgent,
} from '@/features/agent/domain/agent-catalog';
import { fileContextItem } from '@/features/agent/domain/draft-context';
import { emptyChatShortcutItems } from '@/features/agent/domain/prompt-shortcuts';
import {
  agentCanChangeAgent,
  agentSkills,
  agentTurnIsActive,
  agentTurnRetry,
  agentSessionIsBusy,
  agentSessionIsUnstarted,
  agentComposerAccepts,
} from '@/features/agent/domain/session';
import { canTryStashBase, latestFallbackTurn } from '@/features/agent/domain/session-transcript';
const EMPTY_CHAT_PROMPT = 'Brainstorm ideas from my notes';
import { useAgentAccess } from '@/features/agent/hooks/use-agent-access';
import { useAgentCatalog, type AgentCatalogView } from '@/features/agent/hooks/use-agent-catalog';
import { useAgentModelRefresh } from '@/features/agent/hooks/use-agent-model-refresh';
import { useAgentRuntimeUpdate } from '@/features/agent/hooks/use-agent-runtime-update';
import { useAgentSignInRecovered } from '@/features/agent/hooks/use-agent-sign-in-recovery';
import { useAttentionFocus } from '@/features/agent/hooks/use-attention-focus';
import { useChangedSource, useProjectPathFor } from '@/features/agent/hooks/use-changed-source';
import { useRenameConversation } from '@/features/agent/hooks/use-conversation-history';
import { usePromptShortcuts } from '@/features/agent/hooks/use-prompt-shortcuts';
import { cn } from '@/lib/utils';
import { useStickToBottom } from '@/shared/runtime/use-stick-to-bottom';
import { extractDroppedRegularFiles } from '@/shared/utils/dropped-files';
import { dragCarriesSource, readSourceDrag } from '@/shared/utils/source-drag';

import { AgentAccessDialog } from './access-dialog';
import { ChatHeader } from './chat-header';
import { ChatHistoryPopover } from './chats/history-popover';
import { AgentContextComposer, noVoice } from './composer/context-composer';
import { AgentComposerControls } from './composer/controls';
import type { MentionEditorHandle } from './composer/mention-editor';
import { ShortcutButton, ShortcutGrid } from './composer/prompt-shortcuts';
import { SourceImageLoader } from './composer/source-image-preview';
import { connectionNotice } from './connection-notice';
import { NewChatButton } from './new-chat-button';
import { ScheduledTasksButton } from './scheduled/scheduled-tasks-button';
import { StashBaseOffer } from './stashbase-offer';
import { AgentTranscript } from './transcript/transcript';
import { AgentUpgradeOfferCard } from './upgrade-offer';
import { AgentReadinessNotice, AgentWorkStatus } from './work-status';
import type { AgentWorkspaceProps } from './workspace-lazy';

/** Isolates the high-frequency streaming `transcript` subscription so token
 *  deltas re-render only the transcript rather than the header and composer. */
function LiveAgentTranscript({
  session,
  ...props
}: Omit<ComponentProps<typeof AgentTranscript>, 'blocks'> & {
  session: AgentSessionRuntime;
}) {
  const blocks = useStore(session.store, (state) => state.transcript);
  return <AgentTranscript {...props} blocks={blocks} />;
}

/** Draft first; request account or native runtime access only on Send. */
function ChatWorkspace({
  catalog,
  catalogPort,
  creditOffer,
  header = true,
  shortcuts,
  scheduledTasks,
  onOpenAgentSettings,
  onOpenAppSettings,
  onSignIn,
  onOpenExternal,
  signInBrowser,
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
      authRefusalId:
        session.transcript.findLast(
          (block) => block.kind === 'error' && block.failure === 'auth-expired',
        )?.id ?? null,
      busy: agentSessionIsBusy(session),
      canChangeAgent: agentCanChangeAgent(session),
      composerAccepts: agentComposerAccepts(session),
      connection: session.connection,
      delivery: session.delivery,
      draftLocked: Boolean(session.draftLocked),
      fallbackTurn: latestFallbackTurn(session.transcript),
      hasConversation: session.transcript.some(
        (block) => block.kind !== 'notice' && block.kind !== 'error',
      ),
      hasTranscript: session.transcript.length > 0,
      preparingPrompt: session.preparingPrompt,
      effort: session.effort,
      model: session.model,
      models: session.models,
      queuedPrompts: session.queuedPrompts,
      scope: session.scope,
      skill: session.skill,
      skillCatalog: session.skillCatalog,
      steers: session.steers,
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
    state.authRefusalId,
    catalog.agents.find((agent) => agent.id === state.agent)?.ready,
  );
  const activeTurn = agentTurnIsActive(state.connection);
  const busy = state.busy;
  const reconnecting = state.connection.kind === 'reconnecting';
  const armedSkill = agentSkills(state.skillCatalog).find((skill) => skill.id === state.skill);
  const empty = !state.hasTranscript && !state.preparingPrompt;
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
  const sourceFor = useChangedSource(runtime, state.scope);
  const projectPathFor = useProjectPathFor(state.scope);
  const composerRef = useRef<HTMLDivElement>(null);
  const composerShown = state.connection.kind !== 'retired' && state.connection.kind !== 'disposed';
  const messageRef = useRef<MentionEditorHandle>(null);
  const voiceLocked = useStore(active.voice?.store ?? noVoice, (voice) => voice.phase !== 'idle');
  const chatVisible = useStore(
    runtime.store,
    (workspace) => workspace.surface !== 'scheduled-tasks',
  );
  const folder = state.scope.path;
  const shortcutProps =
    shortcuts && shortcuts.folder === folder && chatVisible && composerShown
      ? {
          ...shortcuts,
          disabled: state.draftLocked || voiceLocked || Boolean(state.preparingPrompt),
          insert: (text: string) => messageRef.current?.insertText(text),
        }
      : null;
  const showEmptyShortcuts =
    empty &&
    !connectionNotice(state.connection) &&
    state.connection.kind !== 'restoring' &&
    shortcutProps !== null;
  const { query: emptyShortcutsQuery } = usePromptShortcuts(
    shortcutProps?.port ?? null,
    shortcutProps?.folder ?? folder,
    shortcutProps?.generation ?? 0,
    showEmptyShortcuts,
  );
  const hasEmptyShortcuts = Boolean(
    showEmptyShortcuts &&
    !emptyShortcutsQuery.error &&
    emptyChatShortcutItems(emptyShortcutsQuery.data).length > 0,
  );
  const promptPlaceholder =
    empty && armedSkill === undefined && !hasEmptyShortcuts ? EMPTY_CHAT_PROMPT : null;
  const offer =
    creditOffer &&
    creditOffer.kind !== 'exhausted' &&
    state.agent !== DEFAULT_AGENT_ID &&
    composerShown &&
    !busy &&
    !state.draftLocked &&
    state.delivery !== 'unknown' &&
    !preferencesUnavailable
      ? (primary: boolean, blockId?: string, surface: 'inline' | 'dialog' = 'inline') => (
          <StashBaseOffer
            creditLabel={creditOffer.label}
            primary={primary}
            surface={surface}
            newChat={!agentSessionIsUnstarted(active.store.getState())}
            onChoose={() => {
              const switched = access.open
                ? access.tryStashBase()
                : runtime.tryStashBase(active, blockId ? { errorBlockId: blockId } : undefined);
              if (switched && creditOffer.kind === 'sign-in') void onSignIn();
            }}
          />
        )
      : null;
  const failed = offer && state.delivery === 'failed' && !access.open ? state.fallbackTurn : null;
  const failedTurn = signedIn && failed?.failure === 'auth-expired' ? null : failed;
  const connectionFailure =
    state.connection.kind === 'closed' || state.connection.kind === 'failed'
      ? state.connection.failure
      : undefined;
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
  const { followLatest, isFollowing, pauseFollowing } = useStickToBottom(logRef, activeId, !empty);
  const pending = useMemo(
    () => (state.preparingPrompt ? [state.preparingPrompt, ...state.steers] : state.steers),
    [state.preparingPrompt, state.steers],
  );
  const queuedItems = useMemo(
    () =>
      state.queuedPrompts.map(({ context, id, text }) => ({
        files: context.flatMap((item) =>
          item.kind === 'transient' ? (active.fileForTransient(item.path) ?? []) : [],
        ),
        id,
        text,
      })),
    [active, state.queuedPrompts],
  );
  const handleQueueChange = useCallback(
    (queue: { id: string; text: string }[]) =>
      active.setQueue(queue.map(({ id, text }) => ({ id, text }))),
    [active],
  );
  const send = useCallback(
    (text: string, options?: { queuedId?: string }) => {
      followLatest();
      access.send(text, options);
    },
    [access, followLatest],
  );
  const steer = useCallback(
    (text: string) => {
      followLatest();
      active.steer(text);
    },
    [active, followLatest],
  );
  const focusBlockId = useAttentionFocus(runtime, activeId, logRef);
  const renaming = useRenameConversation(runtime);
  const onChatDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('[data-file-drop="attach"]'))
      return;
    const carriesFiles = Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const carriesSource = dragCarriesSource(event.dataTransfer);
    if (!carriesSource && (!carriesFiles || !selectedAgent.abilities.attachments)) return;
    if (state.draftLocked) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onChatDrop = (event: DragEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    if (event.target instanceof Element && event.target.closest('[data-file-drop="attach"]'))
      return;
    if (state.draftLocked) return;
    if (dragCarriesSource(event.dataTransfer)) {
      const source = readSourceDrag(event.dataTransfer);
      if (source) {
        event.preventDefault();
        active.addContext(fileContextItem(source));
      }
      return;
    }
    if (!selectedAgent.abilities.attachments) return;
    const { files, skippedDirectories } = extractDroppedRegularFiles(event.dataTransfer);
    if (files.length === 0 && skippedDirectories === 0) return;
    event.preventDefault();
    if (files.length > 0) void active.attachFiles(files, 'drop_chat');
  };

  return (
    <div
      className="flex h-full min-h-0 w-full flex-col bg-surface-2"
      onDragOver={onChatDragOver}
      onDrop={onChatDrop}
    >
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
            <>
              <h2 className="text-center text-ui-28 leading-none font-semibold tracking-[-0.03em] text-foreground max-sm:text-ui-24">
                What’s on your mind?
              </h2>
              {shortcutProps && <ShortcutGrid key={shortcutProps.generation} {...shortcutProps} />}
            </>
          ) : (
            <LiveAgentTranscript
              activeTurn={activeTurn}
              alternative={
                offer && failedTurn
                  ? {
                      blockId: failedTurn.id,
                      content: offer(failedTurn.failure !== 'auth-expired', failedTurn.id),
                    }
                  : undefined
              }
              canFoldProcess={isFollowing}
              canSwitchToTurbo={
                state.accessMode !== 'turbo' &&
                (!readyAgent || readyAgent.abilities.modes.includes('turbo'))
              }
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
              pending={pending}
              retryStatus={agentTurnRetry(state.connection)}
              runtimeUpdate={selectedAgent.updatable ? runtimeUpdate : undefined}
              session={active}
              signedIn={signedIn}
              sourceFor={sourceFor}
              stopped={state.delivery === 'stopped'}
              transientFile={active.fileForTransient}
            />
          )}
        </div>
      </div>

      <AgentWorkStatus
        session={active}
        alternative={
          !access.open && !failedTurn && canTryStashBase(connectionFailure)
            ? offer?.(connectionFailure !== 'auth-expired')
            : null
        }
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
              messageRef={messageRef}
              shortcutButton={
                shortcutProps && (
                  <ShortcutButton key={shortcutProps.generation} {...shortcutProps} />
                )
              }
              onOpenSource={onOpenSource}
              attachments={selectedAgent.abilities.attachments}
              environment={scopeEnvironment}
              maxRows={6}
              minRows={3}
              onQueueChange={handleQueueChange}
              onRefreshSkills={active.refreshSkills}
              onReprocess={onReprocess}
              onSkillChange={active.setSkill}
              onStop={active.interrupt}
              onSend={send}
              onSteer={selectedAgent.abilities.steering ? steer : undefined}
              placeholder={armedSkill?.argumentHint ?? promptPlaceholder ?? 'Ask, write, or edit…'}
              placeholderIsPrompt={promptPlaceholder !== null}
              queue={queuedItems}
              rightSlot={
                <AgentComposerControls
                  active={active}
                  busy={busy}
                  catalog={catalog}
                  creditLabel={creditOffer?.kind === 'sign-in' ? undefined : creditOffer?.label}
                  preferencesUnavailable={preferencesUnavailable}
                  readyAgent={readyAgent}
                  reconnecting={reconnecting}
                  runtime={runtime}
                  runtimeUpdate={runtimeUpdate}
                  selectedAgent={selectedAgent}
                  state={state}
                />
              }
              sendable={
                !catalog.loading &&
                !catalog.error &&
                !runtimeUpdate.busy &&
                !runtimeUpdate.signIn &&
                !preferencesUnavailable &&
                state.composerAccepts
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
        alternative={
          access.open &&
          offer?.(
            access.accountRefused || Boolean(selectedAgent.setupFailure?.accountRefused),
            undefined,
            'dialog',
          )
        }
        alternativePrimary={
          access.accountRefused || Boolean(selectedAgent.setupFailure?.accountRefused)
        }
        needsSignIn={access.needsSignIn}
        needsProviderReset={access.needsProviderReset}
        open={access.open}
        working={access.working}
        startedAt={access.startedAt}
        preparation={access.preparation}
        failure={access.failure}
        onConfirm={() => void access.confirm()}
        onCancel={access.cancel}
        onCopySignInCommand={() =>
          signInBrowser?.recordCopyAction(
            access.agent,
            'copy_command',
            access.preparation?.signInAttempt?.id,
          )
        }
        onCopySignInLink={() =>
          signInBrowser?.recordCopyAction(
            access.agent,
            'copy_link',
            access.preparation?.signInAttempt?.id,
          )
        }
        onOpenSignIn={(url) => {
          if (signInBrowser) {
            void signInBrowser.openManualSignIn(
              access.agent,
              url,
              access.preparation?.signInAttempt?.id,
            );
            return;
          }
          onOpenExternal(url);
        }}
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
