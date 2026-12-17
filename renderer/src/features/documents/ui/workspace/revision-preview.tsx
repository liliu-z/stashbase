import { useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import { FailureLine } from '@/shared/ui/failure-notice';
import { TextareaField } from '@/shared/ui/textarea-field';

export interface RevisionPreviewProps {
  onStart(before: string): void;
  refusal: string | null;
}

/** Development controls that open a revision review on the document in front
 *  of the reader, using the text from before an Agent turn. */
export function RevisionPreview({ onStart, refusal }: RevisionPreviewProps) {
  const id = useId();
  const [before, setBefore] = useState('');

  return (
    <div className="flex flex-col gap-3">
      <p className="text-caption text-muted-foreground">
        Paste the Markdown from before the turn. Compare it with the document in front of you, then
        undo or keep each change.
      </p>
      <label className="text-caption" htmlFor={id}>
        Document before the turn
      </label>
      <TextareaField
        className="font-mono text-caption"
        id={id}
        invalid={Boolean(refusal)}
        onChange={(event) => setBefore(event.target.value)}
        placeholder={'# Title\n\nThe revised opening line.\n'}
        rows={8}
        value={before}
      />
      {refusal && <FailureLine tone="input">{refusal}</FailureLine>}
      <Button
        className="self-start"
        disabled={before.trim().length === 0}
        onClick={() => onStart(before)}
        size="compact"
        variant="tertiary"
      >
        Start review
      </Button>
    </div>
  );
}
