import { Button } from '@/components/ui/button';
import type {
  IndexNotice,
  IndexNoticeAction,
  PreparationReadinessLine,
} from '@/features/retrieval/domain/search-notices';
import type { IndexDecisionAction } from '@/features/retrieval/hooks/use-index-decisions';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureLine } from '@/shared/ui/failure-notice';

const ACTION_LABELS: Record<IndexNoticeAction, string> = {
  'dismiss-warning': 'Dismiss',
  'retry-index': 'Retry',
};

/** A recovery is outlined; a dismissal is the quiet text button, said last. */
const ACTION_VARIANTS: Record<IndexNoticeAction, 'ghost' | 'tertiary'> = {
  'dismiss-warning': 'ghost',
  'retry-index': 'tertiary',
};

/** The sentence's colour and its live region move together: a notice that
 *  needs the reader is an alert in the error colour, anything else a status
 *  in ink. */
function readinessVoice(attention: boolean) {
  return {
    role: attention ? 'alert' : 'status',
    title: attention ? 'text-destructive' : 'text-foreground',
  } as const;
}

export interface IndexWarningNoticeProps {
  error: string | null;
  notice: IndexNotice;
  onDecision(action: IndexDecisionAction): void;
  pendingAction: IndexDecisionAction | null;
}

/** A folder warning the reader can retry or dismiss. The notice already
 *  decided it has something to say, so this view only renders it. */
export function IndexWarningNotice({
  error,
  notice,
  onDecision,
  pendingAction,
}: IndexWarningNoticeProps) {
  const shape = useShape();
  const voice = readinessVoice(true);
  return (
    <div
      className={cn('mx-2 mb-2 border border-transparent px-3 py-2', shape.item)}
      role={voice.role}
    >
      <p className={cn('text-caption font-medium', voice.title)}>{notice.title}</p>
      <p className="text-caption leading-relaxed text-muted-foreground">{notice.detail}</p>
      {error && (
        <FailureLine className="pt-1" tone="input">
          {error}
        </FailureLine>
      )}
      <div className="flex flex-wrap gap-1 pt-1.5">
        {notice.actions.map((action) => (
          // A working button keeps its name and shows a spinner.
          <Button
            disabled={pendingAction !== null}
            key={action}
            loading={pendingAction === action}
            onClick={() => onDecision(action)}
            size="compact"
            variant={ACTION_VARIANTS[action]}
          >
            {ACTION_LABELS[action]}
          </Button>
        ))}
      </div>
    </div>
  );
}

export interface PreparationReadinessNoticeProps {
  line: PreparationReadinessLine;
  onAction?: (() => void) | undefined;
  pendingAction?: boolean | undefined;
}

/** What preparation still owes search. Files that could not be prepared need
 *  the reader as a folder warning does, so they are said the same way; work
 *  still under way is a status. */
export function PreparationReadinessNotice({
  line,
  onAction,
  pendingAction = false,
}: PreparationReadinessNoticeProps) {
  const voice = readinessVoice(line.tone === 'attention');
  return (
    <div className="mx-2 mb-2 px-3 py-1" role={voice.role}>
      <p className={cn('text-caption font-medium', voice.title)}>{line.title}</p>
      <p className="text-caption leading-relaxed text-muted-foreground">{line.detail}</p>
      {line.actionLabel && onAction && (
        <div className="pt-1.5">
          <Button
            disabled={pendingAction}
            loading={pendingAction}
            onClick={onAction}
            size="compact"
            variant="tertiary"
          >
            {line.actionLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
