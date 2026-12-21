import { useEffect, useState } from 'react';

import { focusRing } from '@/lib/focus-ring';
import { shapeTokens } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { useClipboardCopy } from '@/shared/ui/clipboard';

const TERMINAL_FALLBACK_DELAY_MS = 45_000;

const INLINE_ACTION_CLASS = focusRing(
  cn(
    'cursor-pointer font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 transition-colors hover:decoration-foreground',
    shapeTokens.item,
  ),
);

function useDelayedReveal(key: string, delayMs: number): boolean {
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  useEffect(() => {
    if (delayMs <= 0) return;
    const timer = globalThis.setTimeout(() => setRevealedKey(key), delayMs);
    return () => globalThis.clearTimeout(timer);
  }, [delayMs, key]);
  return delayMs <= 0 || revealedKey === key;
}

/** The way back to a provider's sign-in page when the browser a runtime's own
 *  login opens never appeared. Offers both direct open (via the desktop host)
 *  and copying the URL for any visible browser window. */
export function SignInPageLink({
  className,
  url,
  onOpen,
  onCopy,
}: {
  className?: string;
  url: string;
  onOpen(url: string): void;
  onCopy?: (() => void) | undefined;
}) {
  const { copied, copy } = useClipboardCopy(url);
  return (
    <p className={cn('text-caption text-muted-foreground', className)}>
      Need the sign-in page?{' '}
      <button className={INLINE_ACTION_CLASS} onClick={() => onOpen(url)} type="button">
        Open sign-in page
      </button>
      {' · '}
      <button
        className={INLINE_ACTION_CLASS}
        onClick={() => {
          copy();
          onCopy?.();
        }}
        type="button"
      >
        {copied ? 'Copied' : 'Copy link'}
      </button>
    </p>
  );
}

/** Quiet last-resort recovery when browser sign-in stays pending: after a brief
 *  grace period, offers the provider's own CLI command so the reader can finish
 *  sign-in from a terminal while StashBase detects completion automatically. */
export function SignInTerminalFallback({
  className,
  command,
  delayMs = TERMINAL_FALLBACK_DELAY_MS,
  onCopy,
}: {
  className?: string;
  command: string;
  delayMs?: number;
  onCopy?: (() => void) | undefined;
}) {
  const visible = useDelayedReveal(command, delayMs);
  const { copied, copy } = useClipboardCopy(command);
  if (!visible) return null;
  return (
    <p className={cn('text-caption text-muted-foreground', className)}>
      Still waiting? Check your browser for an unfinished sign-in or Authorize prompt, or run{' '}
      <code className="font-mono text-foreground">{command}</code> in your terminal — StashBase will
      detect sign-in automatically.{' '}
      <button
        className={INLINE_ACTION_CLASS}
        onClick={() => {
          copy();
          onCopy?.();
        }}
        type="button"
      >
        {copied ? 'Copied' : 'Copy command'}
      </button>
    </p>
  );
}
