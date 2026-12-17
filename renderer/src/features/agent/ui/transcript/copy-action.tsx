import { Check, Copy } from 'lucide-react';

import { ChatMessageAction } from '@/components/ui/chat-message';
import { useClipboardCopy } from '@/shared/ui/clipboard';

/** Copies the untouched source text; the glyph confirms for a moment. */
export function CopyAction({ label, text }: { label: string; text: string }) {
  const { copied, copy } = useClipboardCopy(text);
  return (
    <ChatMessageAction
      icon={copied ? Check : Copy}
      label={copied ? 'Copied' : label}
      onClick={copy}
    />
  );
}
