import type express from 'express';
import {
  projectScheduleSchema,
  scheduleClaimRequestSchema,
  scheduleExecuteResponseSchema,
  scheduledProjectsSchema,
  scheduleEnabledRequestSchema,
  scheduleStopRunRequestSchema,
  scheduleTaskDeleteRequestSchema,
  scheduleTaskSaveRequestSchema,
  scheduleTaskSaveResponseSchema,
  type ScheduledTaskDefinitionWire,
} from '../../shared/protocols/http/scheduled-tasks.ts';
import type { ScheduledRunOutcome } from '../../shared/protocols/electron/scheduled-tasks.ts';
import { projectRoot } from './project-root.ts';
import { sendError } from '../http.ts';
import { telemetry } from '../telemetry.ts';
import { launchScheduledTaskInHost, runTitle, stopScheduledRun } from '../scheduled-run-executor.ts';
import {
  deleteScheduledTask,
  listScheduledProjects,
  readProjectSchedule,
  runnableTask,
  saveScheduledTask,
  scheduledTaskStore,
  type ScheduledTaskStore,
} from '../scheduled-tasks.ts';

const CLAIM_REFUSALS = {
  'already-claimed': 'This run already started.',
  disabled: 'This task is switched off.',
  'not-due': 'This task is not due.',
  running: 'This task is already running.',
} as const;

function refusal(message: string, status: number, code: string): Error {
  return Object.assign(new Error(message), { code, status });
}

export type ScheduledRunLauncher = (input: {
  folderPath: string;
  task: ScheduledTaskDefinitionWire;
  runId: string;
  title: string;
  trigger?: 'schedule' | 'manual';
  store: ScheduledTaskStore;
}) => Promise<ScheduledRunOutcome>;

/** The task list the renderer shows and edits, and the single Node entry
 *  point that claims and runs scheduled or manual tasks in unattended Turbo mode. */
export function mount(
  app: express.Express,
  store: ScheduledTaskStore = scheduledTaskStore,
  launch: ScheduledRunLauncher = launchScheduledTaskInHost,
): void {
  app.get('/api/scheduled-tasks', async (req, res) => {
    try {
      const root = await projectRoot(req.query.folder);
      res.json(projectScheduleSchema.parse(await readProjectSchedule(root, store)));
    } catch (error) { sendError(res, error); }
  });

  app.put('/api/scheduled-tasks/task', async (req, res) => {
    try {
      const parsed = scheduleTaskSaveRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid scheduled task.', code: 'INVALID_SCHEDULE' });
      const root = await projectRoot(parsed.data.folderPath);
      const taskId = await saveScheduledTask(root, parsed.data.baseVersion, parsed.data.task, store);
      res.json(scheduleTaskSaveResponseSchema.parse({ schedule: await readProjectSchedule(root, store), taskId }));
    } catch (error) { sendError(res, error); }
  });

  app.delete('/api/scheduled-tasks/task', async (req, res) => {
    try {
      const parsed = scheduleTaskDeleteRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid scheduled task.', code: 'INVALID_SCHEDULE' });
      const root = await projectRoot(parsed.data.folderPath);
      await deleteScheduledTask(root, parsed.data.baseVersion, parsed.data.taskId, store);
      res.json(projectScheduleSchema.parse(await readProjectSchedule(root, store)));
    } catch (error) { sendError(res, error); }
  });

  app.put('/api/scheduled-tasks/enabled', async (req, res) => {
    try {
      const parsed = scheduleEnabledRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid task switch.', code: 'INVALID_SCHEDULE' });
      const root = await projectRoot(parsed.data.folderPath);
      store.setEnabled(root, parsed.data.taskId, parsed.data.enabled);
      res.json(projectScheduleSchema.parse(await readProjectSchedule(root, store)));
    } catch (error) { sendError(res, error); }
  });

  app.get('/api/scheduled-tasks/projects', async (_req, res) => {
    try {
      res.json(scheduledProjectsSchema.parse({ projects: await listScheduledProjects(store) }));
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/scheduled-tasks/runs', async (req, res) => {
    try {
      const parsed = scheduleClaimRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid run request.', code: 'INVALID_SCHEDULE' });
      const root = await projectRoot(parsed.data.folderPath);
      const task = await runnableTask(root, parsed.data.taskId);
      if (!task) {
        telemetry.capture({ event: 'scheduled_task_run_result', trigger: parsed.data.trigger, outcome: 'failed', reason: 'task_unavailable' });
        throw refusal('This task can no longer run. Check it in the task list.', 409, 'TASK_UNAVAILABLE');
      }
      const claimed = store.claim(
        root,
        task.id,
        parsed.data.trigger === 'schedule'
          ? { occurrence: parsed.data.occurrence, time: task.time, trigger: 'schedule' }
          : { trigger: 'manual' },
      );
      if (!claimed.ok) {
        if (claimed.refusal === 'disabled' || claimed.refusal === 'running') {
          telemetry.capture({
            event: 'scheduled_task_run_result',
            trigger: parsed.data.trigger,
            outcome: 'failed',
            reason: claimed.refusal === 'disabled' ? 'disabled' : 'already_running',
          });
        }
        throw refusal(CLAIM_REFUSALS[claimed.refusal], 409, 'TASK_NOT_CLAIMED');
      }
      const outcome = await launch({
        folderPath: root,
        task,
        runId: claimed.runId,
        title: runTitle(task.name),
        trigger: parsed.data.trigger,
        store,
      });
      res.json(scheduleExecuteResponseSchema.parse(
        outcome.status === 'sent'
          ? { status: 'sent', agent: outcome.agent, runId: claimed.runId, sessionId: outcome.sessionId }
          : { status: 'failed', reason: outcome.reason, runId: claimed.runId },
      ));
    } catch (error) { sendError(res, error); }
  });

  app.post('/api/scheduled-tasks/runs/stop', async (req, res) => {
    try {
      const parsed = scheduleStopRunRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid stop request.', code: 'INVALID_SCHEDULE' });
      const root = await projectRoot(parsed.data.folderPath);
      const stopped = stopScheduledRun(parsed.data.runId);
      if (!stopped) {
        store.settle(root, parsed.data.taskId, parsed.data.runId, {
          reason: null,
          status: 'stopped',
          summary: null,
        });
      }
      res.json(projectScheduleSchema.parse(await readProjectSchedule(root, store)));
    } catch (error) { sendError(res, error); }
  });
}
