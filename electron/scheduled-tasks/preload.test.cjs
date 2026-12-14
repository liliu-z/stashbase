'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createScheduledTasksPreload } = require('../../dist/electron/scheduled-tasks/preload.cjs');

test('scheduled tasks preload validates and forwards Run now requests', async () => {
  const invoked = [];
  const preload = createScheduledTasksPreload({
    async invoke(channel, payload) {
      invoked.push([channel, payload]);
      return { ok: true, outcome: { agent: 'claude', sessionId: 'native-1', status: 'sent' } };
    },
  });
  assert.equal(Object.isFrozen(preload), true);
  assert.deepEqual(await preload.runNow({ folderPath: '/projects/brief', taskId: 'brief' }), {
    ok: true,
    outcome: { agent: 'claude', sessionId: 'native-1', status: 'sent' },
  });
  assert.deepEqual(invoked, [['scheduled-tasks:run-now', { folderPath: '/projects/brief', taskId: 'brief' }]]);
  assert.equal((await preload.runNow({ folderPath: '', taskId: 'brief' })).ok, false);
});
