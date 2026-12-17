import { useEffect, useRef, useState } from 'react';

import { focusRing } from '@/lib/focus-ring';
import { shapeTokens } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { writeToClipboard } from '@/shared/ui/clipboard';

const COPY_FEEDBACK_MS = 1_500;
const TERMINAL_FALLBACK_DELAY_MS = 10_000;

const INLINE_ACTION_CLASS = focusRing(
  cn(
    'cursor-pointer font-medium text-foreground underline decoration-muted-foreground/50 underline-offset-4 transition-colors hover:decoration-foreground',
    shapeTokens.item,
  ),
);

function useTransientCopy(text: string): { copied: boolean; copy: () => void } {
  const [copiedText, setCopiedText] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timerRef.current !== null) globalThis.clearTimeout(timerRef.current);
    };
  }, []);
  const copy = () => {
    void writeToClipboard(text).then(
      () => {
        setCopiedText(text);
        if (timerRef.current !== null) globalThis.clearTimeout(timerRef.current);
        timerRef.current = globalThis.setTimeout(() => {
          timerRef.current = null;
          setCopiedText(null);
        }, COPY_FEEDBACK_MS);
      },
      () => undefined,
    );
  };
  return { copied: copiedText === text, copy };
}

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
}: {
  className?: string;
  url: string;
  onOpen(url: string): void;
}) {
  const { copied, copy } = useTransientCopy(url);
  return (
    <p className={cn('text-caption text-muted-foreground', className)}>
      Browser did not open?{' '}
      <button className={INLINE_ACTION_CLASS} onClick={() => onOpen(url)} type="button">
        Open sign-in page
      </button>
      {' · '}
      <button className={INLINE_ACTION_CLASS} onClick={copy} type="button">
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
}: {
  className?: string;
  command: string;
  delayMs?: number;
}) {
  const visible = useDelayedReveal(command, delayMs);
  const { copied, copy } = useTransientCopy(command);
  if (!visible) return null;
  return (
    <p className={cn('text-caption text-muted-foreground', className)}>
      Still waiting? Run <code className="font-mono text-foreground">{command}</code> in your
      terminal — StashBase will detect sign-in automatically.{' '}
      <button className={INLINE_ACTION_CLASS} onClick={copy} type="button">
        {copied ? 'Copied' : 'Copy command'}
      </button>
    </p>
  );
}
