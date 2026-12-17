import type { BrowserWindow, IpcMain } from 'electron';

import {
  SCHEDULED_RUN_NOW_CHANNEL,
  SCHEDULED_TASKS_CAPABILITY,
  scheduledRunNowRequestSchema,
  scheduledRunNowResponseSchema,
  type ScheduledRunNowResponse,
  type ScheduledRunOutcome,
} from '../../shared/protocols/electron/scheduled-tasks.ts';
import { authorizeSender, type SenderAuthorization } from '../project/dialog.ts';

export { SCHEDULED_TASKS_CAPABILITY };

export interface ScheduledTasksIpcDependencies extends SenderAuthorization {
  ipcMain: Pick<IpcMain, 'handle'>;
  /** Whether this window is the one showing `folderPath`. A window may run
   *  only its own project's tasks. */
  showsFolder(window: BrowserWindow, folderPath: string): Promise<boolean>;
  runNow(folderPath: string, taskId: string): Promise<ScheduledRunOutcome>;
}

const refusal = (
  kind: Extract<ScheduledRunNowResponse, { ok: false }>['failure']['kind'],
  message: string,
): ScheduledRunNowResponse => ({ failure: { kind, message }, ok: false });

export function registerScheduledTasksIpc(dependencies: ScheduledTasksIpcDependencies): void {
  dependencies.ipcMain.handle(SCHEDULED_RUN_NOW_CHANNEL, async (event, payload) => {
    const window = authorizeSender(event, dependencies, SCHEDULED_TASKS_CAPABILITY);
    if (!window) return refusal('unauthorized', 'This window cannot run scheduled tasks.');
    const parsed = scheduledRunNowRequestSchema.safeParse(payload);
    if (!parsed.success) return refusal('invalid-request', 'Invalid scheduled task request.');
    if (!(await dependencies.showsFolder(window, parsed.data.folderPath))) {
      return refusal('unauthorized', 'This window shows a different project.');
    }
    try {
      const outcome = await dependencies.runNow(parsed.data.folderPath, parsed.data.taskId);
      return scheduledRunNowResponseSchema.parse({ ok: true, outcome });
    } catch {
      return refusal('unavailable', 'StashBase could not start this run.');
    }
  });
}
