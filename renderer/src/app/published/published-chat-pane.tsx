/**
 * Right-side Ask-about-project Chat pane for the StashBase Published Web Edition.
 *
 * Reuses StashBase's native ChatMessage, ChatMessageAction, ThinkingIndicator,
 * InputMessage composer shell, and AGENT_ICONS.stashbase feather mark so the
 * chat pane matches the desktop app's visual language and rhythm.
 *
 * Visitors must sign in with a StashBase account before asking questions.
 */
import { Check, Copy, FileText, LogIn, LogOut, RotateCcw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ChatMessage, ChatMessageAction } from '@/components/ui/chat-message';
import { InputMessage } from '@/components/ui/input-message';
import type { InputMessageEditorContext } from '@/components/ui/input-message-editor';
import { ThinkingIndicator } from '@/components/ui/thinking-indicator';
import { Tooltip } from '@/components/ui/tooltip';
import type { PublishedManifestFile } from '@/features/documents/public';
import { useShape } from '@/lib/shape-context';
import { SizeProvider } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import type { PublishedChatCitation, PublishedChatReply } from './types';

interface ChatTurn {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly citations?: readonly PublishedChatCitation[];
}

export interface PublishedChatPaneProps {
  activePath: string | null;
  baseUrl: string;
  files: readonly PublishedManifestFile[];
  mode?: 'local-mock' | 'hosted' | undefined;
  onOpenFile(filePath: string): void;
  pendingQuestion: { id: number; text: string } | null;
  title: string;
}

const VISITOR_SESSION_KEY = 'stashbase-published-visitor-demo';
const StashBaseIcon = AGENT_ICONS.stashbase;
const rejectDrag = () => false;

function buildSuggestedPrompts(title: string, files: readonly PublishedManifestFile[]): string[] {
  const firstDoc = files.find((file) => /\.(md|markdown|docx|pdf)$/iu.test(file.path));
  const prompts = [`Summarize ${title}`];
  if (firstDoc) {
    const name = firstDoc.path.split('/').pop() ?? firstDoc.path;
    prompts.push(`What are the key points in ${name}?`);
  }
  if (files.length > 1) {
    prompts.push('Which files are included in this project?');
  }
  return prompts;
}

function ComposerField(ctx: InputMessageEditorContext) {
  const linePx = ctx.metrics.lineHeight;
  const minHeight = ctx.minRows * linePx + ctx.metrics.paddingY * 2;
  const maxHeight = ctx.maxRows * linePx + ctx.metrics.paddingY * 2;
  return (
    <textarea
      aria-describedby={ctx.ariaDescribedBy}
      aria-label={ctx.ariaLabel}
      className="w-full resize-none bg-transparent text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-60"
      disabled={ctx.disabled}
      placeholder={ctx.placeholder}
      rows={ctx.minRows}
      style={{
        fontSize: `${ctx.metrics.fontSize}px`,
        lineHeight: `${ctx.metrics.lineHeight}px`,
        minHeight: `${minHeight}px`,
        maxHeight: `${maxHeight}px`,
        padding: `${ctx.metrics.paddingY}px ${ctx.metrics.paddingX}px`,
      }}
      value={ctx.value}
      onChange={(event) => ctx.onValueChange(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
          event.preventDefault();
          ctx.submit();
        }
      }}
    />
  );
}

export function PublishedChatPane({
  activePath,
  baseUrl,
  files,
  mode,
  onOpenFile,
  pendingQuestion,
  title,
}: PublishedChatPaneProps) {
  const shape = useShape();
  const request = useRequestSignals();
  const [signedIn, setSignedIn] = useState<boolean>(() => {
    try {
      return window.sessionStorage.getItem(VISITOR_SESSION_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [input, setInput] = useState('');
  const [lastPendingId, setLastPendingId] = useState(0);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [queuedAfterSignIn, setQueuedAfterSignIn] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const suggestions = useMemo(() => buildSuggestedPrompts(title, files), [files, title]);

  if (pendingQuestion && pendingQuestion.id !== lastPendingId) {
    setLastPendingId(pendingQuestion.id);
    setInput(pendingQuestion.text);
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, busy]);

  const sendQuestion = async (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (!question || busy) return;
    const signal = request('chat');
    const userTurn: ChatTurn = {
      id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      text: question,
    };
    setTurns((prev) => [...prev, userTurn]);
    setInput('');
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/__chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question, ...(activePath ? { activeFile: activePath } : {}) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok) throw new Error('chat-failed');
      const reply = (await response.json()) as PublishedChatReply;
      if (signal.aborted) return;
      setTurns((prev) => [
        ...prev,
        {
          id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          role: 'assistant',
          text: reply.answer,
          citations: reply.citations,
        },
      ]);
    } catch {
      if (!signal.aborted) {
        setError('Could not answer right now. Try again.');
      }
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };

  const handleSignIn = () => {
    try {
      window.sessionStorage.setItem(VISITOR_SESSION_KEY, '1');
    } catch {
      /* Ignore storage restrictions. */
    }
    setSignedIn(true);
    if (queuedAfterSignIn) {
      const next = queuedAfterSignIn;
      setQueuedAfterSignIn(null);
      void sendQuestion(next);
    }
  };

  const handleSignOut = () => {
    try {
      window.sessionStorage.removeItem(VISITOR_SESSION_KEY);
    } catch {
      /* Ignore storage restrictions. */
    }
    setSignedIn(false);
    setTurns([]);
    setError(null);
  };

  const copyTurn = async (turn: ChatTurn) => {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopiedId(turn.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === turn.id ? null : cur)), 1600);
    } catch {
      /* Clipboard unavailable. */
    }
  };

  const empty = turns.length === 0;

  return (
    <section
      aria-label="Ask about this project"
      className="flex h-full min-h-0 flex-col bg-surface-2"
    >
      {/* Mirrors desktop ChatHeader: 40px bar, no hard rule, soft top gradient fade. */}
      <div className="relative flex h-10 shrink-0 items-center gap-2 px-4">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-full z-10 h-4 bg-gradient-to-b from-surface-2 to-transparent"
        />
        <StashBaseIcon
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
          strokeWidth={1.75}
        />
        <span className="min-w-0 flex-1 truncate text-body text-muted-foreground">
          {empty ? 'New chat' : `Ask about ${title}`}
        </span>
        {signedIn && (
          <SizeProvider size="compact">
            <div className="flex items-center gap-0.5">
              {!empty && (
                <Tooltip content="New chat" side="bottom">
                  <Button
                    aria-label="New chat"
                    size="icon-compact"
                    variant="ghost"
                    onClick={() => {
                      setTurns([]);
                      setError(null);
                    }}
                  >
                    <RotateCcw aria-hidden="true" />
                  </Button>
                </Tooltip>
              )}
              <Tooltip content="Sign out" side="bottom">
                <Button
                  aria-label="Sign out"
                  size="icon-compact"
                  variant="ghost"
                  onClick={handleSignOut}
                >
                  <LogOut aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          </SizeProvider>
        )}
      </div>

      {/* Transcript / Greeting stage — mirrors desktop AgentWorkspace spacing & max-w-[46rem]. */}
      <div
        aria-live="polite"
        className="min-h-0 flex-1 overflow-y-auto"
        ref={scrollRef}
        role="log"
      >
        <div
          className={cn(
            'mx-auto flex min-h-full w-full max-w-[46rem] flex-col gap-3',
            empty ? 'justify-center px-4 pt-8 pb-6 max-sm:px-3' : 'px-5 pt-4 pb-6 max-sm:px-4',
          )}
        >
          {empty ? (
            <div className="flex flex-col items-center gap-5 text-center">
              <div className="flex flex-col items-center gap-2">
                <h2 className="m-0 text-ui-28 leading-none font-semibold tracking-[-0.03em] text-foreground max-sm:text-ui-24">
                  What’s on your mind?
                </h2>
                <p className="m-0 max-w-sm text-caption text-muted-foreground">
                  {signedIn
                    ? `Ask anything grounded in the published files of ${title}.`
                    : `Sign in with StashBase to ask questions about ${title}.`}
                </p>
              </div>

              {!signedIn && (
                <Button leadingIcon={LogIn} onClick={handleSignIn}>
                  {mode === 'local-mock'
                    ? 'Sign in with StashBase (Preview)'
                    : 'Sign in with StashBase'}
                </Button>
              )}

              <div className="flex w-full max-w-md flex-col gap-1.5">
                {suggestions.map((prompt) => (
                  <button
                    key={prompt}
                    className={cn(
                      'cursor-pointer border border-border bg-surface-1 px-3 py-2 text-left text-caption text-foreground transition-colors hover:bg-hover',
                      shape.item,
                    )}
                    type="button"
                    onClick={() => {
                      if (!signedIn) {
                        setQueuedAfterSignIn(prompt);
                        handleSignIn();
                      } else {
                        void sendQuestion(prompt);
                      }
                    }}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {turns.map((turn) => (
                <div key={turn.id} className="flex flex-col gap-1.5">
                  <ChatMessage
                    actions={
                      <ChatMessageAction
                        icon={copiedId === turn.id ? Check : Copy}
                        label={copiedId === turn.id ? 'Copied' : 'Copy'}
                        onClick={() => void copyTurn(turn)}
                      />
                    }
                    from={turn.role}
                  >
                    {turn.text}
                  </ChatMessage>
                  {turn.citations && turn.citations.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {turn.citations.map((cite) => (
                        <Button
                          key={`${turn.id}:${cite.path}:${cite.line}`}
                          leadingIcon={FileText}
                          size="compact"
                          title={cite.snippet}
                          variant="tertiary"
                          onClick={() => onOpenFile(cite.path)}
                        >
                          {cite.path}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {busy && <ThinkingIndicator label="Searching published files" size="compact" />}
              {error && (
                <p role="alert" className="m-0 text-caption text-destructive">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {/* Floating InputMessage composer — mirrors desktop AgentWorkspace bottom band + gradient fade. */}
      <div className="relative shrink-0 px-4 pb-3 max-sm:px-3">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-surface-2 to-transparent"
        />
        <div className="@container relative mx-auto w-full max-w-[46rem]">
          <InputMessage
            acceptsDrag={rejectDrag}
            actionSlot={
              !signedIn ? (
                <div className="flex items-center justify-between gap-2 px-3 pb-2.5">
                  <span className="text-caption text-muted-foreground">
                    Read-only · Sign in to ask
                  </span>
                  <Button leadingIcon={LogIn} size="compact" onClick={handleSignIn}>
                    Sign in
                  </Button>
                </div>
              ) : undefined
            }
            editor={ComposerField}
            fieldProps={{ 'aria-label': `Ask about ${title}` }}
            leftSlot={
              <span className="px-1 text-caption text-muted-foreground">
                Published snapshot · Read-only
              </span>
            }
            maxRows={6}
            minRows={2}
            placeholder={
              signedIn ? `Ask about ${title}…` : 'Sign in with StashBase to ask about this project…'
            }
            readOnly={!signedIn}
            sendable={signedIn && !busy}
            value={input}
            onSend={(value) => {
              if (signedIn) void sendQuestion(value);
            }}
            onValueChange={setInput}
          />
        </div>
      </div>
    </section>
  );
}
