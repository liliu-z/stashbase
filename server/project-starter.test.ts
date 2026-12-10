import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { filesystemPath } from './filesystem-path.ts';
import {
  createStarterProject,
  StarterProjectError,
  type StarterProjectDeps,
} from './project-starter.ts';

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-starter-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
}

function makeDeps(home: string, overrides: Partial<StarterProjectDeps> = {}): {
  deps: StarterProjectDeps;
  registered: string[];
  remembered: string[];
  synced: string[];
  treeChanges: number;
} {
  const state = {
    registered: [] as string[],
    remembered: [] as string[],
    synced: [] as string[],
    treeChanges: 0,
  };
  const deps: StarterProjectDeps = {
    assertAvailable: () => {},
    folderHome: () => home,
    noteTreeChanged: () => {
      state.treeChanges += 1;
    },
    register: (abs) => {
      state.registered.push(abs);
    },
    rememberLocation: (parent) => {
      state.remembered.push(parent);
    },
    syncFolder: async (abs) => {
      state.synced.push(abs);
    },
    ...overrides,
  };
  return { deps, ...state };
}

test('createStarterProject scaffolds a clean universal project and HTML guide', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const recorded = makeDeps(home);

    const result = await createStarterProject({ name: 'Client Research' }, recorded.deps);

    const expectedPath = filesystemPath.join(home, 'Client Research');
    assert.equal(result.path, expectedPath);
    assert.deepEqual(recorded.registered, [expectedPath]);
    assert.deepEqual(recorded.remembered, [filesystemPath.absolute(home)]);

    const entries = (await fs.readdir(expectedPath)).sort();
    assert.deepEqual(entries, ['AGENTS.md', 'CLAUDE.md', 'context', 'index.html', 'past-work', 'workflows']);
    assert.equal(entries.includes('inbox'), false);

    assert.equal(await fs.readFile(path.join(expectedPath, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    const agentsMd = await fs.readFile(path.join(expectedPath, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /workflows\/setup\.md/);
    assert.match(agentsMd, /past-work\//);

    const setupMd = await fs.readFile(path.join(expectedPath, 'workflows', 'setup.md'), 'utf8');
    assert.match(setupMd, /# Set Me Up/);

    const profileMd = await fs.readFile(path.join(expectedPath, 'context', 'profile.md'), 'utf8');
    assert.match(profileMd, /## Background/);
    assert.equal((await fs.stat(path.join(expectedPath, 'context', 'work'))).isDirectory(), true);
    assert.equal((await fs.stat(path.join(expectedPath, 'past-work'))).isDirectory(), true);

    const html = await fs.readFile(path.join(expectedPath, 'index.html'), 'utf8');
    assert.match(html, /<title>Client Research — Project Guide<\/title>/);
    assert.match(html, /href="AGENTS\.md"/);
    assert.match(html, /href="workflows\/setup\.md"/);
    assert.match(html, /href="context\/profile\.md"/);
  });
});

test('createStarterProject refuses existing destinations without modifying them', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const existing = path.join(home, 'Existing');
    await fs.mkdir(existing, { recursive: true });
    await fs.writeFile(path.join(existing, 'keep.md'), 'original', 'utf8');

    const { deps } = makeDeps(home);
    await assert.rejects(
      () => createStarterProject({ location: home, name: 'Existing' }, deps),
      (err: unknown) => {
        assert.ok(err instanceof StarterProjectError);
        assert.equal(err.code, 'DESTINATION_EXISTS');
        assert.equal(err.status, 409);
        assert.deepEqual(err.destination, {
          directory: true,
          path: filesystemPath.absolute(existing),
        });
        return true;
      },
    );

    assert.equal(await fs.readFile(path.join(existing, 'keep.md'), 'utf8'), 'original');
    assert.equal(
      await fs.access(path.join(existing, 'AGENTS.md')).then(() => true, () => false),
      false,
    );
  });
});

test('createStarterProject escapes HTML in project names and rolls back on registration failure', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const { deps: okDeps } = makeDeps(home);
    const created = await createStarterProject({ name: 'R&D Notes' }, okDeps);
    const html = await fs.readFile(path.join(created.path, 'index.html'), 'utf8');
    assert.match(html, /R&amp;D Notes/);

    const { deps: failDeps } = makeDeps(home, {
      register: async () => {
        throw new Error('config unavailable');
      },
    });
    await assert.rejects(
      () => createStarterProject({ name: 'Rollback Me' }, failDeps),
      /config unavailable/,
    );
    assert.equal(
      await fs.access(path.join(home, 'Rollback Me')).then(() => true, () => false),
      false,
    );
  });
});

test('createStarterProject rejects invalid folder names and missing locations', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const { deps } = makeDeps(home);

    await assert.rejects(
      () => createStarterProject({ name: '../escape' }, deps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'INVALID_FOLDER_NAME',
    );
    await assert.rejects(
      () => createStarterProject({ location: path.join(root, 'missing'), name: 'Valid' }, deps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'INVALID_LOCATION',
    );
  });
});
