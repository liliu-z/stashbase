import type { IpcRenderer } from 'electron';

import {
  SCHEDULED_RUN_NOW_CHANNEL,
  scheduledRunNowRequestSchema,
  scheduledRunNowResponseSchema,
  type ScheduledRunNowResponse,
} from '../../shared/protocols/electron/scheduled-tasks.ts';

type ScheduledTasksIpc = Pick<IpcRenderer, 'invoke'>;

export interface ScheduledTasksPreload {
  runNow(request: { folderPath: string; taskId: string }): Promise<ScheduledRunNowResponse>;
}

const unavailable: ScheduledRunNowResponse = {
  failure: { kind: 'unavailable', message: 'StashBase could not start this run.' },
  ok: false,
};

export function createScheduledTasksPreload(ipcRenderer: ScheduledTasksIpc): ScheduledTasksPreload {
  return Object.freeze({
    async runNow(request: { folderPath: string; taskId: string }) {
      const parsedRequest = scheduledRunNowRequestSchema.safeParse(request);
      if (!parsedRequest.success) return unavailable;
      try {
        const response = scheduledRunNowResponseSchema.safeParse(
          await ipcRenderer.invoke(SCHEDULED_RUN_NOW_CHANNEL, parsedRequest.data),
        );
        return response.success ? response.data : unavailable;
      } catch {
        return unavailable;
      }
    },
  });
}
