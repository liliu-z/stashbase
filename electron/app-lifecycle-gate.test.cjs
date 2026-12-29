'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { createAppLifecycleGate } = require('./app-lifecycle-gate.cjs');

test('AppLifecycleGate exposes clean running state by default', () => {
  const gate = createAppLifecycleGate();
  assert.equal(gate.isQuitRequested(), false);
  assert.equal(gate.isQuitting(), false);
  assert.equal(gate.isClosing(), false);
  assert.equal(gate.isUpdating(), false);
  assert.equal(gate.canCreateWindow(), true);
  assert.equal(gate.canRememberOpenProjects(), true);
  assert.equal(gate.isUnexpectedServerExit(), true);
  assert.equal(gate.scheduledDispatchBlockReason(), null);
  assert.equal(gate.isSchedulerPaused(), false);
});

test('AppLifecycleGate pauses windows, project memory, and scheduled runs during update barrier and restores on cancel', () => {
  let updating = false;
  const gate = createAppLifecycleGate({ isUpdateActive: () => updating });

  updating = true;
  assert.equal(gate.isUpdating(), true);
  assert.equal(gate.canCreateWindow(), false);
  assert.equal(gate.canRememberOpenProjects(), false);
  assert.equal(gate.isSchedulerPaused(), true);
  assert.match(gate.scheduledDispatchBlockReason() ?? '', /update/i);

  updating = false;
  assert.equal(gate.canCreateWindow(), true);
  assert.equal(gate.canRememberOpenProjects(), true);
  assert.equal(gate.isSchedulerPaused(), false);
  assert.equal(gate.scheduledDispatchBlockReason(), null);
});

test('AppLifecycleGate handles quit request, close-blocked cancellation, and one-shot quitting transition', () => {
  const gate = createAppLifecycleGate();

  gate.requestQuit();
  assert.equal(gate.isQuitRequested(), true);
  assert.equal(gate.isClosing(), true);
  assert.equal(gate.canRememberOpenProjects(), false);
  assert.equal(gate.isUnexpectedServerExit(), false);
  assert.equal(gate.isSchedulerPaused(), true);
  assert.match(gate.scheduledDispatchBlockReason() ?? '', /closing/i);

  // A refused save clears quitRequested so normal operation resumes.
  gate.clearQuitRequest();
  assert.equal(gate.isQuitRequested(), false);
  assert.equal(gate.isClosing(), false);
  assert.equal(gate.canRememberOpenProjects(), true);
  assert.equal(gate.isUnexpectedServerExit(), true);
  assert.equal(gate.isSchedulerPaused(), false);

  // beginQuitting is idempotent/one-shot and blocks further scheduled work.
  assert.equal(gate.beginQuitting(), true);
  assert.equal(gate.beginQuitting(), false);
  assert.equal(gate.isQuitting(), true);
  assert.equal(gate.isClosing(), true);
  assert.equal(gate.isUnexpectedServerExit(), false);
  assert.equal(gate.isSchedulerPaused(), true);
});
