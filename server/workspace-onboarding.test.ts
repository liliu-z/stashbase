import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';

import { ModuleAcquisitionError, stageModuleFromArchiveUrl } from './module-archive.ts';
import { OnboardingWorkspaceCreateError } from './onboarding-error.ts';
import {
  allocateTemplateSubfolderName,
  createOnboardingWorkspace,
  type OnboardingWorkspaceDeps,
} from './workspace-onboarding.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeDeps(
  homeRoot: string,
  registered: string[],
  repoFiles: Record<string, Record<string, string>>,
  failingId?: string,
): OnboardingWorkspaceDeps {
  return {
    folderHome: () => homeRoot,
    assertAvailable: () => {},
    register: async (target) => {
      registered.push(target);
    },
    acquireModules: async (moduleIds, stagingRoot, signal) => {
      signal.throwIfAborted();
      return moduleIds.map((id) => {
        if (failingId && id === failingId) {
          throw new ModuleAcquisitionError(
            `Module "${id}" is no longer available in Templates.`,
            'UNKNOWN_MODULE',
            404,
          );
        }
        const stagedDir = path.join(stagingRoot, id);
        const files = repoFiles[id] ?? { 'README.md': `# ${id}\n` };
        for (const [rel, content] of Object.entries(files)) {
          const full = path.join(stagedDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, 'utf8');
        }
        return { id, stagedDir };
      });
    },
  };
}

test('createOnboardingWorkspace creates the standard root scaffold when no templates are selected', async () => {
  const root = makeTempDir('stashbase-onboard-empty-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'My Workspace',
        location: root,
        templates: [],
        seed: {
          interests: ['developer'],
          goals: ['document-software-architecture'],
          otherInterest: '',
        },
      },
      fakeDeps(root, registered, {}),
    );
    assert.equal(result.workspaceName, 'My Workspace');
    assert.deepEqual(result.copiedTemplates, []);
    assert.deepEqual(result.rootFiles, [
      'AGENTS.md',
      'CLAUDE.md',
      'context/profile.md',
      'workflows/setup.md',
      'index.html',
      'stashbase.modules.json',
    ]);
    assert.equal(fs.statSync(result.path).isDirectory(), true);
    assert.equal(fs.readFileSync(path.join(result.path, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.match(fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8'), /Interested in: Developer \/ Software Engineer/);
    assert.match(fs.readFileSync(path.join(result.path, 'context', 'profile.md'), 'utf8'), /Interested in: Developer \/ Software Engineer/);
    assert.equal(fs.statSync(path.join(result.path, 'context', 'work')).isDirectory(), true);
    assert.equal(fs.statSync(path.join(result.path, 'past-work')).isDirectory(), true);
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace places a single template under modules/<folder> with unified root files', async () => {
  const root = makeTempDir('stashbase-onboard-single-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Brand Hub',
        location: root,
        templates: [
          {
            id: 'linkedin-ghostwriter',
            name: 'LinkedIn Ghostwriter',
            dir: 'linkedin-posts',
          },
        ],
      },
      fakeDeps(root, registered, {
        'linkedin-ghostwriter': {
          'README.md': '# LinkedIn Ghostwriter\n',
          'AGENTS.md': '# LinkedIn Ghostwriter\n\nTurn ideas into LinkedIn posts.\n',
          'index.html': '<h1>Dashboard</h1>',
          '.stashbase/meta.json': '{"template":"linkedin"}',
          'guides/voice.md': 'Write clearly.',
        },
      }),
    );

    assert.equal(result.copiedTemplates.length, 1);
    assert.equal(result.copiedTemplates[0]?.relativePath, 'modules/LinkedIn Ghostwriter');
    assert.equal(
      fs.readFileSync(
        path.join(result.path, 'modules', 'LinkedIn Ghostwriter', 'guides', 'voice.md'),
        'utf8',
      ),
      'Write clearly.',
    );
    assert.equal(
      fs.readFileSync(
        path.join(result.path, 'modules', 'LinkedIn Ghostwriter', '.stashbase', 'meta.json'),
        'utf8',
      ),
      '{"template":"linkedin"}',
    );
    assert.match(
      fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8'),
      /modules\/LinkedIn%20Ghostwriter\/AGENTS\.md/,
    );
    assert.match(
      fs.readFileSync(path.join(result.path, 'index.html'), 'utf8'),
      /modules\/LinkedIn%20Ghostwriter\/index\.html/,
    );
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace merges multiple templates into modules/<folder> without collisions', async () => {
  const root = makeTempDir('stashbase-onboard-multi-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Founder Studio',
        location: root,
        templates: [
          {
            id: 'linkedin-ghostwriter',
            name: 'LinkedIn Ghostwriter',
            dir: 'linkedin-posts',
          },
          {
            id: 'software-architect',
            name: 'Software Architect',
            dir: 'software-architect',
          },
        ],
        seed: {
          interests: ['building-in-public'],
          goals: ['write-linkedin-posts', 'document-software-architecture'],
          otherInterest: '',
        },
      },
      fakeDeps(root, registered, {
        'linkedin-ghostwriter': {
          'README.md': '# LinkedIn\n',
          'AGENTS.md': '# LinkedIn Ghostwriter\n\nWrite LinkedIn posts.\n',
          'index.html': '<h1>LinkedIn</h1>',
        },
        'software-architect': {
          'README.md': '# Architect\n',
          'AGENTS.md': '# Software Architect\n\nDesign software architecture.\n',
          'index.html': '<h1>Architect</h1>',
          'specs/system.md': 'Architecture notes',
        },
      }),
    );

    assert.equal(result.copiedTemplates.length, 2);
    assert.equal(result.copiedTemplates[0]?.relativePath, 'modules/LinkedIn Ghostwriter');
    assert.equal(result.copiedTemplates[1]?.relativePath, 'modules/Software Architect');
    assert.equal(
      fs.readFileSync(
        path.join(result.path, 'modules', 'LinkedIn Ghostwriter', 'README.md'),
        'utf8',
      ),
      '# LinkedIn\n',
    );
    assert.equal(
      fs.readFileSync(
        path.join(result.path, 'modules', 'Software Architect', 'specs', 'system.md'),
        'utf8',
      ),
      'Architecture notes',
    );
    const rootAgents = fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8');
    assert.match(rootAgents, /LinkedIn Ghostwriter/);
    assert.match(rootAgents, /Software Architect/);
    assert.match(rootAgents, /Interested in: Building in Public/);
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
          fakeDeps(root, registered, {}),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError && err.code === 'DESTINATION_EXISTS',
    );
    assert.equal(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8'), 'important user data');
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace cleans staging and leaves no partial folder when a template fails', async () => {
  const root = makeTempDir('stashbase-onboard-fail-');
  const registered: string[] = [];
  try {
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          {
            workspaceName: 'Broken Workspace',
            location: root,
            templates: [
              {
                id: 'linkedin-ghostwriter',
                name: 'LinkedIn Ghostwriter',
              },
              {
                id: 'missing-template',
                name: 'Missing Template',
              },
            ],
          },
          fakeDeps(root, registered, {}, 'missing-template'),
        ),
      (err: unknown) => err instanceof OnboardingWorkspaceCreateError && err.code === 'UNKNOWN_MODULE',
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace cleans staging on composition failure or cancellation without leaving partial folders', async () => {
  const root = makeTempDir('stashbase-onboard-compose-fail-');
  const registered: string[] = [];
  try {
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          {
            workspaceName: 'Bad Manifest Workspace',
            location: root,
            templates: [
              {
                id: 'bad-template',
                name: 'Bad Template',
              },
            ],
          },
          fakeDeps(root, registered, {
            'bad-template': {
              'stashbase-module.json': JSON.stringify({ guide: '../escape.md' }),
            },
          }),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError &&
        err.code === 'INVALID_ARCHIVE' &&
        err.stage === 'composition',
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        createOnboardingWorkspace(
          { workspaceName: 'Cancelled Workspace', location: root, templates: [], signal: controller.signal },
          fakeDeps(root, registered, {}),
        ),
      (err: unknown) =>
        err instanceof OnboardingWorkspaceCreateError && err.code === 'IMPORT_CANCELLED',
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace stages, extracts, and composes real module tarballs cleanly', async () => {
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
      'https://assets.stashbase.ai/modules/software-architect.tar.gz',
      await buildTarball({
        'module.json': JSON.stringify({
          id: 'software-architect',
          name: 'Software Architect',
          category: 'engineering',
          description: 'Design modular software architecture.',
          about: 'Design modular software systems.',
          dir: 'software-architect',
        }),
        'AGENTS.md': '# Software Architect\n\nDesign modular software architecture.\n',
        'workflows/setup.md': '# Setup Architect\n\n1. Describe your system.\n',
        'index.html': '<h1>Architecture Diagram</h1>',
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
            id: 'software-architect',
            name: 'Software Architect',
            dir: 'software-architect',
          },
          {
            id: 'linkedin-posts',
            name: 'LinkedIn Ghostwriter',
            dir: 'linkedin-posts',
          },
        ],
        seed: {
          interests: ['building-in-public'],
          goals: ['write-linkedin-posts', 'document-software-architecture'],
          otherInterest: '',
        },
      },
      {
        folderHome: () => root,
        assertAvailable: () => {},
        register: async (target) => {
          registered.push(target);
        },
        acquireModules: async (moduleIds, stagingRoot, signal) => {
          const results = [];
          for (const id of moduleIds) {
            const staged = await stageModuleFromArchiveUrl(
              `https://assets.stashbase.ai/modules/${id}.tar.gz`,
              id,
              path.join(stagingRoot, id),
              signal,
              fakeFetch,
            );
            results.push({
              id: staged.manifest.id,
              stagedDir: staged.stagedDir,
              description: staged.manifest.description,
            });
          }
          return results;
        },
      },
    );

    assert.deepEqual(
      result.copiedTemplates.map((t) => t.relativePath),
      ['modules/Software Architect', 'modules/LinkedIn Ghostwriter'],
    );
    assert.equal(
      fs.readFileSync(
        path.join(result.path, 'modules', 'Software Architect', 'index.html'),
        'utf8',
      ),
      '<h1>Architecture Diagram</h1>',
    );
    assert.match(fs.readFileSync(path.join(result.path, 'AGENTS.md'), 'utf8'), /Interested in: Building in Public/);
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('allocateTemplateSubfolderName deduplicates colliding template names cleanly', () => {
  const used = new Set<string>();
  assert.equal(allocateTemplateSubfolderName('Writing Kit', 'writing-1', used), 'Writing Kit');
  assert.equal(allocateTemplateSubfolderName('writing kit', 'writing-2', used), 'writing kit-2');
  assert.equal(allocateTemplateSubfolderName('Writing Kit', 'writing-3', used), 'Writing Kit-3');
});
