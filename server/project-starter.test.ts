import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { filesystemPath } from './filesystem-path.ts';
import {
  ModuleAcquisitionError,
  stageBaseTemplateFromLocalDir,
  stageModuleFromArchiveUrl,
  stageModuleFromLocalDir,
} from './module-archive.ts';
import { readProjectShortcuts } from './prompt-shortcuts.ts';
import {
  AddProjectModuleError,
  addModuleToProject,
  createStarterProject,
  StarterProjectError,
  type AddProjectModuleDeps,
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

test('createStarterProject scaffolds a minimal project with starter AGENTS.md when no modules are chosen', async () => {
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
    assert.deepEqual(entries, ['AGENTS.md']);
    assert.equal(entries.includes('index.html'), false);
    assert.equal(entries.includes('past-work'), false);

    const agentsMd = await fs.readFile(path.join(expectedPath, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /^# Client Research/m);
    assert.match(agentsMd, /Not set up yet/i);
    assert.match(agentsMd, /## Role/);
    assert.match(agentsMd, /## Context/);
    assert.match(agentsMd, /## How we work/);
    assert.match(agentsMd, /### Workflows/);
    assert.match(agentsMd, /### Maintaining this project/);
    assert.doesNotMatch(agentsMd, /workflows\/setup\.md/);
    assert.doesNotMatch(agentsMd, /## Modules/);
  });
});

test('createStarterProject places linkedin-ghostwriter in a self-contained folder without modifying root docs', async () => {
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
      { name: 'Creator Workspace', modules: ['linkedin-ghostwriter', 'linkedin-ghostwriter'] },
      recorded.deps,
    );

    assert.deepEqual(result.modules, ['linkedin-ghostwriter']);
    // Module shortcuts live inside the module folder; no root .shortcuts.json is created.
    assert.equal(
      await fs.access(path.join(result.path, '.shortcuts.json')).then(() => true, () => false),
      false,
    );
    const modShortcuts = JSON.parse(
      await fs.readFile(path.join(result.path, 'linkedin-ghostwriter', '.shortcuts.json'), 'utf8'),
    );
    assert.deepEqual(modShortcuts.shortcuts, [
      {
        id: 'draft-post',
        label: 'Draft a post',
        prompt: 'Draft a LinkedIn post about ',
      },
    ]);
    // Reading project shortcuts surfaces module shortcuts directly.
    const merged = await readProjectShortcuts(result.path);
    assert.deepEqual(
      merged.shortcuts.map((item) => item.id),
      ['draft-post'],
    );
    const rootEntries = (await fs.readdir(result.path)).sort();
    assert.deepEqual(rootEntries, [
      'AGENTS.md',
      'linkedin-ghostwriter',
    ]);

    // Packaging-only files never leak into the user's project.
    const moduleEntries = (await fs.readdir(path.join(result.path, 'linkedin-ghostwriter'))).sort();
    assert.equal(moduleEntries.includes('module.json'), false);
    assert.equal(moduleEntries.some((name) => /^cover\./i.test(name)), false);
    assert.equal(moduleEntries.includes('index.html'), false);
    assert.equal(moduleEntries.includes('AGENTS.md'), true);
    assert.equal(moduleEntries.includes('.shortcuts.json'), true);

    // Root AGENTS.md stays free of module-specific links so deleting the folder leaves no residue.
    const agentsMd = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /^# Creator Workspace/m);
    assert.doesNotMatch(agentsMd, /@linkedin-ghostwriter\/AGENTS\.md/);
  });
});

test('createStarterProject keeps module shortcuts self-contained, writes schedules, and rejects colliding module folders', async (t) => {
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
          quickPrompts: ['Try this', `${'a'.repeat(79)}🚀 full prompt`],
          ...(withSchedule
            ? {
                shortcuts: [{ label: 'Try this', prompt: 'Explicit' }],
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
    assert.doesNotMatch(agents, /@alpha\/AGENTS\.md|@beta\/AGENTS\.md/);

    assert.equal(
      await fs.access(path.join(created.path, '.shortcuts.json')).then(() => true, () => false),
      false,
    );

    const betaShortcuts = JSON.parse(
      await fs.readFile(path.join(created.path, 'beta', '.shortcuts.json'), 'utf8'),
    ) as { shortcuts: Array<{ id: string; label: string; prompt?: string }> };
    assert.doesNotMatch(betaShortcuts.shortcuts[1]?.label ?? '', /[\uD800-\uDFFF]/);

    const merged = await readProjectShortcuts(created.path);
    assert.deepEqual(
      merged.shortcuts.map((item) => ({
        id: item.id,
        label: item.label,
        prompt: item.prompt,
      })),
      [
        { id: 'try-this', label: 'Try this', prompt: 'Explicit' },
        { id: 'try-this-2', label: 'Try this', prompt: 'Try this' },
        {
          id: 'a'.repeat(48),
          label: 'a'.repeat(79),
          prompt: `${'a'.repeat(79)}🚀 full prompt`,
        },
      ],
    );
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

    // A sync service creates the module shortcut file after the directory is
    // published but immediately before the starter's exclusive write.
    const race = path.join(home, 'Race', 'alpha', '.shortcuts.json');
    const write = fs.writeFile;
    const hook = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof write>) => {
      if (path.resolve(String(args[0])) === race) await write(race, 'external', { flag: 'wx' });
      return write(...args);
    });
    await assert.rejects(
      () => createStarterProject({ name: 'Race', modules: ['mod-a', 'mod-b'] }, multiDeps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'CREATE_INCOMPLETE',
    );
    hook.mock.restore();
    assert.equal(await fs.readFile(race, 'utf8'), 'external');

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
      { name: 'Remote Base Project', modules: ['linkedin-ghostwriter'] },
      recorded.deps,
    );
    const rootEntries = (await fs.readdir(result.path)).sort();
    assert.deepEqual(rootEntries, [
      'AGENTS.md',
      'linkedin-ghostwriter',
    ]);
    assert.equal(rootEntries.includes('base.json'), false);

    const agents = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agents, /^# Remote Base Project/m);
    assert.match(agents, /Not set up yet/i);
    assert.doesNotMatch(agents, /@linkedin-ghostwriter\/AGENTS\.md/);
    assert.doesNotMatch(agents, /\{\{/);

    // Offline fallback produces the exact same AGENTS.md as modules/_base/AGENTS.md.
    const offlineResult = await createStarterProject({ name: 'Offline Base Project' }, makeDeps(home).deps);
    const offlineAgents = await fs.readFile(path.join(offlineResult.path, 'AGENTS.md'), 'utf8');
    assert.equal(offlineAgents.replace('Offline Base Project', 'Remote Base Project'), agents);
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
    const rootCause = Object.assign(new Error('config unavailable'), { code: 'CONFIG_NOT_WRITABLE' });
    const { deps: failDeps } = makeDeps(home, {
      register: async () => {
        throw rootCause;
      },
    });
    await assert.rejects(
      () => createStarterProject({ name: 'Rollback Me' }, failDeps),
      (err: unknown) => err instanceof Error && /config unavailable/.test(err.message) && err.cause === rootCause,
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

test('createStarterProject preserves concurrent additions, in-place edits, and replacements on registration failure', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const target = path.join(home, 'Sync Race');
    const { deps } = makeDeps(home, {
      acquireModules: async (_ids, stagingRoot) => {
        const stagedDir = path.join(stagingRoot, 'alpha');
        await fs.mkdir(stagedDir, { recursive: true });
        await fs.writeFile(path.join(stagedDir, 'AGENTS.md'), '# Alpha\n', 'utf8');
        await fs.writeFile(path.join(stagedDir, 'guide.md'), '# Guide\n', 'utf8');
        return [
          {
            stagedDir,
            manifest: {
              id: 'alpha',
              name: 'Alpha',
              category: 'writing',
              description: 'Alpha module',
              about: 'Alpha module',
              dir: 'alpha',
            },
          },
        ];
      },
      register: async (createdPath) => {
        await fs.writeFile(path.join(createdPath, 'mine.md'), 'from sync drive', 'utf8');
        await fs.appendFile(path.join(createdPath, 'AGENTS.md'), '\nuser edit\n', 'utf8');
        // Replace alpha/AGENTS.md with a brand-new inode of identical content.
        const modAgents = path.join(createdPath, 'alpha', 'AGENTS.md');
        const original = await fs.readFile(modAgents, 'utf8');
        await fs.unlink(modAgents);
        await fs.writeFile(modAgents, original, 'utf8');
        throw new Error('register failed');
      },
    });

    await assert.rejects(
      () => createStarterProject({ name: 'Sync Race', modules: ['alpha'] }, deps),
      (err: unknown) => {
        assert.ok(err instanceof StarterProjectError);
        assert.equal(err.code, 'CREATE_INCOMPLETE');
        assert.equal(err.retainedPath, filesystemPath.absolute(target));
        return true;
      },
    );

    assert.equal(await fs.readFile(path.join(target, 'mine.md'), 'utf8'), 'from sync drive');
    assert.match(await fs.readFile(path.join(target, 'AGENTS.md'), 'utf8'), /user edit/);
    assert.equal(await fs.access(path.join(target, 'alpha', 'AGENTS.md')).then(() => true, () => false), true);
    // Untouched starter files were cleanly rolled back.
    assert.equal(await fs.access(path.join(target, 'alpha', 'guide.md')).then(() => true, () => false), false);
  });
});

test('createStarterProject preserves a directory replaced before registration failure', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const target = path.join(home, 'Replaced Dir');
    const { deps } = makeDeps(home, {
      register: async (createdPath) => {
        const aside = `${createdPath}-old`;
        await fs.rename(createdPath, aside);
        await fs.mkdir(createdPath);
        await fs.writeFile(path.join(createdPath, 'external.txt'), 'keep me', 'utf8');
        await fs.rm(aside, { force: true, recursive: true });
        throw new Error('register failed');
      },
    });

    await assert.rejects(
      () => createStarterProject({ name: 'Replaced Dir' }, deps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'CREATE_INCOMPLETE' && err.retainedPath === filesystemPath.absolute(target),
    );
    assert.equal(await fs.readFile(path.join(target, 'external.txt'), 'utf8'), 'keep me');
  });
});

test('createStarterProject rolls back cleanly when cancelled before registration', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const controller = new AbortController();
    const { deps } = makeDeps(home, {
      acquireBaseTemplate: async () => {
        controller.abort();
        return null;
      },
    });
    await assert.rejects(
      () => createStarterProject({ name: 'Cancel Me', signal: controller.signal }, deps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'CREATE_CANCELLED',
    );
    assert.equal(await fs.access(path.join(home, 'Cancel Me')).then(() => true, () => false), false);
  });
});

test('createStarterProject aborts sibling template fetch and awaits it before removing stagingRoot', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    let baseAborted = false;
    let stagingExistsWhenBaseFinished = false;
    let releaseBase!: () => void;
    let baseSettled = false;

    const { deps } = makeDeps(home, {
      acquireBaseTemplate: async (stagingRoot, signal) => {
        signal.addEventListener('abort', () => {
          baseAborted = true;
        });
        await new Promise<void>((resolve) => {
          releaseBase = resolve;
          setTimeout(resolve, 25);
        });
        stagingExistsWhenBaseFinished = await fs.access(stagingRoot).then(() => true, () => false);
        baseSettled = true;
        return null;
      },
      acquireModules: async () => {
        throw new Error('module fetch failed immediately');
      },
    });

    await assert.rejects(
      () => createStarterProject({ name: 'Abort Sibling', modules: ['linkedin-posts'] }, deps),
      (err: unknown) => err instanceof StarterProjectError && err.code === 'MODULE_DOWNLOAD_FAILED',
    );
    releaseBase?.();
    assert.equal(baseAborted, true, 'sibling fetch receives batch abort');
    assert.equal(baseSettled, true, 'createStarterProject waits for sibling fetch to finish');
    assert.equal(stagingExistsWhenBaseFinished, true, 'stagingRoot stays alive until sibling finishes');
  });
});

test('stageModuleFromArchiveUrl drains pending writes cleanly when archive stream fails mid-extraction', async () => {
  const { gzipSync } = await import('node:zlib');
  const { Header } = await import('tar');

  function makeTarGz(entries: Array<{ name: string; content: string }>): Buffer {
    const blocks: Buffer[] = [];
    for (const item of entries) {
      const data = Buffer.from(item.content, 'utf8');
      const header = new Header({ path: item.name, type: 'File', size: data.length, mode: 0o644 });
      header.encode();
      blocks.push(header.block!);
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
  }

  await withTempDir(async (root) => {
    const staging = path.join(root, 'staging');
    await fs.mkdir(staging, { recursive: true });

    const fullArchive = makeTarGz([
      { name: 'README.md', content: 'hello\n' },
      { name: 'body.md', content: 'x'.repeat(2048) },
    ]);
    // Truncate inside the gzip stream so extraction fails mid-entry.
    const truncatedArchive = fullArchive.subarray(0, Math.floor(fullArchive.length * 0.55));

    const fetchImpl: typeof fetch = async () => new Response(new Uint8Array(truncatedArchive), { status: 200 });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        () => stageModuleFromArchiveUrl(
          'https://assets.stashbase.ai/modules/linkedin-posts.tar.gz',
          'linkedin-posts',
          path.join(staging, '0-linkedin-posts'),
          new AbortController().signal,
          fetchImpl,
        ),
        (err: unknown) => err instanceof ModuleAcquisitionError && err.code === 'MODULE_DOWNLOAD_FAILED',
      );
      await fs.rm(staging, { recursive: true, force: true });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(await fs.access(staging).then(() => true, () => false), false, 'no late writes recreate staging');
      assert.deepEqual(unhandled, [], 'no unhandled rejections from aborted stream writes');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

test('addModuleToProject adds self-contained module folders sequentially without modifying root docs', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const repoModules = path.resolve('modules');
    const recorded = makeDeps(home);
    const created = await createStarterProject({ name: 'My Workspace' }, recorded.deps);
    const agentsBefore = await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8');

    const synced: string[] = [];
    let treeChanges = 0;
    const addDeps: AddProjectModuleDeps = {
      acquireModules: async (ids, stagingRoot, signal) =>
        Promise.all(
          ids.map((id, i) =>
            stageModuleFromLocalDir(path.join(repoModules, id), id, path.join(stagingRoot, `${i}-${id}`), signal),
          ),
        ),
      noteTreeChanged: () => { treeChanges += 1; },
      syncFolder: async (abs) => { synced.push(abs); },
    };

    const first = await addModuleToProject(
      { folderPath: created.path, moduleId: 'linkedin-ghostwriter' },
      addDeps,
    );
    assert.equal(first.dir, 'linkedin-ghostwriter');
    assert.equal(first.moduleId, 'linkedin-ghostwriter');
    assert.deepEqual(first.updatedFiles, []);
    assert.equal(treeChanges, 1);
    assert.deepEqual(synced, [created.path]);

    // Module files and module shortcuts live strictly inside the module folder.
    assert.equal(
      await fs.access(path.join(created.path, 'linkedin-ghostwriter', 'AGENTS.md')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(created.path, 'linkedin-ghostwriter', '.shortcuts.json')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(created.path, 'linkedin-ghostwriter', 'module.json')).then(() => true, () => false),
      false,
    );

    // Root files remain untouched.
    assert.equal(await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8'), agentsBefore);
    assert.equal(
      await fs.access(path.join(created.path, '.shortcuts.json')).then(() => true, () => false),
      false,
    );
    const shortcutsAfterFirst = await readProjectShortcuts(created.path);
    assert.ok(shortcutsAfterFirst.shortcuts.some((s) => s.id === 'draft-post'));

    // Adding a second module keeps root files untouched and surfaces both modules' shortcuts.
    const second = await addModuleToProject(
      { folderPath: created.path, moduleId: 'client-tracker' },
      addDeps,
    );
    assert.equal(second.dir, 'client-tracker');
    assert.equal(await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8'), agentsBefore);
    assert.equal(
      await fs.access(path.join(created.path, 'client-tracker', 'AGENTS.md')).then(() => true, () => false),
      true,
    );

    // Deleting a module folder removes its shortcuts cleanly with no root cleanup needed.
    await fs.rm(path.join(created.path, 'linkedin-ghostwriter'), { recursive: true, force: true });
    const shortcutsAfterDelete = await readProjectShortcuts(created.path);
    assert.equal(shortcutsAfterDelete.shortcuts.some((s) => s.id === 'draft-post'), false);

    // Re-adding an already installed module fails closed with MODULE_ALREADY_EXISTS.
    await assert.rejects(
      () => addModuleToProject({ folderPath: created.path, moduleId: 'client-tracker' }, addDeps),
      (err: unknown) => err instanceof AddProjectModuleError && err.code === 'MODULE_ALREADY_EXISTS' && err.status === 409,
    );
  });
});

test('addModuleToProject works on an arbitrary existing folder without creating or modifying root docs', async () => {
  await withTempDir(async (root) => {
    const projectDir = path.join(root, 'ExistingBook');
    await fs.mkdir(projectDir, { recursive: true });
    await fs.writeFile(path.join(projectDir, 'README.md'), '# My Novel\n\nChapter 1 draft.\n');

    const moduleSrc = path.join(root, 'mod-src');
    await fs.mkdir(moduleSrc, { recursive: true });
    await fs.writeFile(
      path.join(moduleSrc, 'module.json'),
      JSON.stringify({
        id: 'daily-brief',
        name: 'Daily Brief',
        category: 'writing',
        description: 'Morning brief template.',
        about: 'Builds a daily brief.',
        dir: 'daily-brief',
        shortcuts: [{ id: 'brief', label: 'Write brief', prompt: 'Write today’s brief' }],
        schedules: [{ id: 'morning', name: 'Morning Brief', time: '08:30', prompt: 'Run brief', files: ['AGENTS.md'] }],
      }),
    );
    await fs.writeFile(path.join(moduleSrc, 'AGENTS.md'), '# Daily Brief Agent\n');
    await fs.writeFile(path.join(moduleSrc, 'index.html'), '<h1>Brief</h1>\n');

    const result = await addModuleToProject(
      { folderPath: projectDir, moduleId: 'daily-brief' },
      {
        acquireModules: async (ids, stagingRoot, signal) =>
          Promise.all(
            ids.map((id, i) => stageModuleFromLocalDir(moduleSrc, id, path.join(stagingRoot, `${i}-${id}`), signal)),
          ),
        noteTreeChanged: () => {},
        syncFolder: async () => {},
      },
    );

    assert.equal(result.dir, 'daily-brief');
    // Root AGENTS.md, CLAUDE.md, and .shortcuts.json are never created; custom README.md stays untouched.
    assert.equal(await fs.access(path.join(projectDir, 'AGENTS.md')).then(() => true, () => false), false);
    assert.equal(await fs.access(path.join(projectDir, 'CLAUDE.md')).then(() => true, () => false), false);
    assert.equal(await fs.access(path.join(projectDir, '.shortcuts.json')).then(() => true, () => false), false);
    assert.equal(await fs.readFile(path.join(projectDir, 'README.md'), 'utf8'), '# My Novel\n\nChapter 1 draft.\n');
    // Module shortcuts live inside daily-brief/.shortcuts.json and surface via readProjectShortcuts.
    const modShortcuts = JSON.parse(await fs.readFile(path.join(projectDir, 'daily-brief', '.shortcuts.json'), 'utf8'));
    assert.equal(modShortcuts.shortcuts[0]?.id, 'brief');
    assert.equal((await readProjectShortcuts(projectDir)).shortcuts[0]?.id, 'brief');
    const schedules = JSON.parse(await fs.readFile(path.join(projectDir, '.schedules.json'), 'utf8'));
    assert.deepEqual(schedules.tasks, [
      {
        id: 'daily-brief-morning',
        name: 'Morning Brief',
        time: '08:30',
        prompt: 'Run brief',
        files: ['daily-brief/AGENTS.md'],
      },
    ]);
  });
});
