/** The window's notices, each composed for the place the Visual Style gives
 *  it, so the shell only hands every slot to its region. */
import type { ReactNode } from 'react';

import type { WorkspaceNoticePlacement } from '@/app/composition/folder/use-workspace-notices';
import {
  isTitlebarUpdateOffer,
  UpdateNotice,
  type UpdateNoticeViewModel,
} from '@/features/updates/public';

import { WorkspaceNoticeStrip } from './workspace-notice-strip';
import { CornerWorkspaceNotices, FloatingWorkspaceNotices } from './workspace-notices';

export interface WorkspaceNoticeSlots {
  /** The cards at the sidebar's foot: the shell's own, then the update. */
  corner: ReactNode;
  /** True while the corner holds a card, which a collapsed sidebar hides. */
  cornerShown: boolean;
  floating: ReactNode;
  strip: ReactNode;
  /** Compact update action hosted in the Welcome titlebar beside Settings. */
  titlebarUpdate: ReactNode;
}

export function workspaceNoticeSlots({
  hasActiveFolder = true,
  notices,
  preview,
  update,
}: {
  hasActiveFolder?: boolean;
  notices: WorkspaceNoticePlacement;
  /** True while Developer tools shows an update in place of the real one. */
  preview: boolean;
  update: UpdateNoticeViewModel;
}): WorkspaceNoticeSlots {
  if (!hasActiveFolder) {
    const updateInTitlebar = isTitlebarUpdateOffer(update);
    // Welcome hides the sidebar. Direct update offers sit beside Settings in
    // the Welcome titlebar instead of adding a full-width row beneath it, while
    // update errors, active progress, and other background notices still fall
    // back to the window's top notice strip rather than reviving an empty rail.
    return {
      corner: null,
      cornerShown: false,
      floating: <FloatingWorkspaceNotices notices={notices.floating} />,
      strip: (
        <>
          <WorkspaceNoticeStrip
            notices={[...notices.strip, ...notices.corner]}
            showAccountFailure
          />
          {!updateInTitlebar && <UpdateNotice notice={update} preview={preview} variant="strip" />}
        </>
      ),
      titlebarUpdate: updateInTitlebar ? (
        <UpdateNotice notice={update} preview={preview} variant="titlebar" />
      ) : null,
    };
  }
  return {
    corner: (
      <>
        <CornerWorkspaceNotices notices={notices.corner} />
        <UpdateNotice notice={update} preview={preview} />
      </>
    ),
    cornerShown: notices.corner.length > 0 || (update.failure ?? update.offer) !== null,
    floating: <FloatingWorkspaceNotices notices={notices.floating} />,
    strip: <WorkspaceNoticeStrip notices={notices.strip} />,
    titlebarUpdate: null,
  };
}
