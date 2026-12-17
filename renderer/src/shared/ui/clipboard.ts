import { useEffect, useRef, useState } from 'react';

const DEFAULT_COPIED_MS = 1_500;

/** The one place the renderer asks the browser for the clipboard. A host that
 *  offers none and a host that refuses the write are the same answer to a
 *  caller — the value did not get there — so both arrive as a rejection and a
 *  caller has one outcome to handle instead of two. */
export async function writeToClipboard(text: string): Promise<void> {
  const written = navigator.clipboard?.writeText(text);
  if (!written) throw new Error('The clipboard is unavailable.');
  await written;
}

/** Copies `text` to the clipboard and reports a brief confirmation state; if
 *  the host refuses the write, `copied` stays false. */
export function useClipboardCopy(
  text: string,
  feedbackMs = DEFAULT_COPIED_MS,
): { copied: boolean; copy: () => void } {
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
        }, feedbackMs);
      },
      // A host that refused the write has not copied anything, so the state
      // stays as it was rather than confirming something that did not happen.
      () => undefined,
    );
  };
  return { copied: copiedText === text, copy };
}
