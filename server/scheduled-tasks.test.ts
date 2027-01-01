import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AppConfigFile } from './app-config.ts';
import {
  createScheduledTaskStore,
  listScheduledProjects,
  parseScheduleFile,
  saveScheduledTask,
  withTask,
  withoutTask,
} from './scheduled-tasks.ts';
import { writeAppConfigStrict } from './app-config.ts';
import { filesystemPath } from './filesystem-path.ts';
import { dueOccurrence, missedRuns, nextRun } from '../shared/scheduled-task-timing.ts';

// Local wall-clock instants, so the rules read the same in every time zone.
const local = (day: number, hours: number, minutes = 0) => new Date(2026, 9, day, hours, minutes);
const timing = (overrides: Partial<Parameters<typeof missedRuns>[0]> = {}) => ({
  enabled: true,
  enabledAt: local(10, 12).toISOString(),
  lastDispatchedAt: null,
  lastOccurrence: null,
  problem: null,
  time: '08:00',
  ...overrides,
});

for (const stalledOperation of ['directory stat', 'task file open']) {
test(`slow ${stalledOperation} returns healthy tasks, preserves state, and shares pending reads until storage recovers`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-slow-schedule-'));
  const slow = filesystemPath.absolute(path.join(root, 'slow'));
  const healthy = filesystemPath.absolute(path.join(root, 'healthy'));
  for (const folder of [slow, healthy]) {
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, '.schedules.json'), JSON.stringify({ tasks: [{ id: 'brief', name: 'Brief', time: '08:00', prompt: 'Write.' }] }));
  }
  writeAppConfigStrict({ recentFolders: [slow, healthy].map((path) => ({ path, openedAt: new Date().toISOString() })) });
  const { store, config } = memoryStore();
  store.setEnabled(slow, 'brief', true);
  store.setEnabled(healthy, 'brief', true);
  const saved = structuredClone(config());
  const statSync = fs.statSync;
  let syncProbes = 0;
  t.mock.method(fs, 'statSync', (...args: Parameters<typeof statSync>) => {
    if (filesystemPath.absolute(String(args[0])) === slow) syncProbes++;
    return statSync(...args);
  });
  const stat = fs.promises.stat;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let blocked = 0;
  const mockedStat = t.mock.method(fs.promises, 'stat', async (...args: Parameters<typeof stat>) => {
    if (stalledOperation === 'directory stat' && filesystemPath.absolute(String(args[0])) === slow) { blocked++; await gate; }
    return stat(...args);
  });
  const open = fs.promises.open;
  const mockedOpen = t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
    if (stalledOperation === 'task file open' && filesystemPath.absolute(String(args[0])) === filesystemPath.join(slow, '.schedules.json')) { blocked++; await gate; }
    return open(...args);
  });
  try {
    const scans = await Promise.all([listScheduledProjects(store), listScheduledProjects(store)]);
    for (const scan of scans) {
      assert.equal(scan.find((project) => project.folderPath === healthy)?.tasks[0]?.id, 'brief');
      assert.equal(scan.find((project) => project.folderPath === healthy)?.tasks[0]?.enabled, true);
      assert.match(scan.find((project) => project.folderPath === slow)?.problem ?? '', /taking too long/);
    }
    assert.equal(blocked, 1, 'overlapping ticks share the still-running filesystem read');
    assert.deepEqual(config(), saved, 'a slow scan cannot disable tasks or alter run history');
    mockedStat.mock.restore();
    mockedOpen.mock.restore();
    release();
    const recovered = await listScheduledProjects(store);
    assert.equal(recovered.find((project) => project.folderPath === slow)?.tasks[0]?.enabled, true);
    assert.equal(recovered.find((project) => project.folderPath === slow)?.problem, null);
    assert.equal(syncProbes, 0, 'stored switches must not synchronously probe an unrelated mount');
  } finally {
    mockedStat.mock.restore();
    mockedOpen.mock.restore();
    release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

test('an unavailable registered project keeps its problem without warning on each scan', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-missing-schedule-'));
  const missing = filesystemPath.absolute(path.join(root, 'missing'));
  writeAppConfigStrict({ recentFolders: [{ path: missing, openedAt: new Date().toISOString() }] });
  const warnings = t.mock.method(console, 'error', () => {});
  try {
    const projects = await listScheduledProjects(memoryStore().store);
    assert.equal(projects.length, 1);
    assert.equal(projects[0]?.folderPath, missing);
    assert.match(projects[0]?.problem ?? '', /could not be read/);
    assert.deepEqual(projects[0]?.tasks, []);
    assert.equal(warnings.mock.callCount(), 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a task file accepts both names for StashBase Agent', () => {
  const { tasks } = parseScheduleFile(JSON.stringify({
    tasks: [
      { name: 'Current name', time: '08:00', prompt: 'Draft', agent: 'StashBase Agent' },
      { name: 'Legacy name', time: '08:00', prompt: 'Draft', agent: 'default' },
    ],
  }));
  assert.deepEqual(tasks.map(({ agent, problem }) => ({ agent, problem })), [
    { agent: 'stashbase', problem: null },
    { agent: 'stashbase', problem: null },
  ]);
});

test('a task file is read leniently: each bad task says why it cannot run, the rest still run', () => {
  const parsed = parseScheduleFile(JSON.stringify({
    tasks: [
      { name: 'Daily brief', time: '8:00', prompt: 'Pull today\'s topics.', files: ['./workflows/brief.md'], agent: 'Default' },
      { id: 'weekly', name: 'Weekly', time: '25:00', prompt: 'x' },
      { id: 'weekly', name: 'Copy', time: '09:00', prompt: 'x' },
      { name: 'No request', time: '09:00' },
      { name: 'Outside', time: '09:00', files: ['../secrets.md'] },
      { name: 'Robot', time: '09:00', prompt: 'x', agent: 'gpt' },
      'not a task',
    ],
  }));
  assert.equal(parsed.problem, null);
  assert.deepEqual(parsed.tasks[0], {
    agent: 'stashbase',
    files: ['workflows/brief.md'],
    id: 'daily-brief',
    name: 'Daily brief',
    problem: null,
    prompt: 'Pull today\'s topics.',
    time: '08:00',
  });
  assert.deepEqual(parsed.tasks.slice(1).map((task) => [task.id, task.problem]), [
    ['weekly', 'Set a time like 08:00.'],
    ['copy', 'Another task in this project uses the same id.'],
    ['no-request', 'Say what to do, or add a file to follow.'],
    ['outside', 'List each file by its path inside this project.'],
    ['robot', 'Choose StashBase Agent, Claude, Codex or Antigravity to run this task.'],
    ['task-7', 'This entry is not a task.'],
  ]);
  const antigravity = parseScheduleFile(JSON.stringify({ tasks: [{ name: 'Gemini', time: '09:00', prompt: 'x', agent: 'Antigravity' }] }));
  assert.equal(antigravity.tasks[0]?.agent, 'antigravity');
  assert.match(parseScheduleFile('{ tasks: [').problem ?? '', /not valid JSON/);
  assert.match(parseScheduleFile('{"tasks": {}}').problem ?? '', /under "tasks"/);
  assert.deepEqual(parseScheduleFile(null), parseScheduleFile('  '));
});

test('a form edit rewrites only its own task and keeps every field the form does not know', () => {
  const previous = parseScheduleFile(JSON.stringify({
    note: 'shipped with the template',
    tasks: [
      { id: 'brief', name: 'Brief', time: '08:00', prompt: 'old', notes: 'keep me' },
      { name: 'Broken', time: 'soon', extra: [1, 2] },
    ],
  }));
  const edited = withTask(previous, { agent: 'claude', files: [], id: 'brief', name: ' Morning brief ', prompt: 'new', time: '07:30' });
  assert.equal(edited.task.name, 'Morning brief');
  const added = withTask(parseScheduleFile(edited.content), { agent: null, files: ['plan.md'], name: 'Morning brief', prompt: '', time: '18:00' });
  assert.deepEqual(JSON.parse(added.content), {
    note: 'shipped with the template',
    tasks: [
      { id: 'brief', name: 'Morning brief', time: '07:30', prompt: 'new', agent: 'claude', notes: 'keep me' },
      // A task the file states badly is left exactly as it was.
      { name: 'Broken', time: 'soon', extra: [1, 2] },
      // A new task takes its id from its name, unique in the file.
      { id: 'morning-brief', name: 'Morning brief', time: '18:00', prompt: '', files: ['plan.md'] },
    ],
  });
  assert.equal(parseScheduleFile(added.content).tasks[0]?.agent, 'claude');
  assert.deepEqual(JSON.parse(withoutTask(parseScheduleFile(added.content), 'brief')).tasks.map((task: { name: string }) => task.name), ['Broken', 'Morning brief']);
  assert.throws(() => withTask(previous, { agent: null, files: [], id: 'gone', name: 'Gone', prompt: 'x', time: '08:00' }), /no longer in the task file/);
});

function memoryStore(start = '2026-10-16T09:00:00.000Z') {
  let config: AppConfigFile = {};
  let now = new Date(start);
  let ids = 0;
  const io = {
    createId: () => `run-${(ids += 1)}`,
    now: () => now,
    read: () => structuredClone(config),
    readFallback: () => structuredClone(config),
    write: (next: AppConfigFile) => { config = structuredClone(next); },
  };
  return {
    io,
    setNow(next: Date) { now = next; },
    advance(ms: number) { now = new Date(now.getTime() + ms); },
    config: () => config,
    store: createScheduledTaskStore(io),
  };
}

test('one occurrence is claimed at most once, and never one from before the switch was turned on', () => {
  // Local times: the task's 08:00 is local, so a UTC fixture would make the
  // 16th a missed day in zones west of UTC.
  const { store, advance, setNow } = memoryStore(local(16, 9).toISOString());
  const root = '/projects/brief';
  const claim = (occurrence: Date) => store.claim(root, 'brief', { occurrence: occurrence.toISOString(), time: '08:00', trigger: 'schedule' });

  assert.deepEqual(claim(local(16, 8)), { ok: false, refusal: 'disabled' });
  store.setEnabled(root, 'brief', true);
  assert.equal(store.states(root)('brief').enabledAt, local(16, 9).toISOString());
  assert.deepEqual(claim(local(16, 8)), { ok: false, refusal: 'not-due' });

  setNow(local(17, 8));
  const first = claim(local(17, 8));
  assert.deepEqual(first, { ok: true, runId: 'run-1' });
  assert.deepEqual(claim(local(17, 8)), { ok: false, refusal: 'running' });
  assert.equal(store.finish(root, 'brief', 'run-1', { agent: 'claude', reason: null, sessionId: 'native-1', status: 'sent', title: 'Brief · Oct 17' }), true);
  assert.deepEqual(claim(local(17, 8)), { ok: false, refusal: 'running' });
  assert.equal(store.states(root)('brief').runs[0]?.status, 'sent');
  assert.equal(store.settle(root, 'brief', 'run-1', { reason: null, status: 'completed', summary: 'Done.' }), true);
  assert.deepEqual(claim(local(17, 8)), { ok: false, refusal: 'already-claimed' });

  const state = store.states(root)('brief');
  assert.equal(state.lastOccurrence, local(17, 8).toISOString());
  assert.equal(state.runs[0]?.status, 'completed');
  assert.equal(state.runs[0]?.sessionId, 'native-1');

  // A manual run does not move the schedule, and a run that already reported
  // cannot report again.
  advance(60_000);
  assert.deepEqual(store.claim(root, 'brief', { trigger: 'manual' }), { ok: true, runId: 'run-2' });
  assert.equal(store.finish(root, 'brief', 'run-1', { agent: null, reason: 'late', sessionId: null, status: 'failed', title: null }), false);
  assert.equal(store.states(root)('brief').lastOccurrence, local(17, 8).toISOString());
  // Switching off and on again starts the schedule from the new moment.
  store.setEnabled(root, 'brief', false);
  advance(60_000);
  store.setEnabled(root, 'brief', true);
  assert.equal(store.states(root)('brief').enabledAt, local(17, 8, 2).toISOString());
});

test('a missed run is listed as missed and never run late', () => {
  // Ran on the 14th, closed all of the 15th, opened at 07:00 on the 16th:
  // nothing runs now, the 15th is missed, and the 16th runs at its time.
  const task = timing({ lastDispatchedAt: local(14, 8).toISOString(), lastOccurrence: local(14, 8).toISOString() });
  assert.equal(dueOccurrence(task, local(16, 7)), null);
  assert.equal(nextRun(task, local(16, 7))?.getTime(), local(16, 8).getTime());
  assert.deepEqual(missedRuns(task, local(16, 7)), { count: 1, first: local(15, 8), last: local(15, 8) });
  // Today's run starts within five minutes of its time, such as on launch or
  // waking from sleep, and is not missed while it still can.
  assert.equal(dueOccurrence(task, local(16, 8, 5))?.getTime(), local(16, 8).getTime());
  assert.equal(missedRuns(task, local(16, 8, 5))?.count, 1);
  // Past that it does not run late: it is missed, and the next run is tomorrow's.
  assert.equal(dueOccurrence(task, local(16, 8, 6)), null);
  assert.equal(nextRun(task, local(16, 8, 6))?.getTime(), local(17, 8).getTime());
  assert.deepEqual(missedRuns(task, local(16, 8, 6)), { count: 2, first: local(15, 8), last: local(16, 8) });

  // Never run: every day from the first time after the switch went on.
  assert.deepEqual(missedRuns(timing(), local(16, 7)), { count: 5, first: local(11, 8), last: local(15, 8) });
  assert.equal(missedRuns(timing({ enabledAt: local(10, 7).toISOString() }), local(16, 7))?.count, 6);
  // Switched on after today's time: today is not missed.
  assert.equal(missedRuns(timing({ enabledAt: local(16, 9).toISOString() }), local(16, 23)), null);
  // A day that had a run is never missed, even after the time changed.
  assert.equal(missedRuns(timing({ lastOccurrence: local(15, 9).toISOString(), time: '17:00' }), local(16, 10)), null);
  assert.equal(missedRuns(timing({ lastOccurrence: local(16, 8).toISOString() }), local(16, 9)), null);
  // Days are counted on the calendar, so a 25-hour clock-change day is one.
  assert.equal(missedRuns(timing({ lastOccurrence: local(24, 8).toISOString() }), local(27, 7))?.count, 2);
  assert.equal(missedRuns(timing({ enabled: false }), local(16, 7)), null);
  assert.equal(missedRuns(timing({ problem: 'Set a time like 08:00.' }), local(16, 7)), null);
});

test('a scheduled run keeps the days it missed in history as one entry', () => {
  const { store, setNow } = memoryStore(local(10, 12).toISOString());
  const root = '/projects/brief';
  const sent = { agent: 'claude' as const, reason: null, sessionId: 'native', status: 'sent' as const, title: 'Brief' };
  const claim = (day: number) => {
    setNow(local(day, 8, 1));
    return store.claim(root, 'brief', { occurrence: local(day, 8).toISOString(), time: '08:00', trigger: 'schedule' });
  };
  store.setEnabled(root, 'brief', true);

  assert.deepEqual(claim(11), { ok: true, runId: 'run-1' });
  store.finish(root, 'brief', 'run-1', sent);
  store.settle(root, 'brief', 'run-1', { reason: null, status: 'completed', summary: 'Done.' });
  // Closed from the 12th through the 14th.
  assert.deepEqual(claim(15), { ok: true, runId: 'run-3' });
  let runs = store.states(root)('brief').runs;
  assert.deepEqual(runs.map((run) => [run.status, run.missedCount]), [['running', null], ['missed', 3], ['completed', null]]);
  assert.equal(runs[1]?.startedAt, local(12, 8).toISOString());
  assert.equal(runs[1]?.occurrence, local(14, 8).toISOString());

  // The next day's run follows with nothing missed between them.
  store.finish(root, 'brief', 'run-3', sent);
  store.settle(root, 'brief', 'run-3', { reason: null, status: 'completed', summary: 'Done.' });
  assert.deepEqual(claim(16), { ok: true, runId: 'run-4' });
  runs = store.states(root)('brief').runs;
  assert.deepEqual(runs.map((run) => run.status), ['running', 'completed', 'missed', 'completed']);
});

test('a missed entry is recorded in its place in time, below a Run now made after it', () => {
  const { store, advance } = memoryStore(local(10, 12).toISOString());
  const root = '/projects/brief';
  const sent = { agent: 'claude' as const, reason: null, sessionId: 'native', status: 'sent' as const, title: 'Brief' };
  store.setEnabled(root, 'brief', true);
  advance(local(11, 8).getTime() - local(10, 12).getTime());
  assert.equal(store.claim(root, 'brief', { occurrence: local(11, 8).toISOString(), time: '08:00', trigger: 'schedule' }).ok, true);
  store.finish(root, 'brief', 'run-1', sent);
  store.settle(root, 'brief', 'run-1', { reason: null, status: 'completed', summary: 'Done.' });
  // Closed on the 12th; Run now at 06:50 on the 13th, then that day's 08:00.
  advance(local(13, 6, 50).getTime() - local(11, 8).getTime());
  assert.deepEqual(store.claim(root, 'brief', { trigger: 'manual' }), { ok: true, runId: 'run-2' });
  store.finish(root, 'brief', 'run-2', sent);
  store.settle(root, 'brief', 'run-2', { reason: null, status: 'completed', summary: 'Done.' });
  advance(local(13, 8).getTime() - local(13, 6, 50).getTime());
  assert.equal(store.claim(root, 'brief', { occurrence: local(13, 8).toISOString(), time: '08:00', trigger: 'schedule' }).ok, true);

  const runs = store.states(root)('brief').runs;
  assert.deepEqual(runs.map((run) => [run.status, run.trigger]), [
    ['running', 'schedule'],
    ['completed', 'manual'],
    ['missed', 'schedule'],
    ['completed', 'schedule'],
  ]);
});

test('a spring-forward day records the missed days the list showed, at the task\'s own time', () => {
  // 02:30 does not exist in New York on 2026-03-08; Date moves it to 03:30.
  // The zone is set here, so the clock change happens on every host.
  const zone = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    const at = (month: number, day: number, hours: number, minutes = 0) => new Date(2026, month - 1, day, hours, minutes);
    // Switched on at 03:00 on the 6th, after that day's 02:30; closed until 03:32 on the 8th.
    const { store, setNow } = memoryStore(at(3, 6, 3).toISOString());
    const root = '/projects/brief';
    store.setEnabled(root, 'brief', true);
    const task = timing({ enabledAt: at(3, 6, 3).toISOString(), time: '02:30' });
    const now = at(3, 8, 3, 32);
    const due = dueOccurrence(task, now);
    assert.ok(due);
    assert.equal(due.getHours(), 3);

    // What the list shows before today's run starts.
    const pending = missedRuns(task, now);
    assert.deepEqual(pending, { count: 1, first: at(3, 7, 2, 30), last: at(3, 7, 2, 30) });

    // What the server records when it claims today's moved run.
    setNow(now);
    assert.equal(store.claim(root, 'brief', { occurrence: due.toISOString(), time: task.time, trigger: 'schedule' }).ok, true);
    const recorded = store.states(root)('brief').runs.find((run) => run.status === 'missed');
    assert.deepEqual(
      [recorded?.missedCount, recorded?.startedAt, recorded?.occurrence],
      [pending.count, pending.first.toISOString(), pending.last.toISOString()],
    );
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('a sent run takes its first turn\'s outcome once, and history keeps the newest runs', () => {
  const { store, advance } = memoryStore();
  const root = '/projects/brief';
  store.setEnabled(root, 'brief', true);
  for (let day = 0; day < 32; day += 1) {
    advance(60_000);
    const claimed = store.claim(root, 'brief', { trigger: 'manual' });
    assert.equal(claimed.ok, true);
    if (!claimed.ok) return;
    store.finish(root, 'brief', claimed.runId, { agent: 'claude', reason: null, sessionId: `native-${day}`, status: 'sent', title: `Brief ${day}` });
    if (day < 31) {
      store.settle(root, 'brief', claimed.runId, { reason: null, status: 'completed', summary: `Done ${day}` });
    }
  }
  const runs = store.states(root)('brief').runs;
  assert.equal(runs.length, 30);
  assert.equal(runs[0]?.title, 'Brief 31');

  const newest = runs[0]?.runId ?? '';
  assert.equal(runs[0]?.summary, null);
  assert.equal(store.settle(root, 'brief', newest, { reason: 'Rate limited.', status: 'failed', summary: null }), true);
  // Only a sent run takes an outcome: a second report changes nothing.
  assert.equal(store.settle(root, 'brief', newest, { reason: null, status: 'completed', summary: 'Late.' }), false);
  const previous = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(previous.ok, true);
  if (!previous.ok) return;
  store.finish(root, 'brief', previous.runId, { agent: 'claude', reason: null, sessionId: 'native-32', status: 'sent', title: 'Brief 32' });
  assert.equal(store.settle(root, 'brief', previous.runId, {
    reason: null,
    status: 'completed',
    summary: `I couldn't save the brief. ${'x'.repeat(400)}`,
  }), true);
  const after = store.states(root)('brief').runs;
  assert.deepEqual([after[0]?.status, after[1]?.status, after[1]?.reason, after[1]?.summary], ['completed', 'failed', 'Rate limited.', null]);
  // The reply's start is kept within the list's bound.
  assert.match(after[0]?.summary ?? '', /^I couldn't save the brief\. x+$/);
  assert.equal(after[0]?.summary?.length, 300);
});

test('claim rejects rescheduled and expired occurrences without consuming the new time slot', () => {
  const { store, setNow } = memoryStore(local(10, 12).toISOString());
  const root = '/projects/brief';
  const sent = { agent: 'claude' as const, reason: null, sessionId: 'native', status: 'sent' as const, title: 'Brief' };
  store.setEnabled(root, 'brief', true);

  // 1. Task was 08:00, rescheduled to 17:00 before claim arrives at 08:01.
  setNow(local(16, 8, 1));
  assert.deepEqual(
    store.claim(root, 'brief', { occurrence: local(16, 8).toISOString(), time: '17:00', trigger: 'schedule' }),
    { ok: false, refusal: 'not-due' },
  );
  assert.equal(store.states(root)('brief').lastOccurrence, null);
  assert.equal(store.states(root)('brief').lastDispatchedAt, null);

  // 2. Clock moves past the 5-minute window (08:07) for an 08:00 task.
  setNow(local(16, 8, 7));
  assert.deepEqual(
    store.claim(root, 'brief', { occurrence: local(16, 8).toISOString(), time: '08:00', trigger: 'schedule' }),
    { ok: false, refusal: 'not-due' },
  );

  // 3. Rescheduled 17:00 slot still runs cleanly when 17:00 arrives.
  setNow(local(16, 17, 1));
  const claimed = store.claim(root, 'brief', { occurrence: local(16, 17).toISOString(), time: '17:00', trigger: 'schedule' });
  assert.equal(claimed.ok, true);
  if (claimed.ok) {
    store.finish(root, 'brief', claimed.runId, sent);
    store.settle(root, 'brief', claimed.runId, { reason: null, status: 'completed', summary: 'Done.' });
  }

  // 4. Same-day duplicate run after rescheduling to 18:00 is refused.
  setNow(local(16, 18, 1));
  assert.deepEqual(
    store.claim(root, 'brief', { occurrence: local(16, 18).toISOString(), time: '18:00', trigger: 'schedule' }),
    { ok: false, refusal: 'not-due' },
  );

  // 5. Manual run still works without altering lastOccurrence.
  assert.equal(store.claim(root, 'brief', { trigger: 'manual' }).ok, true);
  assert.equal(store.states(root)('brief').lastOccurrence, local(16, 17).toISOString());
});

test('a run left running by an earlier process reads as failed and does not block the next one', () => {
  const first = memoryStore();
  first.store.setEnabled('/p', 'brief', true);
  assert.equal(first.store.claim('/p', 'brief', { trigger: 'manual' }).ok, true);
  assert.equal(first.store.states('/p')('brief').runs[0]?.status, 'running');

  // The next launch reads the same config with no memory of that run.
  const restarted = createScheduledTaskStore({ ...first.io });
  const stale = restarted.states('/p')('brief').runs[0];
  assert.equal(stale?.status, 'failed');
  assert.match(stale?.reason ?? '', /closed before/);
  assert.equal(restarted.claim('/p', 'brief', { trigger: 'manual' }).ok, true);

  // A live run that never reports back stops blocking after its deadline.
  const silent = memoryStore();
  assert.equal(silent.store.claim('/p', 'brief', { trigger: 'manual' }).ok, true);
  silent.advance(11 * 60_000);
  assert.match(silent.store.states('/p')('brief').runs[0]?.reason ?? '', /did not report/);
  assert.equal(silent.store.claim('/p', 'brief', { trigger: 'manual' }).ok, true);
});

test('the routes read, save, switch, claim and finish one registered project, and removal forgets its switches', () => {
  const temporaryHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-scheduled-tasks-'));
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import os from 'node:os';
      import path from 'node:path';
      import express from 'express';
      const config = await import('./server/app-config.ts');
      const { mount } = await import('./server/routes/scheduled-tasks.ts');
      const { removeRecentAsync } = await import('./server/folder.ts');
      const { filesystemPath } = await import('./server/filesystem-path.ts');
      const project = path.join(os.homedir(), 'project');
      // The routes answer with the server's own spelling (C:/... on Windows).
      const root = filesystemPath.absolute(project);
      fs.mkdirSync(project, { recursive: true });
      config.writeAppConfigStrict({ recentFolders: [{ path: project, openedAt: new Date().toISOString() }] });
      const launched = [];
      let launchStarted = null;
      const launchReady = new Promise((resolve) => { launchStarted = resolve; });
      let releaseLaunch = null;
      const app = express(); app.use(express.json());
      mount(app, undefined, async ({ folderPath, task, runId, title, store }) => {
        launched.push({ folderPath, task, runId, title });
        launchStarted();
        await new Promise((resolve) => { releaseLaunch = resolve; });
        store.finish(folderPath, task.id, runId, {
          agent: 'claude',
          reason: null,
          sessionId: 'native-1',
          status: 'sent',
          title,
        });
        store.settle(folderPath, task.id, runId, {
          reason: null,
          status: 'completed',
          summary: 'Saved briefs/oct-16.md.',
        });
        return { agent: 'claude', sessionId: 'native-1', status: 'sent' };
      });
      const server = app.listen(0, '127.0.0.1');
      await new Promise(resolve => server.once('listening', resolve));
      const base = 'http://127.0.0.1:' + server.address().port + '/api/scheduled-tasks';
      const send = (suffix, method, body) => fetch(base + suffix, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const read = async () => (await fetch(base + '?folder=' + encodeURIComponent(project))).json();

      let schedule = await read();
      assert.deepEqual(schedule, { folderPath: root, problem: null, tasks: [], version: null });
      assert.equal((await fetch(base + '?folder=/unregistered')).status, 404);

      const draft = { agent: 'claude', files: ['brief.md'], name: 'Daily brief', prompt: '', time: '08:00' };
      let response = await send('/task', 'PUT', { baseVersion: null, folderPath: project, task: draft });
      assert.equal(response.status, 200);
      const saved = await response.json();
      assert.equal(saved.taskId, 'daily-brief');
      schedule = saved.schedule;
      assert.equal(schedule.tasks[0].id, 'daily-brief');
      assert.equal(schedule.tasks[0].enabled, false);
      const file = path.join(project, '.schedules.json');
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].agent, 'claude');

      // The form saw no file, or an older one: either way the newer file wins.
      assert.equal((await send('/task', 'PUT', { baseVersion: null, folderPath: project, task: draft })).status, 409);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      raw.tasks[0].owner = 'template';
      fs.writeFileSync(file, JSON.stringify(raw));
      assert.equal((await send('/task', 'PUT', { baseVersion: schedule.version, folderPath: project, task: draft })).status, 409);
      schedule = await read();
      response = await send('/task', 'PUT', { baseVersion: schedule.version, folderPath: project, task: { ...draft, id: 'daily-brief', name: 'Brief' } });
      assert.equal(response.status, 200);
      assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].owner, 'template');

      // A file the form could not show is never overwritten from it.
      fs.writeFileSync(file, '{ broken');
      schedule = await read();
      assert.match(schedule.problem, /not valid JSON/);
      assert.equal((await send('/task', 'PUT', { baseVersion: schedule.version, folderPath: project, task: draft })).status, 409);
      assert.equal(fs.readFileSync(file, 'utf8'), '{ broken');
      fs.writeFileSync(file, JSON.stringify(raw));

      response = await send('/enabled', 'PUT', { enabled: true, folderPath: project, taskId: 'daily-brief' });
      assert.equal((await response.json()).tasks[0].enabled, true);
      const listed = await (await fetch(base + '/projects')).json();
      assert.deepEqual(listed.projects.map(entry => entry.folderPath), [root]);

      // Claiming an occurrence for a task whose time does not match now is refused,
      // then rescheduling to the current minute allows claiming today's due occurrence.
      const claim = { folderPath: project, occurrence: new Date(Date.now() - 86_400_000).toISOString(), taskId: 'daily-brief', trigger: 'schedule' };
      assert.equal((await send('/runs', 'POST', claim)).status, 409);
      const dueNow = new Date();
      const dueMinute = new Date(dueNow.getFullYear(), dueNow.getMonth(), dueNow.getDate(), dueNow.getHours(), dueNow.getMinutes());
      const dueTime = String(dueMinute.getHours()).padStart(2, '0') + ':' + String(dueMinute.getMinutes()).padStart(2, '0');
      schedule = await read();
      await send('/task', 'PUT', { baseVersion: schedule.version, folderPath: project, task: { ...draft, id: 'daily-brief', name: 'Brief', time: dueTime } });
      const cfg = config.readAppConfigStrict();
      cfg.scheduledTasks[0].tasks['daily-brief'].enabledAt = new Date(dueMinute.getTime() - 120_000).toISOString();
      config.writeAppConfigStrict(cfg);
      const runPromise = send('/runs', 'POST', { ...claim, occurrence: dueMinute.toISOString() });
      await launchReady;
      assert.equal(launched.length, 1);
      assert.deepEqual(launched[0].task.files, ['brief.md']);
      // While the run is still starting ('running'), a concurrent manual run is refused.
      assert.equal((await send('/runs', 'POST', { ...claim, occurrence: undefined, trigger: 'manual' })).status, 409);
      releaseLaunch();
      response = await runPromise;
      assert.equal(response.status, 200);
      const executed = await response.json();
      assert.equal(executed.status, 'sent');
      assert.equal(executed.sessionId, 'native-1');
      assert.equal((await read()).tasks[0].runs[0].sessionId, 'native-1');
      assert.equal((await read()).tasks[0].runs[0].status, 'completed');
      assert.equal((await read()).tasks[0].runs[0].summary, 'Saved briefs/oct-16.md.');
      assert.equal((await send('/runs', 'POST', { ...claim, taskId: 'missing' })).status, 409);

      // Deleting a task forgets its switch, so a new task that takes its id
      // later starts switched off.
      schedule = await read();
      response = await send('/task', 'DELETE', { baseVersion: schedule.version, folderPath: project, taskId: 'daily-brief' });
      assert.deepEqual((await response.json()).tasks, []);
      response = await send('/task', 'PUT', { baseVersion: (await read()).version, folderPath: project, task: { ...draft, name: 'Daily brief' } });
      assert.equal((await response.json()).schedule.tasks[0].enabled, false);
      await send('/enabled', 'PUT', { enabled: true, folderPath: project, taskId: 'daily-brief' });

      await removeRecentAsync(project);
      assert.deepEqual(config.readAppConfigStrict().scheduledTasks, []);
      assert.ok(fs.existsSync(file));
      await new Promise(resolve => server.close(resolve));
    `], { encoding: 'utf8', env: { ...process.env, HOME: temporaryHome, USERPROFILE: temporaryHome }, timeout: 20000 });
    assert.equal(result.status, 0, result.stderr);
  } finally { fs.rmSync(temporaryHome, { recursive: true, force: true }); }
});

test('scheduled task state store ignores inherited Object.prototype keys', () => {
  let writes = 0;
  let stored: AppConfigFile = { scheduledTasks: [{ scope: '/tmp/proj', tasks: {} }] };
  const store = createScheduledTaskStore({
    read: () => structuredClone(stored),
    readFallback: () => structuredClone(stored),
    write: (next) => { writes += 1; stored = structuredClone(next); },
    now: () => local(10, 12),
    createId: () => 'run-1',
  });
  store.forget('/tmp/proj', 'toString');
  assert.equal(writes, 0);
  assert.equal(store.states('/tmp/proj')('constructor').enabled, false);
});

test('concurrent first-time creation of .schedules.json rejects the second writer with FILE_CHANGED', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-schedule-create-race-'));
  const { store } = memoryStore();
  try {
    const firstDraft = { agent: 'claude' as const, files: [], name: 'Morning brief', prompt: 'Summarize updates.', time: '08:00' };
    const secondDraft = { agent: 'codex' as const, files: [], name: 'Evening brief', prompt: 'Review notes.', time: '18:00' };
    const outcomes = await Promise.allSettled([
      saveScheduledTask(root, null, firstDraft, store),
      saveScheduledTask(root, null, secondDraft, store),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0].reason as { code?: unknown })?.code, 'FILE_CHANGED');
    const saved = JSON.parse(fs.readFileSync(path.join(root, '.schedules.json'), 'utf8')) as { tasks: Array<{ id: string }> };
    assert.equal(saved.tasks.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('monotonic run state accepts settle before sent and never reverts a terminal outcome', () => {
  const { store } = memoryStore();
  const root = '/projects/brief';
  store.setEnabled(root, 'brief', true);
  const claimed = store.claim(root, 'brief', { trigger: 'manual' });
  assert.equal(claimed.ok, true);
  if (!claimed.ok) return;

  // Renderer reports completion before Main's `sent` ack arrives.
  assert.equal(
    store.settle(root, 'brief', claimed.runId, { reason: null, status: 'completed', summary: 'Done.' }),
    true,
  );
  // Late `sent` ack backfills session metadata without reverting status back to `sent`.
  assert.equal(
    store.finish(root, 'brief', claimed.runId, {
      agent: 'claude',
      reason: null,
      sessionId: 'native-fast',
      status: 'sent',
      title: 'Brief · Fast',
    }),
    true,
  );
  const run = store.states(root)('brief').runs[0];
  assert.equal(run?.status, 'completed');
  assert.equal(run?.summary, 'Done.');
  assert.equal(run?.sessionId, 'native-fast');
  assert.equal(run?.agent, 'claude');
  assert.equal(run?.title, 'Brief · Fast');

  // A subsequent settle cannot overwrite the terminal completed state.
  assert.equal(
    store.settle(root, 'brief', claimed.runId, { reason: 'Late error', status: 'failed', summary: null }),
    false,
  );
  assert.equal(store.states(root)('brief').runs[0]?.status, 'completed');
});

test('parseScheduleFile strips a leading UTF-8 BOM without failing', () => {
  const bomJson = `\uFEFF${JSON.stringify({
    tasks: [{ id: 'daily', name: 'Daily check', time: '09:00', prompt: 'Summarize updates' }],
  })}`;
  const parsed = parseScheduleFile(bomJson);
  assert.equal(parsed.problem, null);
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.tasks[0]?.id, 'daily');
});

test('parseScheduleFile reserves later explicit ids before deriving ids for earlier entries', () => {
  const parsed = parseScheduleFile(JSON.stringify({
    tasks: [
      { name: 'Daily Digest', time: '08:00', prompt: 'Derived id collides with entry 2' },
      { id: '  daily-digest  ', name: 'Morning Brief', time: '09:00', prompt: 'Explicit id wins' },
      { id: 'weekly', name: 'Weekly', time: '10:00', prompt: 'Original explicit id' },
      { id: 'weekly', name: 'Copy', time: '11:00', prompt: 'Duplicate explicit id with fallback slug Copy' },
      { id: 'copy', name: 'Real Copy', time: '12:00', prompt: 'Explicit copy id stays valid' },
      { id: 'bad id!', name: 'Alpha', time: '13:00', prompt: 'Invalid explicit id with fallback slug Alpha' },
      { id: 'alpha', name: 'Real Alpha', time: '14:00', prompt: 'Explicit alpha id stays valid' },
    ],
  }));

  assert.equal(parsed.problem, null);
  assert.deepEqual(
    parsed.tasks.map(({ id, name, problem }) => ({ id, name, problem })),
    [
      { id: 'daily-digest-2', name: 'Daily Digest', problem: null },
      { id: 'daily-digest', name: 'Morning Brief', problem: null },
      { id: 'weekly', name: 'Weekly', problem: null },
      { id: 'copy-2', name: 'Copy', problem: 'Another task in this project uses the same id.' },
      { id: 'copy', name: 'Real Copy', problem: null },
      { id: 'alpha-2', name: 'Alpha', problem: 'A task id can use only letters, numbers, hyphens and underscores.' },
      { id: 'alpha', name: 'Real Alpha', problem: null },
    ],
  );
});
