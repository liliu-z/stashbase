import assert from 'node:assert/strict';
import test from 'node:test';
import { classifySessionInfoCwd, sessionInfoMatchesCwd } from './agent.ts';
import { sessionInfoMatchesFolder } from './claude-history.ts';

test('empty external session paths are non-matches instead of path errors', () => {
  assert.doesNotThrow(() => sessionInfoMatchesCwd({ cwd: '' }, '/workspace'));
  assert.doesNotThrow(() => sessionInfoMatchesFolder({ cwd: '' }, '/workspace'));
  assert.equal(sessionInfoMatchesCwd({ cwd: '' }, '/workspace'), false);
  assert.equal(sessionInfoMatchesFolder({ cwd: '' }, '/workspace'), false);
});

test('classifySessionInfoCwd distinguishes match, mismatch, not-found, and unverifiable', () => {
  assert.equal(classifySessionInfoCwd(undefined, '/workspace'), 'not-found');
  assert.equal(classifySessionInfoCwd(null, '/workspace'), 'not-found');
  assert.equal(classifySessionInfoCwd({ cwd: '' }, '/workspace'), 'unverifiable');
  assert.equal(classifySessionInfoCwd({ cwd: '   ' }, '/workspace'), 'unverifiable');
  assert.equal(classifySessionInfoCwd({}, '/workspace'), 'unverifiable');
  assert.equal(classifySessionInfoCwd({ cwd: '/workspace' }, '/workspace'), 'match');
  assert.equal(classifySessionInfoCwd({ cwd: '/other-workspace' }, '/workspace'), 'mismatch');
});
