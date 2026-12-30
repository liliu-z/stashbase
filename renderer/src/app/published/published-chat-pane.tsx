/**
 * Right-side Chat pane for the StashBase Published Web Edition.
 *
 * Reuses StashBase's native ShortcutGrid, InputMessage, ChatMessage,
 * ThinkingIndicator, AgentMarkdown, and Dialog primitives so the pane matches
 * the desktop AgentWorkspace without duplicating shortcut or Markdown logic.
 *
 * Until the hosted cloud Agent is enabled (`chatEnabled: true` in the
 * manifest), submitting a prompt opens the StashBase for Desktop dialog.
 */
import { Check, Copy, Download, FileText, MessageCirclePlus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { ChatMessage, ChatMessageAction } from '@/components/ui/chat-message';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { InputMessage } from '@/components/ui/input-message';
import type { InputMessageEditorContext } from '@/components/ui/input-message-editor';
import { ThinkingIndicator } from '@/components/ui/thinking-indicator';
import { Tooltip } from '@/components/ui/tooltip';
import { AgentMarkdown, ShortcutGrid, type ShortcutsPort } from '@/features/agent/public';
import type { PublishedManifestFile } from '@/features/documents/public';
import { cn } from '@/lib/utils';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import type { SourceReference } from '@/shared/domain/source-reference';
import { useRequestSignals } from '@/shared/runtime/use-request-signals';

import {
  PUBLISHED_FOLDER_SCOPE,
  rejectPublishedWrite,
  type PublishedChatCitation,
  type PublishedChatReply,
} from './types';

interface ChatTurn {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly citations?: readonly PublishedChatCitation[];
}

export interface PublishedChatPaneProps {
  activePath: string | null;
  baseUrl: string;
  chatEnabled?: boolean | undefined;
  files: readonly PublishedManifestFile[];
  onOpenFile(filePath: string): void;
  pendingQuestion: { id: number; text: string } | null;
  readBytes?: ((filePath: string, signal?: AbortSignal) => Promise<Uint8Array>) | undefined;
  title: string;
}

const STASHBASE_HOME_URL = 'https://stashbase.ai';
const StashBaseIcon = AGENT_ICONS.stashbase;
const rejectDrag = () => false;

function createPublishedShortcutsAdapter(
  normalizedBase: string,
  hasShortcutsFile: boolean,
  readBytes?: (filePath: string, signal?: AbortSignal) => Promise<Uint8Array>,
): ShortcutsPort {
  const empty = { shortcuts: [], problem: null, version: null };
  return {
    async read(_folder, signal) {
      if (!hasShortcutsFile) return empty;
      try {
        let raw: { shortcuts?: unknown };
        if (readBytes) {
          const bytes = await readBytes('.shortcuts.json', signal);
          raw = JSON.parse(new TextDecoder().decode(bytes)) as { shortcuts?: unknown };
        } else {
          const response = await fetch(`${normalizedBase}/__raw/.shortcuts.json`, { signal });
          if (!response.ok) return empty;
          raw = (await response.json()) as { shortcuts?: unknown };
        }
        if (!Array.isArray(raw?.shortcuts)) return empty;
        const shortcuts = raw.shortcuts.slice(0, 30).flatMap((entry, index) => {
          if (!entry || typeof entry !== 'object') return [];
          const record = entry as { id?: unknown; label?: unknown; prompt?: unknown };
          const label = typeof record.label === 'string' ? record.label.trim() : '';
          const rawPrompt = typeof record.prompt === 'string' ? record.prompt.trim() : '';
          const prompt = rawPrompt || label;
          if (!label || !prompt) return [];
          const id =
            typeof record.id === 'string' && record.id.trim()
              ? record.id.trim()
              : `shortcut-${index}`;
          return [{ id, label, prompt, usesLabel: !rawPrompt, problem: null }];
        });
        return { shortcuts, problem: null, version: null };
      } catch {
        return empty;
      }
    },
    save: rejectPublishedWrite,
    remove: rejectPublishedWrite,
  };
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
  chatEnabled = false,
  files,
  onOpenFile,
  pendingQuestion,
  readBytes,
  title,
}: PublishedChatPaneProps) {
  const request = useRequestSignals();
  const [input, setInput] = useState('');
  const [lastPendingId, setLastPendingId] = useState(0);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [downloadPromptOpen, setDownloadPromptOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);

  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const fileSet = useMemo(() => new Set(files.map((file) => file.path)), [files]);
  const hasShortcutsFile = fileSet.has('.shortcuts.json');
  const shortcutsPort = useMemo(
    () => createPublishedShortcutsAdapter(normalizedBase, hasShortcutsFile, readBytes),
    [hasShortcutsFile, normalizedBase, readBytes],
  );

  if (pendingQuestion && pendingQuestion.id !== lastPendingId) {
    setLastPendingId(pendingQuestion.id);
    setInput(pendingQuestion.text);
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns, busy]);

  const sendQuestion = useCallback(
    async (rawQuestion: string) => {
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
        const response = await fetch(`${normalizedBase}/__chat`, {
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
    },
    [activePath, busy, normalizedBase, request],
  );

  const handleSubmit = (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (!trimmed || busy) return;
    if (!chatEnabled) {
      setDownloadPromptOpen(true);
      return;
    }
    void sendQuestion(trimmed);
  };

  const handleDownloadStashBase = () => {
    window.open(STASHBASE_HOME_URL, '_blank', 'noopener,noreferrer');
    setDownloadPromptOpen(false);
  };

  const handleNewChat = () => {
    request('chat');
    setBusy(false);
    setTurns([]);
    setError(null);
  };

  const insertShortcut = useCallback((prompt: string) => {
    setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n${prompt}` : prompt));
    requestAnimationFrame(() => {
      composerRef.current?.querySelector('textarea')?.focus();
    });
  }, []);

  const copyTurn = async (turn: ChatTurn) => {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopiedId(turn.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === turn.id ? null : cur)), 1600);
    } catch {
      /* Clipboard unavailable. */
    }
  };

  const sourceFor = useCallback(
    (filePath: string): SourceReference | null =>
      fileSet.has(filePath) ? { folderPath: PUBLISHED_FOLDER_SCOPE, path: filePath } : null,
    [fileSet],
  );

  const handleOpenSource = useCallback(
    (source: SourceReference) => {
      onOpenFile(source.path);
    },
    [onOpenFile],
  );

  const empty = turns.length === 0;
  const chatTitle = empty ? 'New chat' : (turns[0]?.text ?? title);

  return (
    <section
      aria-label="Ask about this project"
      className="flex h-full min-h-0 w-full flex-col bg-surface-2"
    >
      {/* Mirrors desktop ChatHeader: 40px row, feather mark, title, right-aligned compact actions, soft top fade. */}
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
        <span
          className={cn(
            'min-w-0 truncate text-body',
            empty ? 'text-muted-foreground' : 'text-foreground',
          )}
          title={chatTitle}
        >
          {chatTitle}
        </span>
        <div className="-mr-2 ml-auto flex shrink-0 items-center gap-1">
          <Tooltip content="New chat" side="bottom">
            <Button
              aria-label="New chat"
              size="icon-compact"
              variant="ghost"
              onClick={handleNewChat}
            >
              <MessageCirclePlus aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {empty && <div aria-hidden className="min-h-0 grow basis-0" />}

      {/* Transcript / Greeting stage — mirrors desktop AgentWorkspace exact spacing & flex balance. */}
      <div
        aria-busy={busy}
        aria-label="Chat transcript"
        aria-live="polite"
        className={cn(
          'relative min-h-0 overflow-x-hidden overflow-y-auto',
          empty ? 'flex-initial' : 'flex-1',
        )}
        ref={scrollRef}
        role="log"
      >
        <div
          className={cn(
            'mx-auto flex min-h-full w-full max-w-[46rem] flex-col gap-3',
            empty ? 'px-4 pt-8 pb-6 max-sm:px-3' : 'px-5 pt-4 pb-6 max-sm:px-4',
          )}
        >
          {empty ? (
            <h2 className="text-center text-ui-28 leading-none font-semibold tracking-[-0.03em] text-foreground max-sm:text-ui-24">
              What’s on your mind?
            </h2>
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
                    {turn.role === 'assistant' ? (
                      <AgentMarkdown
                        markdown={turn.text}
                        sourceFor={sourceFor}
                        onOpenSource={handleOpenSource}
                      />
                    ) : (
                      turn.text
                    )}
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
              {busy && <ThinkingIndicator label="Thinking" size="compact" />}
              {error && (
                <p role="alert" className="m-0 text-caption text-destructive">
                  {error}
                </p>
              )}
            </>
          )}
        </div>
      </div>

      {/* Floating InputMessage composer + desktop ShortcutGrid pills. */}
      <div className="relative shrink-0 px-4 pb-3 max-sm:px-3">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 -top-8 h-8 bg-gradient-to-t from-surface-2 to-transparent"
        />
        <div className="@container relative mx-auto w-full max-w-[46rem]" ref={composerRef}>
          <InputMessage
            acceptsDrag={rejectDrag}
            editor={ComposerField}
            fieldProps={{ 'aria-label': `Ask about ${title}` }}
            maxRows={6}
            minRows={3}
            placeholder="Ask about this project…"
            sendable={!busy}
            status={busy ? 'streaming' : 'idle'}
            value={input}
            onSend={handleSubmit}
            onStop={() => {
              request('chat');
              setBusy(false);
            }}
            onValueChange={setInput}
          />
        </div>
        {empty && hasShortcutsFile && (
          <div className="mx-auto mt-5 w-full max-w-[46rem]">
            <ShortcutGrid
              disabled={busy}
              folder={normalizedBase}
              generation={1}
              insert={insertShortcut}
              port={shortcutsPort}
            />
          </div>
        )}
      </div>

      {empty && <div aria-hidden className="min-h-0 grow-[1.3] basis-0" />}

      {/* StashBase for Desktop dialog shown when hosted cloud Agent is not yet enabled. */}
      <Dialog open={downloadPromptOpen} onOpenChange={setDownloadPromptOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>StashBase for Desktop</DialogTitle>
            <DialogDescription>
              Where your agent can search and work with your files.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="tertiary" onClick={() => setDownloadPromptOpen(false)}>
              Cancel
            </Button>
            <Button leadingIcon={Download} onClick={handleDownloadStashBase}>
              Download App
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
