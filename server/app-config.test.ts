import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createUpdatePreferencesStore,
  formatConfigAccessErrorMessage,
  isTransientWindowsConfigLockError,
  normalizeUpdatePreferences,
  normalizeWorkspacePreferences,
  type AppConfigFile,
} from './app-config.ts';
import { isWindowsRenameLockError } from './atomic-write.ts';
import { filesystemPath } from './filesystem-path.ts';
import { runConfigMutationWithWindowsLockRetry } from './folder.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('hidden-files visibility is default-off and invalid stored state recovers to the safe view', () => {
  assert.deepEqual(normalizeWorkspacePreferences(undefined), { showHiddenFiles: false });
  assert.deepEqual(normalizeWorkspacePreferences(null), { showHiddenFiles: false });
  assert.deepEqual(normalizeWorkspacePreferences('yes'), { showHiddenFiles: false });
  assert.deepEqual(normalizeWorkspacePreferences({ showHiddenFiles: 'yes' }), { showHiddenFiles: false });
  assert.deepEqual(normalizeWorkspacePreferences({ showHiddenFiles: 1 }), { showHiddenFiles: false });
  assert.deepEqual(normalizeWorkspacePreferences({ showHiddenFiles: true }), { showHiddenFiles: true });
  assert.deepEqual(normalizeWorkspacePreferences({ showHiddenFiles: false }), { showHiddenFiles: false });
});

test('hidden-files visibility persists across fresh app-config processes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-workspace-preferences-'));
  const configDir = path.join(home, '.stashbase');
  const configPath = path.join(configDir, 'config.json');
  fs.mkdirSync(configDir);
  fs.writeFileSync(configPath, JSON.stringify({ appearance: { theme: 'dark' } }));
  try {
    const write = runConfigMutation(home, `
      config.setWorkspacePreferences({ showHiddenFiles: true });
    `);
    assert.equal(write.status, 0, write.stderr);
    const read = runConfigMutation(home, `
      process.stdout.write(JSON.stringify(config.getWorkspacePreferences()));
    `);
    assert.equal(read.status, 0, read.stderr);
    assert.deepEqual(JSON.parse(read.stdout), { showHiddenFiles: true });
    assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).appearance.theme, 'dark');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('desktop update checks are default-on and preserve unrelated config', () => {
  let config: AppConfigFile = { appearance: { readingFont: 'sans' } };
  const store = createUpdatePreferencesStore({
    read: () => structuredClone(config),
    write: (next) => { config = structuredClone(next); },
  });

  assert.deepEqual(store.get(), { autoCheck: true });
  assert.deepEqual(store.set({ autoCheck: false }), { autoCheck: false });
  assert.equal(config.appearance?.readingFont, 'sans');
  assert.deepEqual(store.get(), { autoCheck: false });
  assert.deepEqual(normalizeUpdatePreferences({ autoCheck: 'yes' }), {
    autoCheck: true,
  });
});

function runConfigWrite(home: string) {
  return spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        try {
          const { writeAppConfigStrict } = await import('./server/app-config.ts');
          writeAppConfigStrict({ embedder: { provider: 'openai', apiKey: 'test-key' } });
        } catch (error) {
          process.stderr.write(JSON.stringify({
            message: error instanceof Error ? error.message : String(error),
            code: error?.code,
            status: error?.status,
          }));
          process.exitCode = 17;
        }
      `,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
}

function runConfigMutation(home: string, statement: string) {
  return spawnSync(
    process.execPath,
    [
      '--no-warnings',
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        try {
          const config = await import('./server/app-config.ts');
          ${statement}
        } catch (error) {
          process.stderr.write(error instanceof Error ? error.message : String(error));
          process.exitCode = 17;
        }
      `,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, USERPROFILE: home },
    },
  );
}

test('retired folder metadata does not escape project APIs or survive a membership write', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-folder-metadata-test-'));
  const configDir = path.join(home, '.stashbase');
  const configPath = path.join(configDir, 'config.json');
  const member = path.join(home, 'member');
  const expectedMember = filesystemPath.absolute(member);
  const openedAt = '2026-08-17T00:00:00.000Z';
  fs.mkdirSync(configDir);
  fs.mkdirSync(member);
  fs.writeFileSync(configPath, JSON.stringify({
    recentFolders: [{
      path: member,
      openedAt,
      favorite: false,
      description: 'retired summary',
      descriptionSource: 'ai',
      descriptionUpdatedAt: openedAt,
    }],
  }));
  try {
    const result = runConfigMutation(home, `
      const assert = (await import('node:assert/strict')).default;
      const fs = (await import('node:fs')).default;
      const folder = await import('./server/folder.ts');
      const project = await import('./server/project-info.ts');
      assert.deepEqual(folder.getRecentFolders(), [{
        path: ${JSON.stringify(member)},
        openedAt: ${JSON.stringify(openedAt)},
      }]);
      assert.deepEqual(await folder.getRecentFoldersAsync(), [{
        path: ${JSON.stringify(member)},
        openedAt: ${JSON.stringify(openedAt)},
      }]);
      assert.deepEqual(Object.keys(project.getProjectInfo().folders[0]).sort(), ['name', 'path']);
      await folder.registerProjectFolderAsync(${JSON.stringify(member)});
      const persisted = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8')).recentFolders;
      assert.equal(persisted.length, 1);
      assert.deepEqual(Object.keys(persisted[0]).sort(), ['openedAt', 'path']);
      assert.equal(persisted[0].path, ${JSON.stringify(expectedMember)});
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('credential and preference mutations never overwrite malformed config through a fallback read', () => {
  const statements = [
    `config.setHostedAccountSession({ accessToken: 'access', sessionToken: 'refresh', expiresAt: 4102444800, userId: 'user', email: 'person@example.com' });`,
    `config.setWorkspacePreferences({ showHiddenFiles: true });`,
  ];
  for (const statement of statements) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-config-corrupt-test-'));
    const configDir = path.join(home, '.stashbase');
    const configPath = path.join(configDir, 'config.json');
    fs.mkdirSync(configDir);
    fs.writeFileSync(configPath, '{ malformed but user-owned config');
    try {
      const result = runConfigMutation(home, statement);
      assert.equal(result.status, 17);
      assert.match(result.stderr, /Could not read .*config\.json: invalid JSON/);
      assert.equal(fs.readFileSync(configPath, 'utf8'), '{ malformed but user-owned config');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('project membership mutations never overwrite malformed config through a fallback read', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-folder-config-corrupt-test-'));
  const configDir = path.join(home, '.stashbase');
  const configPath = path.join(configDir, 'config.json');
  const member = path.join(home, 'member');
  fs.mkdirSync(configDir);
  fs.mkdirSync(member);
  fs.writeFileSync(configPath, '{ malformed but user-owned config');
  try {
    const result = runConfigMutation(home, `
      const folder = await import('./server/folder.ts');
      await folder.openProjectFolder(${JSON.stringify(member)});
    `);
    assert.equal(result.status, 17);
    assert.match(result.stderr, /Could not read .*config\.json: invalid JSON/);
    assert.equal(fs.readFileSync(configPath, 'utf8'), '{ malformed but user-owned config');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an in-progress project removal blocks reopen and descendant registration', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-folder-removal-gate-'));
  const member = path.join(home, 'member');
  fs.mkdirSync(member);
  try {
    const result = runConfigMutation(home, `
      const assert = (await import('node:assert/strict')).default;
      const path = await import('node:path');
      const folder = await import('./server/folder.ts');
      await folder.registerProjectFolderAsync(${JSON.stringify(member)});
      const finish = await folder.beginProjectFolderRemovalAsync(${JSON.stringify(member)});
      try {
        await assert.rejects(() => folder.openProjectFolder(${JSON.stringify(member)}), (error) => error.code === 'FOLDER_REMOVING');
        await assert.rejects(
          folder.registerProjectFolderAsync(path.join(${JSON.stringify(member)}, 'async-child')),
          (error) => error.code === 'FOLDER_REMOVING',
        );
      } finally {
        finish();
      }
      await folder.openProjectFolder(${JSON.stringify(member)});
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('concurrent async registrations preserve membership and unrelated settings', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-folder-registration-race-'));
  const first = path.join(home, 'first');
  const second = path.join(home, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  try {
    const result = runConfigMutation(home, `
      const assert = (await import('node:assert/strict')).default;
      const folder = await import('./server/folder.ts');
      const { filesystemPath } = await import('./server/filesystem-path.ts');
      const registrations = Promise.all([
        folder.registerProjectFolderAsync(${JSON.stringify(first)}),
        folder.registerProjectFolderAsync(${JSON.stringify(second)}),
      ]);
      queueMicrotask(() => config.setAppearancePreferences({ readingFont: 'sans' }));
      await registrations;
      const saved = config.readAppConfigStrict();
      assert.equal(saved.appearance?.readingFont, 'sans');
      assert.deepEqual(
        new Set(saved.recentFolders?.map((entry) => entry.path)),
        new Set([
          filesystemPath.absolute(${JSON.stringify(first)}),
          filesystemPath.absolute(${JSON.stringify(second)}),
        ]),
      );
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('macOS config writes do not alter an ACL that blocks atomic temp files', {
  skip: process.platform !== 'darwin',
}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-config-acl-test-'));
  const configDir = path.join(home, '.stashbase');
  const deniedProbe = path.join(configDir, 'denied-probe');
  fs.mkdirSync(configDir);

  try {
    execFileSync('/bin/chmod', ['+a', `${os.userInfo().username} deny add_file,delete_child`, configDir]);
    assert.throws(
      () => fs.writeFileSync(deniedProbe, 'blocked'),
      (error: NodeJS.ErrnoException) => error.code === 'EACCES' || error.code === 'EPERM',
      'test ACL did not block file creation',
    );

    const result = runConfigWrite(home);
    assert.equal(result.status, 17);
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.code, 'CONFIG_NOT_WRITABLE');
    assert.equal(failure.status, 500);
    assert.match(failure.message, /cannot save settings/i);
    assert.match(failure.message, /~\/\.stashbase/);
    assert.doesNotMatch(failure.message, /config\.json\..*\.tmp/);
    assert.throws(
      () => fs.writeFileSync(deniedProbe, 'still blocked'),
      (error: NodeJS.ErrnoException) => error.code === 'EACCES' || error.code === 'EPERM',
      'StashBase must leave the user-managed ACL unchanged',
    );
  } finally {
    execFileSync('/bin/chmod', ['-RN', configDir]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('macOS config writes replace raw EPERM temp-file errors with an actionable diagnostic', {
  skip: process.platform !== 'darwin',
}, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-config-flags-test-'));
  const configDir = path.join(home, '.stashbase');
  fs.mkdirSync(configDir);

  try {
    execFileSync('/usr/bin/chflags', ['uchg', configDir]);
    const result = runConfigWrite(home);
    assert.equal(result.status, 17);
    const failure = JSON.parse(result.stderr);
    assert.equal(failure.code, 'CONFIG_NOT_WRITABLE');
    assert.equal(failure.status, 500);
    assert.match(failure.message, /cannot save settings/i);
    assert.match(failure.message, /~\/\.stashbase/);
    assert.doesNotMatch(failure.message, /config\.json\..*\.tmp/);
  } finally {
    execFileSync('/usr/bin/chflags', ['nouchg', configDir]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an old search-by-meaning key stays on disk and is never sent anywhere', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-retired-key-'));
  const folder = path.join(home, 'project');
  const configDir = path.join(home, '.stashbase');
  const configPath = path.join(configDir, 'config.json');
  fs.mkdirSync(folder);
  fs.mkdirSync(configDir);
  const embedder = { provider: 'openrouter', apiKey: 'sk-old-user-key', model: 'text-embedding-3-small' };
  const original = JSON.stringify({
    recentFolders: [{ path: folder, openedAt: '2026-01-01T00:00:00.000Z' }],
    embedder,
  }, null, 2);
  fs.writeFileSync(configPath, original);
  try {
    const result = runConfigMutation(home, `
      const assert = (await import('node:assert/strict')).default;
      const fs = await import('node:fs');
      const requests = [];
      globalThis.fetch = async (url) => { requests.push(String(url)); throw new Error('no network expected'); };
      fs.writeFileSync(${JSON.stringify(path.join(folder, 'a.md'))}, 'draft');
      const { syncFolderNow } = await import('./server/state.ts');
      assert.deepEqual(await syncFolderNow(${JSON.stringify(folder)}), { failed: [] });
      const { buildIndexStatus } = await import('./server/index-status.ts');
      const { indexStatusResponseSchema } = await import('./shared/protocols/http/index-status.ts');
      const status = indexStatusResponseSchema.parse(buildIndexStatus(${JSON.stringify(folder)}));
      assert.equal('semanticIndexing' in status, false);
      assert.equal(status.total, 1);
      assert.deepEqual(requests, []);

      // Reading never rewrites the file; a later save keeps the old block.
      assert.equal(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'), ${JSON.stringify(original)});
      config.setWorkspacePreferences({ showHiddenFiles: true });
      const saved = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
      assert.deepEqual(saved.embedder, ${JSON.stringify(embedder)});
      assert.equal(saved.workspace.showHiddenFiles, true);
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('Windows rename lock detection distinguishes transient rename locks from permission errors', () => {
  const renameEperm = Object.assign(new Error('EPERM'), { code: 'EPERM', syscall: 'rename' });
  const renameEbusy = Object.assign(new Error('EBUSY'), { code: 'EBUSY', syscall: 'rename' });
  const openEacces = Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: 'open' });
  const mkdirEperm = Object.assign(new Error('EPERM'), { code: 'EPERM', syscall: 'mkdir' });

  assert.equal(isWindowsRenameLockError(renameEperm, 'win32'), true);
  assert.equal(isWindowsRenameLockError(renameEbusy, 'win32'), true);
  assert.equal(isWindowsRenameLockError(openEacces, 'win32'), false);
  assert.equal(isWindowsRenameLockError(mkdirEperm, 'win32'), false);
  assert.equal(isWindowsRenameLockError(renameEperm, 'darwin'), false);
  assert.equal(isWindowsRenameLockError(renameEperm, 'linux'), false);

  const wrappedLock = Object.assign(new Error('locked', { cause: renameEperm }), { code: 'CONFIG_NOT_WRITABLE' });
  const wrappedPerm = Object.assign(new Error('denied', { cause: openEacces }), { code: 'CONFIG_NOT_WRITABLE' });
  assert.equal(isTransientWindowsConfigLockError(wrappedLock, 'win32'), true);
  assert.equal(isTransientWindowsConfigLockError(wrappedPerm, 'win32'), false);
  assert.equal(isTransientWindowsConfigLockError(wrappedLock, 'darwin'), false);
});

test('config access error messages show the Windows folder path and distinguish rename locks', () => {
  const winDir = 'C:\\Users\\alice\\.stashbase';
  const renameEperm = Object.assign(new Error('EPERM'), { code: 'EPERM', syscall: 'rename' });
  const openEacces = Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: 'open' });

  const lockMsg = formatConfigAccessErrorMessage(renameEperm, { configDir: winDir, platform: 'win32' });
  assert.match(lockMsg, /C:\\Users\\alice\\\.stashbase/);
  assert.doesNotMatch(lockMsg, /~\/\.stashbase/);
  assert.match(lockMsg, /temporarily in use/i);

  const permMsg = formatConfigAccessErrorMessage(openEacces, { configDir: winDir, platform: 'win32' });
  assert.match(permMsg, /C:\\Users\\alice\\\.stashbase/);
  assert.doesNotMatch(permMsg, /~\/\.stashbase/);
  assert.match(permMsg, /write access/i);

  const posixMsg = formatConfigAccessErrorMessage(renameEperm, { configDir: '/Users/alice/.stashbase', platform: 'darwin' });
  assert.match(posixMsg, /~\/\.stashbase/);
});

test('runConfigMutationWithWindowsLockRetry retries transient locks, preserves aborts, and fails fast on real errors', async () => {
  const lockErr = Object.assign(
    new Error('locked', { cause: Object.assign(new Error('EPERM'), { code: 'EPERM', syscall: 'rename' }) }),
    { code: 'CONFIG_NOT_WRITABLE' },
  );
  const permErr = Object.assign(
    new Error('denied', { cause: Object.assign(new Error('EACCES'), { code: 'EACCES', syscall: 'open' }) }),
    { code: 'CONFIG_NOT_WRITABLE' },
  );
  const isWinLock = (err: unknown) => isTransientWindowsConfigLockError(err, 'win32');

  // Recovers after transient rename locks, recording backoff delays.
  const slept: number[] = [];
  let attempts = 0;
  const result = await runConfigMutationWithWindowsLockRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw lockErr;
    return 'registered';
  }, {
    delaysMs: [500, 1000],
    isLockError: isWinLock,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(result, 'registered');
  assert.equal(attempts, 3);
  assert.deepEqual(slept, [500, 1000]);

  // Fails fast without sleeping on real directory permission errors.
  let permAttempts = 0;
  let permSlept = 0;
  await assert.rejects(
    () => runConfigMutationWithWindowsLockRetry(async () => {
      permAttempts += 1;
      throw permErr;
    }, {
      delaysMs: [500, 1000],
      isLockError: isWinLock,
      sleep: async () => { permSlept += 1; },
    }),
    (err) => err === permErr,
  );
  assert.equal(permAttempts, 1);
  assert.equal(permSlept, 0);

  // Exhausts retry budget and surfaces the original lock error.
  let exhaustedAttempts = 0;
  await assert.rejects(
    () => runConfigMutationWithWindowsLockRetry(async () => {
      exhaustedAttempts += 1;
      throw lockErr;
    }, {
      delaysMs: [10, 20],
      isLockError: isWinLock,
      sleep: async () => {},
    }),
    (err) => err === lockErr,
  );
  assert.equal(exhaustedAttempts, 3);

  // Stops immediately when AbortSignal fires during retry wait.
  const controller = new AbortController();
  let abortAttempts = 0;
  await assert.rejects(
    () => runConfigMutationWithWindowsLockRetry(async () => {
      abortAttempts += 1;
      if (abortAttempts === 1) {
        setTimeout(() => controller.abort(new Error('cancelled')), 5);
      }
      throw lockErr;
    }, {
      delaysMs: [5_000],
      isLockError: isWinLock,
      signal: controller.signal,
    }),
    /cancelled/,
  );
  assert.equal(abortAttempts, 1);
});
