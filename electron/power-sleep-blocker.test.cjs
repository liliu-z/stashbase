const assert = require('node:assert/strict');
const test = require('node:test');
const { createPowerSleepBlocker } = require('./power-sleep-blocker.cjs');

function createFakePowerSaveBlocker() {
  let nextId = 1;
  const active = new Map();
  const starts = [];
  const stops = [];
  return {
    starts,
    stops,
    active,
    start(type) {
      const id = nextId++;
      active.set(id, type);
      starts.push([id, type]);
      return id;
    },
    stop(id) {
      stops.push(id);
      active.delete(id);
    },
    isStarted(id) {
      return active.has(id);
    },
  };
}

test('holds one prevent-app-suspension blocker across overlapping active sources and releases when all finish', () => {
  const native = createFakePowerSaveBlocker();
  const blocker = createPowerSleepBlocker({ powerSaveBlocker: native });

  assert.equal(blocker.isActive(), false);
  blocker.setActive('agent-sessions', true);
  assert.equal(blocker.isActive(), true);
  assert.deepEqual(native.starts, [[1, 'prevent-app-suspension']]);

  // Overlapping sources share the single blocker instead of stacking handles.
  blocker.setActive('scheduled-tasks', true);
  blocker.setActive('agent-sessions', true);
  assert.equal(native.starts.length, 1);

  // Ending one source keeps the blocker held while another source is still active.
  blocker.setActive('agent-sessions', false);
  assert.equal(blocker.isActive(), true);
  assert.deepEqual(native.stops, []);

  blocker.setActive('scheduled-tasks', false);
  assert.equal(blocker.isActive(), false);
  assert.deepEqual(native.stops, [1]);

  // A subsequent task acquires a fresh blocker cleanly.
  blocker.setActive('agent-sessions', true);
  assert.equal(blocker.isActive(), true);
  assert.deepEqual(native.starts, [[1, 'prevent-app-suspension'], [2, 'prevent-app-suspension']]);
});

test('dispose releases any held blocker and ignores subsequent activations', () => {
  const native = createFakePowerSaveBlocker();
  const blocker = createPowerSleepBlocker({ powerSaveBlocker: native });

  blocker.setActive('agent-sessions', true);
  blocker.dispose();
  assert.equal(blocker.isActive(), false);
  assert.deepEqual(native.stops, [1]);

  blocker.setActive('agent-sessions', true);
  assert.equal(blocker.isActive(), false);
  assert.equal(native.starts.length, 1);
});

test('reports native powerSaveBlocker errors without throwing', () => {
  const errors = [];
  const blocker = createPowerSleepBlocker({
    powerSaveBlocker: {
      start() { throw new Error('unsupported power API'); },
      stop() {},
      isStarted() { return false; },
    },
    report: (error) => errors.push(error.message),
  });

  blocker.setActive('agent-sessions', true);
  assert.equal(blocker.isActive(), false);
  assert.deepEqual(errors, ['unsupported power API']);
});
