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
    assert.deepEqual(entries, [
      '.shortcuts.json',
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'workflows',
    ]);
    assert.deepEqual(
      JSON.parse(await fs.readFile(path.join(expectedPath, '.shortcuts.json'), 'utf8')),
      { shortcuts: [{ id: 'set-me-up', label: 'Set me up' }] },
    );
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

    const meMd = await fs.readFile(path.join(expectedPath, 'context', 'me.md'), 'utf8');
    assert.match(meMd, /## Background/);
    assert.deepEqual(await fs.readdir(path.join(expectedPath, 'context')), ['me.md']);

    const readmeMd = await fs.readFile(path.join(expectedPath, 'README.md'), 'utf8');
    assert.match(readmeMd, /^# Client Research/m);
    assert.match(readmeMd, /\[AGENTS\.md\]\(AGENTS\.md\)/);
    assert.match(readmeMd, /\[workflows\/setup\.md\]\(workflows\/setup\.md\)/);
    assert.match(readmeMd, /\[context\/me\.md\]\(context\/me\.md\)/);
    assert.doesNotMatch(readmeMd, /Modules in this project/);
  });
});

test('createStarterProject assembles linkedin-ghostwriter at root with unified README.md and @-linked AGENTS.md', async () => {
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
    const shortcuts = JSON.parse(await fs.readFile(path.join(result.path, '.shortcuts.json'), 'utf8'));
    assert.deepEqual(shortcuts.shortcuts, [
      {
        id: 'draft-post',
        label: 'Draft a post',
        prompt: 'Draft a LinkedIn post about ',
      },
      { id: 'set-me-up', label: 'Set me up' },
    ]);
    const rootEntries = (await fs.readdir(result.path)).sort();
    assert.deepEqual(rootEntries, [
      '.shortcuts.json',
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'linkedin-ghostwriter',
      'workflows',
    ]);

    // Packaging-only files never leak into the user's project.
    const moduleEntries = (await fs.readdir(path.join(result.path, 'linkedin-ghostwriter'))).sort();
    assert.equal(moduleEntries.includes('module.json'), false);
    assert.equal(moduleEntries.some((name) => /^cover\./i.test(name)), false);
    assert.equal(moduleEntries.includes('index.html'), false);
    assert.equal(moduleEntries.includes('AGENTS.md'), true);

    // Root AGENTS.md links @linkedin-ghostwriter/AGENTS.md cleanly.
    const agentsMd = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /## Modules/);
    assert.match(agentsMd, /@linkedin-ghostwriter\/AGENTS\.md/);

    // Root setup.md stays clean when an installed module has no separate setup workflow.
    const setupMd = await fs.readFile(path.join(result.path, 'workflows', 'setup.md'), 'utf8');
    assert.doesNotMatch(setupMd, /## Set up installed modules/);

    // Unified Project Guide lives at root README.md and lists the module.
    const readmeMd = await fs.readFile(path.join(result.path, 'README.md'), 'utf8');
    assert.match(readmeMd, /^# Creator Workspace/m);
    assert.match(readmeMd, /## Modules in this project/);
    assert.match(readmeMd, /\[linkedin-ghostwriter\/AGENTS\.md\]\(linkedin-ghostwriter\/AGENTS\.md\)/);
    assert.match(readmeMd, /Draft a LinkedIn post about/);
  });
});

test('createStarterProject merges schedules and shortcuts from multiple modules and rejects colliding module folders', async (t) => {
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
    assert.match(agents, /@alpha\/AGENTS\.md/);
    assert.match(agents, /@beta\/AGENTS\.md/);

    const mergedShortcuts = JSON.parse(
      await fs.readFile(path.join(created.path, '.shortcuts.json'), 'utf8'),
    ) as { shortcuts: Array<{ id: string; label: string; prompt?: string }> };
    assert.deepEqual(mergedShortcuts, {
      shortcuts: [
        { id: 'try-this', label: 'Try this', prompt: 'Explicit' },
        { id: 'try-this-2', label: 'Try this' },
        {
          id: 'a'.repeat(48),
          label: 'a'.repeat(79),
          prompt: `${'a'.repeat(79)}🚀 full prompt`,
        },
        { id: 'set-me-up', label: 'Set me up' },
      ],
    });
    assert.doesNotMatch(mergedShortcuts.shortcuts[2]?.label ?? '', /[\uD800-\uDFFF]/);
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

    // A sync service creates the shortcut file after the new directory is
    // published but immediately before the starter's exclusive write.
    const race = path.join(home, 'Race', '.shortcuts.json');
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
      '.shortcuts.json',
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'linkedin-ghostwriter',
      'workflows',
    ]);
    assert.equal(rootEntries.includes('base.json'), false);
    assert.deepEqual(await fs.readdir(path.join(result.path, 'context')), ['me.md']);

    const agents = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agents, /\*\*Remote Base Project\*\*/);
    assert.match(agents, /@linkedin-ghostwriter\/AGENTS\.md/);
    assert.doesNotMatch(agents, /\{\{/);

    const readme = await fs.readFile(path.join(result.path, 'README.md'), 'utf8');
    assert.match(readme, /^# Remote Base Project/m);
    assert.match(readme, /## Modules in this project/);
    assert.doesNotMatch(readme, /\{\{/);

    // Without seed, context/me.md stays byte-identical to _base/context/me.md.
    const unseededMe = await fs.readFile(path.join(result.path, 'context', 'me.md'), 'utf8');
    const baseMe = await fs.readFile(path.join(repoModules, '_base', 'context', 'me.md'), 'utf8');
    assert.equal(unseededMe, baseMe);

    // With seed, context/me.md places onboarding answers under ## Background.
    const seeded = await createStarterProject(
      {
        name: 'Seeded Base Project',
        modules: ['linkedin-ghostwriter'],
        seed: {
          focusAreas: ['Building in public', 'Reports & proposals', 'Building in public'],
          note: 'local-first tools\nweekly updates',
        },
      },
      recorded.deps,
    );
    const seededMe = await fs.readFile(path.join(seeded.path, 'context', 'me.md'), 'utf8');
    assert.match(seededMe, /## Background\r?\n\r?\n- Focus: Building in public, Reports & proposals/);
    assert.match(seededMe, /- Notes: local-first tools weekly updates/);
    assert.match(seededMe, /## Preferences/);
    assert.match(seededMe, /## Avoid/);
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

test('createStarterProject preserves concurrent additions, in-place edits, and replacements on registration failure', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const target = path.join(home, 'Sync Race');
    const { deps } = makeDeps(home, {
      register: async (createdPath) => {
        await fs.writeFile(path.join(createdPath, 'mine.md'), 'from sync drive', 'utf8');
        await fs.appendFile(path.join(createdPath, 'README.md'), '\nuser edit\n', 'utf8');
        // Replace CLAUDE.md with a brand-new inode of identical content.
        const claude = path.join(createdPath, 'CLAUDE.md');
        const original = await fs.readFile(claude, 'utf8');
        await fs.unlink(claude);
        await fs.writeFile(claude, original, 'utf8');
        throw new Error('register failed');
      },
    });

    await assert.rejects(
      () => createStarterProject({ name: 'Sync Race' }, deps),
      (err: unknown) => {
        assert.ok(err instanceof StarterProjectError);
        assert.equal(err.code, 'CREATE_INCOMPLETE');
        assert.equal(err.retainedPath, filesystemPath.absolute(target));
        return true;
      },
    );

    assert.equal(await fs.readFile(path.join(target, 'mine.md'), 'utf8'), 'from sync drive');
    assert.match(await fs.readFile(path.join(target, 'README.md'), 'utf8'), /user edit/);
    assert.equal(await fs.access(path.join(target, 'CLAUDE.md')).then(() => true, () => false), true);
    // Untouched starter files were cleanly rolled back.
    assert.equal(await fs.access(path.join(target, 'AGENTS.md')).then(() => true, () => false), false);
    assert.equal(await fs.access(path.join(target, 'context')).then(() => true, () => false), false);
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

test('createStarterProject unpacks standalone welcome-card projects at the project root without Set me up', async () => {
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
      { name: 'Christmas Card', modules: ['christmas-card'] },
      recorded.deps,
    );

    // Module files unpack directly at project root so root `index.html` opens by default.
    assert.equal(
      await fs.access(path.join(result.path, 'index.html')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(result.path, 'assets', 'card.json')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(result.path, 'christmas-card')).then(() => true, () => false),
      false,
    );
    assert.equal(await fs.readFile(path.join(result.path, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.equal(
      await fs.access(path.join(result.path, 'context', 'me.md')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(result.path, 'workflows', 'setup.md')).then(() => true, () => false),
      false,
    );
    const agentsMd = await fs.readFile(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /\[index\.html\]\(index\.html\)/);

    const shortcuts = JSON.parse(await fs.readFile(path.join(result.path, '.shortcuts.json'), 'utf8'));
    assert.deepEqual(shortcuts.shortcuts, [
      { id: 'make-card', label: 'Make a card for…', prompt: 'Make a Christmas card for ' },
      { id: 'export-card', label: 'Export card', prompt: 'Export card to video' },
    ]);

    const readmeMd = await fs.readFile(path.join(result.path, 'README.md'), 'utf8');
    assert.match(readmeMd, /\[index\.html\]\(index\.html\)/);
    assert.match(readmeMd, /Make a Christmas card for/);
    assert.match(readmeMd, /Export card to video/);
    assert.doesNotMatch(readmeMd, /Set me up/);
  });
});

test('addModuleToProject adds templates sequentially into a starter project and merges companion metadata', async () => {
  await withTempDir(async (root) => {
    const home = path.join(root, 'StashBase');
    const repoModules = path.resolve('modules');
    const recorded = makeDeps(home);
    const created = await createStarterProject({ name: 'My Workspace' }, recorded.deps);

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
    assert.ok(first.updatedFiles.includes('AGENTS.md'));
    assert.ok(first.updatedFiles.includes('README.md'));
    assert.ok(first.updatedFiles.includes('.shortcuts.json'));
    assert.equal(treeChanges, 1);
    assert.deepEqual(synced, [created.path]);

    // Module files are copied without packaging-only artifacts.
    assert.equal(
      await fs.access(path.join(created.path, 'linkedin-ghostwriter', 'AGENTS.md')).then(() => true, () => false),
      true,
    );
    assert.equal(
      await fs.access(path.join(created.path, 'linkedin-ghostwriter', 'module.json')).then(() => true, () => false),
      false,
    );

    const agentsAfterFirst = await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8');
    assert.match(agentsAfterFirst, /## Modules[\s\S]*@linkedin-ghostwriter\/AGENTS\.md[\s\S]*## My standing instructions/);
    const readmeAfterFirst = await fs.readFile(path.join(created.path, 'README.md'), 'utf8');
    assert.match(readmeAfterFirst, /## Modules in this project[\s\S]*linkedin-ghostwriter\/AGENTS\.md[\s\S]*## Files in this project/);
    const shortcutsAfterFirst = JSON.parse(await fs.readFile(path.join(created.path, '.shortcuts.json'), 'utf8'));
    assert.equal(shortcutsAfterFirst.shortcuts[0]?.id, 'set-me-up');
    assert.ok(shortcutsAfterFirst.shortcuts.some((s: { id: string }) => s.id === 'draft-post'));

    // Adding a second module appends under the existing sections without duplicating headings.
    const second = await addModuleToProject(
      { folderPath: created.path, moduleId: 'client-coordinator' },
      addDeps,
    );
    assert.equal(second.dir, 'client-coordinator');
    const agentsAfterSecond = await fs.readFile(path.join(created.path, 'AGENTS.md'), 'utf8');
    assert.equal(agentsAfterSecond.match(/^## Modules$/gm)?.length, 1);
    assert.match(agentsAfterSecond, /@linkedin-ghostwriter\/AGENTS\.md\n\* \*\*Client Coordinator\*\* .*@client-coordinator\/AGENTS\.md/);
    const readmeAfterSecond = await fs.readFile(path.join(created.path, 'README.md'), 'utf8');
    assert.equal(readmeAfterSecond.match(/^## Modules in this project$/gm)?.length, 1);
    assert.match(readmeAfterSecond, /client-coordinator\/AGENTS\.md/);

    // Re-adding an already installed module fails closed with MODULE_ALREADY_EXISTS.
    await assert.rejects(
      () => addModuleToProject({ folderPath: created.path, moduleId: 'linkedin-ghostwriter' }, addDeps),
      (err: unknown) => err instanceof AddProjectModuleError && err.code === 'MODULE_ALREADY_EXISTS' && err.status === 409,
    );
  });
});

test('addModuleToProject works on an arbitrary existing folder without clobbering custom README.md', async () => {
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
    // Minimal AGENTS.md and CLAUDE.md are created when absent.
    const agents = await fs.readFile(path.join(projectDir, 'AGENTS.md'), 'utf8');
    assert.match(agents, /@daily-brief\/AGENTS\.md/);
    assert.equal(await fs.readFile(path.join(projectDir, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    // Custom README.md stays untouched.
    assert.equal(await fs.readFile(path.join(projectDir, 'README.md'), 'utf8'), '# My Novel\n\nChapter 1 draft.\n');
    // Shortcuts and schedules are written.
    const shortcuts = JSON.parse(await fs.readFile(path.join(projectDir, '.shortcuts.json'), 'utf8'));
    assert.equal(shortcuts.shortcuts[0]?.id, 'brief');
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
