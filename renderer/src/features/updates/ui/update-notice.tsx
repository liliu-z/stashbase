/** The update offer in the sidebar footer, as a compact button in the Welcome
 *  titlebar beside Settings, or in the Welcome notice strip when an error or
 *  active progress sentence needs room to read. The view model owns copy and
 *  commands; the same surface renders real offers and isolated developer
 *  previews. */
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import type { UpdateNoticeViewModel } from '@/features/updates/hooks/use-update-notice';
import { CornerNotice, NoticeStrip } from '@/shared/ui/notice';

/** True when an update notice is a direct primary offer (e.g. "Restart to
 *  update" or "Open Microsoft Store") with no failure or recovery sentence to
 *  read, so the Welcome titlebar can host it as a single button beside
 *  Settings instead of reserving a full-width strip beneath the titlebar. */
export function isTitlebarUpdateOffer(notice: UpdateNoticeViewModel): boolean {
  return (
    notice.failure === null &&
    notice.offer !== null &&
    notice.offer.actionLabel !== null &&
    notice.offer.recovers !== true &&
    notice.offer.detailRequired !== true
  );
}

export function UpdateNotice({
  notice,
  preview = false,
  variant = 'corner',
}: {
  notice: UpdateNoticeViewModel;
  preview?: boolean;
  variant?: 'corner' | 'strip' | 'titlebar';
}) {
  const { failure, offer } = notice;

  if (variant === 'titlebar') {
    if (!isTitlebarUpdateOffer(notice) || !offer?.actionLabel) return null;
    const description = preview ? `Update preview · ${offer.message}` : offer.message;
    return (
      <Tooltip content={description} side="bottom">
        <Button
          aria-description={description}
          onClick={notice.act}
          size="compact"
          variant="tertiary"
        >
          {offer.actionLabel}
        </Button>
      </Tooltip>
    );
  }

  const sentence = failure?.message ?? offer?.message ?? null;
  if (sentence === null) return null;

  const role = failure?.tone === 'input' ? 'alert' : 'status';
  const action = offer?.actionLabel
    ? { label: offer.actionLabel, onAct: notice.act, recovery: offer.recovers === true }
    : null;

  if (variant === 'strip') {
    return (
      <NoticeStrip action={action} dismissLabel="Dismiss" onDismiss={notice.dismiss} role={role}>
        {preview && <span className="font-medium text-muted-foreground">Update preview</span>}
        <span>{sentence}</span>
      </NoticeStrip>
    );
  }

  return (
    <CornerNotice
      action={action}
      dismissLabel="Dismiss update notification"
      onDismiss={notice.dismiss}
      role={role}
    >
      {preview && <p className="font-medium text-muted-foreground">Update preview</p>}
      <p>{sentence}</p>
    </CornerNotice>
  );
}
