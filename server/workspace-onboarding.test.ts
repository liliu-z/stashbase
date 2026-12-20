import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';

import { filesystemPath } from './filesystem-path.ts';
import {
  ModuleAcquisitionError,
  stageBaseTemplateFromLocalDir,
  stageModuleFromArchiveUrl,
  stageModuleFromLocalDir,
} from './module-archive.ts';
import { OnboardingWorkspaceCreateError } from './onboarding-error.ts';
import type { StarterProjectDeps } from './project-starter.ts';
import { createOnboardingWorkspace } from './workspace-onboarding.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStarterDeps(
  homeRoot: string,
  registered: string[],
  overrides: Partial<StarterProjectDeps> = {},
): StarterProjectDeps {
  const repoModules = path.resolve('modules');
  return {
    acquireBaseTemplate: (stagingRoot, signal) =>
      stageBaseTemplateFromLocalDir(
        path.join(repoModules, '_base'),
        path.join(stagingRoot, '_base'),
        signal,
      ),
    acquireModules: async (moduleIds, stagingRoot, signal) =>
      Promise.all(
        moduleIds.map((id, index) =>
          stageModuleFromLocalDir(
            path.join(repoModules, id),
            id,
            path.join(stagingRoot, `${index}-${id}`),
            signal,
          ),
        ),
      ),
    assertAvailable: () => {},
    folderHome: () => homeRoot,
    noteTreeChanged: () => {},
    register: async (target) => {
      registered.push(target);
    },
    rememberLocation: () => {},
    syncFolder: async () => {},
    ...overrides,
  };
}

test('createOnboardingWorkspace creates the base starter when 0 modules are selected and records seed in context/me.md', async () => {
  const root = makeTempDir('stashbase-onboard-empty-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'My Workspace',
        location: root,
        templates: [],
        seed: {
          interests: ['freelancer-agency'],
          goals: ['manage-clients'],
          otherInterest: 'local-first writing',
        },
      },
      makeStarterDeps(root, registered),
    );

    assert.equal(result.workspaceName, 'My Workspace');
    assert.deepEqual(result.copiedTemplates, []);
    const diskEntries = fs.readdirSync(result.path).sort();
    assert.deepEqual(result.rootFiles, diskEntries);
    assert.deepEqual(result.rootFiles, [
      '.shortcuts.json',
      'AGENTS.md',
      'CLAUDE.md',
      'README.md',
      'context',
      'workflows',
    ]);
    assert.equal(fs.readFileSync(path.join(result.path, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    const meMd = fs.readFileSync(path.join(result.path, 'context', 'me.md'), 'utf8');
    assert.match(meMd, /- Interested in: Freelancer \/ Agency/);
    assert.match(meMd, /- Goals: Manage client work and actions/);
    assert.match(meMd, /- Focus note: local-first writing/);
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace places modules at root <dir>/ with @<dir>/AGENTS.md links and working module guide paths', async () => {
  const root = makeTempDir('stashbase-onboard-multi-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Founder Studio',
        location: root,
        templates: [
          {
            id: 'client-coordinator',
            name: 'Client Coordinator',
            dir: 'client-ops',
          },
          {
            id: 'linkedin-posts',
            name: 'LinkedIn Ghostwriter',
            dir: 'linkedin-posts',
          },
          {
            id: 'report-drafter',
            name: 'Report Drafter',
            dir: 'reports',
          },
        ],
        seed: {
          interests: ['building-in-public', 'freelancer-agency'],
          goals: ['write-linkedin-posts', 'manage-clients', 'write-reports'],
          otherInterest: '',
        },
      },
      makeStarterDeps(root, registered),
    );

    assert.deepEqual(result.copiedTemplates, [
      { id: 'client-coordinator', name: 'Client Coordinator', relativePath: 'client-ops' },
      { id: 'linkedin-posts', name: 'LinkedIn Ghostwriter', relativePath: 'linkedin-posts' },
      { id: 'report-drafter', name: 'Report Drafter', relativePath: 'reports' },
    ]);
    assert.deepEqual(result.rootFiles, fs.readdirSync(result.path).sort());
    assert.ok(result.rootFiles.includes('client-ops'));
    assert.ok(result.rootFiles.includes('linkedin-posts'));
    assert.ok(result.rootFiles.includes('reports'));
    assert.equal(result.rootFiles.includes('modules'), false);
    assert.equal(result.rootFiles.includes('stashbase.modules.json'), false);

    // Module-relative paths declared inside module AGENTS.md exist at root <dir>/...
    assert.equal(
      fs.existsSync(path.join(result.path, 'client-ops', 'workflows', 'prep-call.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(result.path, 'reports', 'workflows', 'pilot.md')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(result.path, 'linkedin-posts', 'workflows', 'setup.md')),
      true,
    );

    const rootAgents = fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(rootAgents, /@client-ops\/AGENTS\.md/);
    assert.match(rootAgents, /@linkedin-posts\/AGENTS\.md/);
    assert.match(rootAgents, /@reports\/AGENTS\.md/);

    const rootSetup = fs.readFileSync(path.join(result.path, 'workflows', 'setup.md'), 'utf8');
    assert.match(rootSetup, /\.\.\/linkedin-posts\/workflows\/setup\.md/);

    const meMd = fs.readFileSync(path.join(result.path, 'context', 'me.md'), 'utf8');
    assert.match(meMd, /Interested in: Building in Public, Freelancer \/ Agency/);
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace refuses existing workspace directory without modifying files', async () => {
  const root = makeTempDir('stashbase-onboard-exists-');
  const existing = path.join(root, 'My Workspace');
  fs.mkdirSync(existing);
  fs.writeFileSync(path.join(existing, 'keep.txt'), 'important user data', 'utf8');
  const registered: string[] = [];
  try {
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          { workspaceName: 'My Workspace', location: root, templates: [] },
          makeStarterDeps(root, registered),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError &&
        err.code === 'DESTINATION_EXISTS' &&
        err.status === 409 &&
        err.destination?.path === filesystemPath.absolute(existing) &&
        err.destination?.directory === true,
    );
    assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'important user data');
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace leaves no partial folder on module failure, registration failure, or cancellation', async () => {
  const root = makeTempDir('stashbase-onboard-fail-');
  const registered: string[] = [];
  try {
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          {
            workspaceName: 'Broken Workspace',
            location: root,
            templates: [{ id: 'missing-template', name: 'Missing Template' }],
          },
          makeStarterDeps(root, registered, {
            acquireModules: async () => {
              throw new ModuleAcquisitionError(
                'Module "missing-template" is no longer available in Templates.',
                'UNKNOWN_MODULE',
                404,
              );
            },
          }),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError &&
        err.code === 'UNKNOWN_MODULE' &&
        err.status === 404,
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);

    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          {
            workspaceName: 'Failed Register',
            location: root,
            templates: [{ id: 'linkedin-posts', name: 'LinkedIn Ghostwriter' }],
          },
          makeStarterDeps(root, registered, {
            register: async () => {
              throw new Error('register failed');
            },
          }),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError && err.code === 'LOCAL_IMPORT_FAILED',
    );
    assert.deepEqual(fs.readdirSync(root), []);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          {
            workspaceName: 'Cancelled Workspace',
            location: root,
            templates: [],
            signal: controller.signal,
          },
          makeStarterDeps(root, registered),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError &&
        err.code === 'IMPORT_CANCELLED' &&
        err.status === 499,
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace stages and assembles real module tarballs cleanly', async () => {
  const root = makeTempDir('stashbase-onboard-tarball-');
  const registered: string[] = [];

  async function buildTarball(files: Record<string, string>): Promise<Buffer> {
    const fixture = makeTempDir('stashbase-tar-fixture-');
    try {
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(fixture, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of tar.c({ cwd: fixture, gzip: true }, Object.keys(files))) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }

  const archives = new Map<string, Buffer>([
    [
      'https://assets.stashbase.ai/modules/client-coordinator.tar.gz',
      await buildTarball({
        'module.json': JSON.stringify({
          id: 'client-coordinator',
          name: 'Client Coordinator',
          category: 'clients',
          description: 'Track client decisions and updates.',
          about: 'Track client decisions and weekly updates.',
          dir: 'client-ops',
        }),
        'AGENTS.md': '# Client Coordinator\n\nTrack client decisions and updates.\n',
        'tracker.md': '# Client Tracker\n',
      }),
    ],
    [
      'https://assets.stashbase.ai/modules/linkedin-posts.tar.gz',
      await buildTarball({
        'module.json': JSON.stringify({
          id: 'linkedin-posts',
          name: 'LinkedIn Ghostwriter',
          category: 'writing',
          description: 'Turn work notes into posts.',
          about: 'Turn work notes into LinkedIn posts.',
          dir: 'linkedin-posts',
        }),
        'AGENTS.md': '# LinkedIn Ghostwriter\n\nTurn work notes into posts.\n',
        'workflows/setup.md': '# Setup Ghostwriter\n\n1. Share your LinkedIn goals.\n',
      }),
    ],
  ]);

  const fakeFetch: typeof fetch = async (input) => {
    const archive = archives.get(String(input));
    if (archive) {
      return new Response(new Uint8Array(archive), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };

  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Real Archive Hub',
        location: root,
        templates: [
          {
            id: 'client-coordinator',
            name: 'Client Coordinator',
            dir: 'client-ops',
          },
          {
            id: 'linkedin-posts',
            name: 'LinkedIn Ghostwriter',
            dir: 'linkedin-posts',
          },
        ],
        seed: {
          interests: ['building-in-public'],
          goals: ['write-linkedin-posts', 'manage-clients'],
          otherInterest: '',
        },
      },
      makeStarterDeps(root, registered, {
        acquireBaseTemplate: async () => null,
        acquireModules: async (moduleIds, stagingRoot, signal) =>
          Promise.all(
            moduleIds.map((id) =>
              stageModuleFromArchiveUrl(
                `https://assets.stashbase.ai/modules/${id}.tar.gz`,
                id,
                path.join(stagingRoot, id),
                signal,
                fakeFetch,
              ),
            ),
          ),
      }),
    );

    assert.deepEqual(
      result.copiedTemplates.map((t) => t.relativePath),
      ['client-ops', 'linkedin-posts'],
    );
    assert.equal(
      fs.readFileSync(path.join(result.path, 'client-ops', 'tracker.md'), 'utf8'),
      '# Client Tracker\n',
    );
    assert.match(fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8'), /@client-ops\/AGENTS\.md/);
    assert.match(fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8'), /@linkedin-posts\/AGENTS\.md/);
    assert.match(
      fs.readFileSync(path.join(result.path, 'context', 'me.md'), 'utf8'),
      /Interested in: Building in Public/,
    );
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace ignores removed module IDs when assembling a workspace', async () => {
  const root = makeTempDir('stashbase-onboard-sanitize-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Sanitized Hub',
        location: root,
        templates: [
          { id: 'linkedin-posts', name: 'LinkedIn Ghostwriter' },
          { id: 'software-architect', name: 'Software Architect' },
          { id: 'seo-article-writer', name: 'SEO Article Writer' },
        ],
      },
      makeStarterDeps(root, registered),
    );
    assert.deepEqual(result.copiedTemplates, [
      { id: 'linkedin-posts', name: 'LinkedIn Ghostwriter', relativePath: 'linkedin-posts' },
    ]);
    assert.equal(result.rootFiles.includes('linkedin-posts'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
