import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { filesystemPath } from './filesystem-path.ts';
import { stageBaseTemplateFromLocalDir, stageModuleFromLocalDir } from './module-archive.ts';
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
    acquireBaseTemplate: async () => null,
    acquireModules: async () => [],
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

test('createStarterProject scaffolds a minimal universal project with README.md when no modules are chosen', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const recorded = makeDeps(home);

    const result = await createStarterProject({ name: 'Client Research' }, recorded.deps);

    const expectedPath = filesystemPath.join(home, 'Client Research');
    assert.equal(result.path, expectedPath);
    assert.deepEqual(result.modules, []);
    assert.deepEqual(recorded.registered, [expectedPath]);
    assert.deepEqual(recorded.remembered, [filesystemPath.absolute(home)]);

    const entries = (await fs.readdir(expectedPath)).sort();
    assert.deepEqual(entries, ['AGENTS.md', 'CLAUDE.md', 'README.md', 'context', 'workflows']);
    assert.equal(entries.includes('index.html'), false);
    assert.equal(entries.includes('past-work'), false);

    assert.equal(await fs.readFile(path.join(expectedPath, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    const agentsMd = await fs.readFile(path.join(expectedPath, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /workflows\/setup\.md/);
    assert.doesNotMatch(agentsMd, /past-work/);
    assert.doesNotMatch(agentsMd, /## Modules/);

    const setupMd = await fs.readFile(path.join(expectedPath, 'workflows', 'setup.md'), 'utf8');
    assert.match(setupMd, /# Set Me Up/);
    assert.doesNotMatch(setupMd, /past-work/);
    assert.doesNotMatch(setupMd, /Set up installed modules/);

    const profileMd = await fs.readFile(path.join(expectedPath, 'context', 'profile.md'), 'utf8');
    assert.match(profileMd, /## Background/);
    assert.equal((await fs.stat(path.join(expectedPath, 'context', 'work'))).isDirectory(), true);

    const readmeMd = await fs.readFile(path.join(expectedPath, 'README.md'), 'utf8');
    assert.match(readmeMd, /^# Client Research/m);
    assert.match(readmeMd, /\[AGENTS\.md\]\(AGENTS\.md\)/);
    assert.match(readmeMd, /\[workflows\/setup\.md\]\(workflows\/setup\.md\)/);
    assert.match(readmeMd, /\[context\/profile\.md\]\(context\/profile\.md\)/);
    assert.doesNotMatch(readmeMd, /Modules in this project/);
  });
});

test('createStarterProject assembles linkedin-posts at root with unified README.md and @-linked AGENTS.md', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const repoModules = path.resolve('modules');
    const recorded = makeDeps(home, {
      acquireModules: async (ids, stagingRoot, signal) =>
        Promise.all(
          ids.map((id, i) =>
            stageModuleFromLocalDir(path.join(repoModules, id), id, path.join(stagingRoot, `${i}-${id}`), signal),
          ),
        ),
    });

    const result = await createStarterProject(
      { name: 'Creator Workspace', modules: ['linkedin-posts', 'linkedin-posts'] },
      recorded.deps,
    );

    assert.deepEqual(result.modules, ['linkedin-posts']);
    const rootEntries = (await fs.readdir(result.path)).sort();
    assert.deepEqual(rootEntries, [
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'linkedin-posts',
      'workflows',
    ]);

    // Packaging-only files never leak into the user's project.
    const moduleEntries = (await fs.readdir(path.join(result.path, 'linkedin-posts'))).sort();
    assert.equal(moduleEntries.includes('module.json'), false);
    assert.equal(moduleEntries.some((name) => /^cover\./i.test(name)), false);
    assert.equal(moduleEntries.includes('index.html'), false);
    assert.equal(moduleEntries.includes('AGENTS.md'), true);

    // Root AGENTS.md links @linkedin-posts/AGENTS.md cleanly.
    const agentsMd = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /## Modules/);
    assert.match(agentsMd, /@linkedin-posts\/AGENTS\.md/);

    // Root setup.md chains linkedin-posts/workflows/setup.md.
    const setupMd = await fs.readFile(path.join(result.path, 'workflows', 'setup.md'), 'utf8');
    assert.match(setupMd, /## Set up installed modules/);
    assert.match(setupMd, /\.\.\/linkedin-posts\/workflows\/setup\.md/);

    // Unified Project Guide lives at root README.md and lists the module.
    const readmeMd = await fs.readFile(path.join(result.path, 'README.md'), 'utf8');
    assert.match(readmeMd, /^# Creator Workspace/m);
    assert.match(readmeMd, /## Modules in this project/);
    assert.match(readmeMd, /\[linkedin-posts\/AGENTS\.md\]\(linkedin-posts\/AGENTS\.md\)/);
    assert.match(readmeMd, /What should I post\?/);
  });
});

test('createStarterProject merges schedules from multiple modules and rejects colliding module folders', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const makeFakeModule = async (stagingRoot: string, id: string, dir: string, withSchedule = false) => {
      const stagedDir = path.join(stagingRoot, id);
      await fs.mkdir(path.join(stagedDir, 'workflows'), { recursive: true });
      await fs.writeFile(path.join(stagedDir, 'AGENTS.md'), `# ${id}\n`, 'utf8');
      await fs.writeFile(path.join(stagedDir, 'workflows', 'daily.md'), '# Daily\n', 'utf8');
      return {
        stagedDir,
        manifest: {
          id,
          name: `Module ${id}`,
          category: 'research',
          description: `Description for ${id}`,
          about: `About ${id}`,
          dir,
          ...(withSchedule
            ? {
                schedules: [
                  {
                    id: 'digest',
                    name: 'Daily Digest',
                    time: '08:30',
                    prompt: 'Run daily digest.',
                    files: ['workflows/daily.md'],
                  },
                ],
              }
            : {}),
        },
      };
    };

    const { deps: multiDeps } = makeDeps(home, {
      acquireModules: async (_ids, stagingRoot) => [
        await makeFakeModule(stagingRoot, 'mod-a', 'alpha', true),
        await makeFakeModule(stagingRoot, 'mod-b', 'beta', false),
      ],
    });
    const created = await createStarterProject({ name: 'Multi', modules: ['mod-a', 'mod-b'] }, multiDeps);
    const agents = await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8');
    assert.match(agents, /@alpha\/AGENTS\.md/);
    assert.match(agents, /@beta\/AGENTS\.md/);

    const schedulesRaw = JSON.parse(await fs.readFile(path.join(created.path, '.schedules.json'), 'utf8')) as {
      tasks: Array<{ id: string; files?: string[] }>;
    };
    assert.deepEqual(schedulesRaw.tasks, [
      {
        id: 'mod-a-digest',
        name: 'Daily Digest',
        time: '08:30',
        prompt: 'Run daily digest.',
        files: ['alpha/workflows/daily.md'],
      },
    ]);

    // Colliding dir names fail closed before creating the project folder.
    const { deps: conflictDeps } = makeDeps(home, {
      acquireModules: async (_ids, stagingRoot) => [
        await makeFakeModule(stagingRoot, 'mod-a', 'shared-dir'),
        await makeFakeModule(stagingRoot, 'mod-b', 'shared-dir'),
      ],
    });
    await assert.rejects(
      () => createStarterProject({ name: 'ShouldNotExist', modules: ['mod-a', 'mod-b'] }, conflictDeps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'MODULE_CONFLICT',
    );
    assert.equal(
      await fs.access(path.join(home, 'ShouldNotExist')).then(() => true, () => false),
      false,
    );
  });
});

test('createStarterProject uses modules/_base when available and strips base.json', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const repoModules = path.resolve('modules');
    const recorded = makeDeps(home, {
      acquireBaseTemplate: (stagingRoot, signal) =>
        stageBaseTemplateFromLocalDir(path.join(repoModules, '_base'), path.join(stagingRoot, '_base'), signal),
      acquireModules: async (ids, stagingRoot, signal) =>
        Promise.all(
          ids.map((id, i) =>
            stageModuleFromLocalDir(path.join(repoModules, id), id, path.join(stagingRoot, `${i}-${id}`), signal),
          ),
        ),
    });

    const result = await createStarterProject(
      { name: 'Remote Base Project', modules: ['linkedin-posts'] },
      recorded.deps,
    );
    const rootEntries = (await fs.readdir(result.path)).sort();
    assert.deepEqual(rootEntries, [
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'linkedin-posts',
      'workflows',
    ]);
    assert.equal(rootEntries.includes('base.json'), false);
    assert.equal((await fs.stat(path.join(result.path, 'context', 'work'))).isDirectory(), true);

    const agents = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agents, /\*\*Remote Base Project\*\*/);
    assert.match(agents, /@linkedin-posts\/AGENTS\.md/);
    assert.doesNotMatch(agents, /\{\{/);

    const readme = await fs.readFile(path.join(result.path, 'README.md'), 'utf8');
    assert.match(readme, /^# Remote Base Project/m);
    assert.match(readme, /## Modules in this project/);
    assert.doesNotMatch(readme, /\{\{/);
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

test('createStarterProject rolls back cleanly on registration failure', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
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
