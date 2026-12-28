'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  createScheduledTaskScheduler,
  createScheduleServer,
  dueOccurrence,
} = require('../../dist/electron/scheduled-tasks/scheduler.cjs');

test('scheduled HTTP failures keep request correlation through transport and body timeouts without replay', async () => {
  const calls = [];
  const failure = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
  const server = createScheduleServer('http://127.0.0.1:8090', async (url, init) => {
    calls.push({ url, init, id: new Headers(init.headers).get('x-stashbase-request-id') });
    assert.equal(new Headers(init.headers).get('accept'), 'application/json');
    if (init.method === 'POST') return { ok: true, json: async () => { throw failure; } };
    throw failure;
  });
  for (const run of [
    () => server.listProjects(),
    () => server.execute({ folderPath: '/private/project', taskId: 'private-task', trigger: 'manual' }),
  ]) {
    const before = calls.length;
    await assert.rejects(run(), (error) => {
      assert.equal(error.cause, failure);
      assert.equal(error.name, 'TimeoutError');
      assert.equal(error.request_id, calls.at(-1).id);
      assert.match(error.request_id, /^[0-9a-f-]{36}$/);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.equal(calls.length, before + 1);
  }
  assert.equal(new Set(calls.map(call => call.id)).size, 2);
});

const at = (day, hours, minutes = 0) => new Date(2026, 9, day, hours, minutes);
const iso = (date) => date.toISOString();

function task(overrides = {}) {
  return {
    agent: null,
    enabled: true,
    enabledAt: iso(at(10, 12)),
    files: [],
    id: 'brief',
    lastDispatchedAt: null,
    lastOccurrence: null,
    name: 'Daily brief',
    problem: null,
    prompt: 'Pull today’s topics.',
    runs: [],
    time: '08:00',
    ...overrides,
  };
}

test('a daily task is due once its time has passed, once per day', () => {
  assert.equal(dueOccurrence(task(), at(16, 7, 59)), null);
  assert.equal(dueOccurrence(task(), at(16, 8))?.getTime(), at(16, 8).getTime());
  const ranToday = task({ lastDispatchedAt: iso(at(16, 8)), lastOccurrence: iso(at(16, 8)) });
  assert.equal(dueOccurrence(ranToday, at(16, 23)), null);
  assert.equal(dueOccurrence(ranToday, at(17, 8))?.getTime(), at(17, 8).getTime());
});

test('a missed run never runs late; one a few minutes past its time still starts', () => {
  const missed = task({ lastDispatchedAt: iso(at(14, 8)), lastOccurrence: iso(at(14, 8)) });
  assert.equal(dueOccurrence(missed, at(16, 7)), null);
  assert.equal(dueOccurrence(missed, at(16, 8))?.getTime(), at(16, 8).getTime());
  assert.equal(dueOccurrence(missed, at(16, 8, 5))?.getTime(), at(16, 8).getTime());
  assert.equal(dueOccurrence(missed, at(16, 8, 6)), null);
  assert.equal(dueOccurrence(missed, at(16, 13)), null);
  assert.equal(dueOccurrence(task({ enabledAt: iso(at(16, 15)) }), at(16, 16)), null);
  assert.equal(dueOccurrence(task({ enabled: false }), at(16, 9)), null);
  assert.equal(dueOccurrence(task({ problem: 'Set a time like 08:00.' }), at(16, 9)), null);
});

function harness({ execute, projects = [{ folderPath: '/p', tasks: [task()] }], now = at(16, 8, 1), paused } = {}) {
  const calls = [];
  const scheduler = createScheduledTaskScheduler({
    server: {
      listProjects: async () => projects,
      execute: execute ?? (async (request) => {
        calls.push(request);
        return { agent: 'claude', sessionId: 'native-1', status: 'sent' };
      }),
    },
    paused,
    now: () => now,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { calls, scheduler };
}

test('a due task executes directly on the Node host with its scheduled occurrence', async () => {
  const { calls, scheduler } = harness();
  await scheduler.check();
  assert.deepEqual(calls, [
    { folderPath: '/p', occurrence: iso(at(16, 8)), taskId: 'brief', trigger: 'schedule' },
  ]);
});

test('Run now executes without a scheduled occurrence, one at a time', async () => {
  let release;
  const { calls, scheduler } = harness({
    projects: [],
    execute: (request) => new Promise((resolve) => {
      calls.push(request);
      release = () => resolve({ agent: 'stashbase', sessionId: 'native-2', status: 'sent' });
    }),
  });
  const first = scheduler.runNow('/p', 'brief');
  assert.deepEqual(await scheduler.runNow('/p', 'brief'), { reason: 'This task is already running.', status: 'failed' });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.deepEqual(await first, { agent: 'stashbase', sessionId: 'native-2', status: 'sent' });
  assert.deepEqual(calls, [{ folderPath: '/p', taskId: 'brief', trigger: 'manual' }]);
});

test('pausing for an update or disposing blocks both scheduled and manual runs, and resumes after update cancel', async () => {
  let isPaused = true;
  const { calls, scheduler } = harness({ paused: () => isPaused });

  await scheduler.check();
  assert.equal(calls.length, 0);
  const manualBlocked = await scheduler.runNow('/p', 'brief');
  assert.equal(manualBlocked.status, 'failed');
  assert.match(manualBlocked.reason, /update/i);
  assert.equal(calls.length, 0);

  isPaused = false;
  await scheduler.check();
  assert.equal(calls.length, 1);

  scheduler.dispose();
  const afterDispose = await scheduler.runNow('/p', 'brief');
  assert.equal(afterDispose.status, 'failed');
  assert.equal(calls.length, 1);
});

test('a host that stops answering is reported once, then with its count when it answers again', async () => {
  const reports = [];
  const answers = [false, false, false, true, true, false, true];
  const scheduler = createScheduledTaskScheduler({
    server: {
      listProjects: async () => {
        if (!answers.shift()) throw new Error('The operation was aborted due to timeout');
        return [];
      },
      execute: async () => ({ status: 'failed', reason: 'unused' }),
    },
    onDiagnostic: (error, action, severity) => reports.push([error.message, action, severity]),
    setTimer: () => null,
    clearTimer: () => {},
  });
  for (let i = 0; i < 7; i += 1) await scheduler.check();
  assert.deepEqual(reports, [
    ['The operation was aborted due to timeout', 'list', undefined],
    ['Scheduled task checks failed 3 times in a row before the host answered.', 'list', 'warning'],
    ['The operation was aborted due to timeout', 'list', undefined],
  ]);
});

test('tracks active headless runs for sleep blocking across launch, completion, failure, and disposal', async () => {
  const states = [];
  let projectRuns = [];
  let failLists = false;
  const scheduler = createScheduledTaskScheduler({
    server: {
      listProjects: async () => {
        if (failLists) throw new Error('host unreachable');
        return [{
          folderPath: '/notes',
          tasks: [{
            agent: null,
            enabled: true,
            enabledAt: null,
            files: [],
            id: 'daily',
            lastDispatchedAt: null,
            lastOccurrence: null,
            name: 'Daily brief',
            problem: null,
            prompt: 'Summarize',
            runs: projectRuns,
            time: '23:59',
          }],
        }];
      },
      execute: async () => ({ agent: 'claude', sessionId: 'sess-1', status: 'sent' }),
    },
    onActiveChanged: (active) => states.push(active),
    now: () => new Date('2026-08-11T09:00:00'),
    setTimer: () => null,
    clearTimer: () => {},
  });

  const outcome = await scheduler.runNow('/notes', 'daily');
  assert.equal(outcome.status, 'sent');
  assert.deepEqual(states, [true]);

  projectRuns = [{
    agent: 'claude', finishedAt: null, missedCount: null, occurrence: null, reason: null,
    runId: 'run-1', sessionId: 'sess-1', startedAt: '2026-08-11T09:00:00.000Z',
    status: 'sent', summary: null, title: 'Daily brief', trigger: 'manual',
  }];
  await scheduler.check();
  assert.deepEqual(states, [true]);

  projectRuns = [{ ...projectRuns[0], status: 'completed', finishedAt: '2026-08-11T09:02:00.000Z' }];
  await scheduler.check();
  assert.deepEqual(states, [true, false]);

  // Repeated list failures clear a held blocker instead of leaking it on a dead server.
  await scheduler.runNow('/notes', 'daily');
  assert.deepEqual(states, [true, false, true]);
  failLists = true;
  await scheduler.check();
  assert.deepEqual(states, [true, false, true]);
  await scheduler.check();
  assert.deepEqual(states, [true, false, true, false]);

  // Disposal clears an active blocker immediately.
  failLists = false;
  await scheduler.runNow('/notes', 'daily');
  assert.deepEqual(states, [true, false, true, false, true]);
  scheduler.dispose();
  assert.deepEqual(states, [true, false, true, false, true, false]);
});

test('suspend pauses polling and resume delays checks past the wake settle window', async () => {
  let clock = 1_000;
  let scheduled = [];
  let listCalls = 0;
  const scheduler = createScheduledTaskScheduler({
    server: {
      listProjects: async () => { listCalls += 1; return []; },
      execute: async () => ({ status: 'failed', reason: 'unused' }),
    },
    monotonicNow: () => clock,
    resumeDelayMs: 8_000,
    setTimer: (callback, ms) => {
      const entry = { callback, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearTimer: (entry) => { if (entry) entry.cleared = true; },
  });

  scheduler.start();
  assert.equal(scheduled.length, 1);

  scheduler.suspend();
  assert.equal(scheduled[0].cleared, true);
  await scheduler.check();
  assert.equal(listCalls, 0, 'check is ignored while suspended');

  scheduler.resume();
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1].ms, 8_000);

  // An unlock-screen check arriving during the post-resume settle window waits for the delayed timer.
  clock += 1_000;
  await scheduler.check();
  assert.equal(listCalls, 0);

  // When the post-resume timer fires, the check runs normally.
  clock += 7_000;
  scheduled[1].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listCalls, 1);
  scheduler.dispose();
});

test('transient transport/timeout list errors retry once quietly before reporting application_error', async () => {
  const reports = [];
  const transientReset = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  });
  const transientTimeout = Object.assign(new Error('The operation was aborted due to timeout'), {
    name: 'TimeoutError',
  });
  const responses = [transientReset, [], transientTimeout, transientTimeout];
  const scheduler = createScheduledTaskScheduler({
    server: {
      listProjects: async () => {
        const next = responses.shift();
        if (next instanceof Error) throw next;
        return next;
      },
      execute: async () => ({ status: 'failed', reason: 'unused' }),
    },
    onDiagnostic: (error, action, severity) => reports.push([error.message, action, severity]),
    retryDelayMs: 0,
    setTimer: () => null,
    clearTimer: () => {},
  });

  // First check hits ECONNRESET, retries once, succeeds quietly with zero diagnostics.
  await scheduler.check();
  assert.deepEqual(reports, []);

  // Second check hits TimeoutError twice in a row and reports once.
  await scheduler.check();
  assert.deepEqual(reports, [['The operation was aborted due to timeout', 'list', undefined]]);
  scheduler.dispose();
});
