import type { DismissibleNotice, WorkspaceNotice } from '@/shared/domain/workspace-notice';
import { CornerNotice, FloatingNotice, FloatingNotices, NoticeStrip } from '@/shared/ui/notice';

const roleOf = (notice: WorkspaceNotice) => (notice.tone === 'input' ? 'alert' : 'status');

/** The strip under the title row, for standing conditions of the whole window.
 *  Its tone decides whether it interrupts: something to correct is an alert,
 *  everything else a status. */
export function WorkspaceNotices({ notices }: { notices: readonly WorkspaceNotice[] }) {
  return notices.map((notice) => (
    <NoticeStrip
      action={notice.action}
      dismissLabel={notice.dismissLabel}
      key={notice.message}
      onDismiss={notice.onDismiss}
      role={roleOf(notice)}
    >
      {notice.message}
    </NoticeStrip>
  ));
}

/** Outcomes of a request the reader just made, floated over the workspace. */
export function FloatingWorkspaceNotices({ notices }: { notices: readonly DismissibleNotice[] }) {
  if (notices.length === 0) return null;
  return (
    <FloatingNotices>
      {notices.map((notice) => (
        <FloatingNotice
          actions={notice.action ? [notice.action] : []}
          dismissLabel={notice.dismissLabel}
          key={notice.message}
          onDismiss={notice.onDismiss}
          role={roleOf(notice)}
        >
          {notice.message}
        </FloatingNotice>
      ))}
    </FloatingNotices>
  );
}

/** Work the reader was not watching, as cards at the sidebar's foot. */
export function CornerWorkspaceNotices({ notices }: { notices: readonly DismissibleNotice[] }) {
  return notices.map((notice) => (
    <CornerNotice
      action={notice.action}
      dismissLabel={notice.dismissLabel}
      key={notice.message}
      onDismiss={notice.onDismiss}
      role={roleOf(notice)}
    >
      <p>{notice.message}</p>
    </CornerNotice>
  ));
}
