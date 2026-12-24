import assert from 'node:assert/strict';
import test from 'node:test';

import {
  classifyChangedPaths,
  isVersionOnlyPackageJsonChange,
} from './ci-change-scope.mjs';

test('version-only release bump skips speech-native and heavy renderer audit', () => {
  const before = JSON.stringify({ name: 'stashbase', version: '2.22.20', scripts: { check: 'x' } });
  const after = JSON.stringify({ name: 'stashbase', version: '2.22.21', scripts: { check: 'x' } });
  assert.equal(isVersionOnlyPackageJsonChange(before, after), true);
  assert.deepEqual(
    classifyChangedPaths(['package.json'], { packageJsonVersionOnly: true }),
    { speech: false, renderer: false },
  );
});

test('non-version package.json changes trigger both speech and renderer scopes', () => {
  const before = JSON.stringify({ name: 'stashbase', version: '2.22.20', dependencies: { a: '1' } });
  const after = JSON.stringify({ name: 'stashbase', version: '2.22.20', dependencies: { a: '2' } });
  assert.equal(isVersionOnlyPackageJsonChange(before, after), false);
  assert.deepEqual(
    classifyChangedPaths(['package.json'], { packageJsonVersionOnly: false }),
    { speech: true, renderer: true },
  );
});

test('server-only changes skip speech-native and heavy renderer audit', () => {
  assert.deepEqual(
    classifyChangedPaths(['server/routes/files.ts', 'server/routes/files.test.ts']),
    { speech: false, renderer: false },
  );
});

test('renderer and shared changes trigger renderer audit but not speech-native', () => {
  assert.deepEqual(
    classifyChangedPaths(['renderer/src/app/shell.tsx']),
    { speech: false, renderer: true },
  );
  assert.deepEqual(
    classifyChangedPaths(['shared/file-formats.ts']),
    { speech: false, renderer: true },
  );
});

test('speech and native transcription changes trigger speech-native', () => {
  assert.deepEqual(
    classifyChangedPaths(['server/speech/model-manifest.ts']),
    { speech: true, renderer: false },
  );
  assert.deepEqual(
    classifyChangedPaths(['native/transcription/CMakeLists.txt']),
    { speech: true, renderer: false },
  );
  assert.deepEqual(
    classifyChangedPaths(['electron/speech/ipc.ts']),
    { speech: true, renderer: false },
  );
});

test('lockfile, ci workflow, or empty change list fail safe to running everything', () => {
  assert.deepEqual(classifyChangedPaths(['pnpm-lock.yaml']), { speech: true, renderer: true });
  assert.deepEqual(classifyChangedPaths(['.github/workflows/ci.yml']), { speech: true, renderer: true });
  assert.deepEqual(classifyChangedPaths([]), { speech: true, renderer: true });
});
