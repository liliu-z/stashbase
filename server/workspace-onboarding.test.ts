import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as tar from 'tar';

import { GitHubImportError, publishStagedRepository } from './github-import.ts';
import { downloadGitHubSnapshot } from './github-snapshot.ts';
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
  failingRepo?: string,
): OnboardingWorkspaceDeps {
  return {
    folderHome: () => homeRoot,
    fetch: globalThis.fetch,
    register: async (target) => {
      registered.push(target);
    },
    publish: publishStagedRepository,
    download: async (repository, destination, signal) => {
      signal.throwIfAborted();
      const key = `${repository.owner}/${repository.repo}`;
      if (failingRepo && key === failingRepo) {
        throw new GitHubImportError(
          'Repository not found or private.',
          'PRIVATE_OR_NOT_FOUND',
          404,
        );
      }
      const files = repoFiles[key] ?? { 'README.md': `# ${repository.repo}\n` };
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(destination, rel);
        await fs.promises.mkdir(path.dirname(full), { recursive: true });
        await fs.promises.writeFile(full, content, 'utf8');
      }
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
            repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
          },
        ],
      },
      fakeDeps(root, registered, {
        'stashbase-org/template-linkedin-ghostwriter': {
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
            repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
          },
          {
            id: 'software-architect',
            name: 'Software Architect',
            repo: 'https://github.com/stashbase-org/template-software-architect',
          },
        ],
        seed: {
          interests: ['building-in-public'],
          goals: ['write-linkedin-posts', 'document-software-architecture'],
          otherInterest: '',
        },
      },
      fakeDeps(root, registered, {
        'stashbase-org/template-linkedin-ghostwriter': {
          'README.md': '# LinkedIn\n',
          'AGENTS.md': '# LinkedIn Ghostwriter\n\nWrite LinkedIn posts.\n',
          'index.html': '<h1>LinkedIn</h1>',
        },
        'stashbase-org/template-software-architect': {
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
      (err: unknown) => err instanceof GitHubImportError && err.code === 'DESTINATION_EXISTS',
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
                repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
              },
              {
                id: 'missing-template',
                name: 'Missing Template',
                repo: 'https://github.com/stashbase-org/missing-template',
              },
            ],
          },
          fakeDeps(root, registered, {}, 'stashbase-org/missing-template'),
        ),
      (err: unknown) => err instanceof GitHubImportError && err.code === 'PRIVATE_OR_NOT_FOUND',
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
                repo: 'https://github.com/stashbase-org/bad-template',
              },
            ],
          },
          fakeDeps(root, registered, {
            'stashbase-org/bad-template': {
              'stashbase-module.json': JSON.stringify({ guide: '../escape.md' }),
            },
          }),
        ),
      (err: unknown) =>
        err instanceof GitHubImportError &&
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
      (err: unknown) => err instanceof GitHubImportError && err.code === 'IMPORT_CANCELLED',
    );
    assert.deepEqual(fs.readdirSync(root), []);
    assert.deepEqual(registered, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace downloads, extracts, inspects, and composes real GitHub tarball archives', async () => {
  const root = makeTempDir('stashbase-onboard-tarball-');
  const registered: string[] = [];

  async function buildTarball(files: Record<string, string>): Promise<Buffer> {
    const fixture = makeTempDir('stashbase-tar-fixture-');
    try {
      const repoDir = path.join(fixture, 'repo-sha');
      fs.mkdirSync(repoDir, { recursive: true });
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(repoDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
      }
      const chunks: Buffer[] = [];
      for await (const chunk of tar.c({ cwd: fixture, gzip: true }, ['repo-sha'])) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return Buffer.concat(chunks);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  }

  const archives = new Map<string, Buffer>([
    [
      'https://codeload.github.com/stashbase-org/template-software-architect/tar.gz/main',
      await buildTarball({
        'AGENTS.md': '# Software Architect\n\nDesign modular software architecture.\n',
        'workflows/setup.md': '# Setup Architect\n\n1. Describe your system.\n',
        'index.html': '<h1>Architecture Diagram</h1>',
      }),
    ],
    [
      'https://codeload.github.com/stashbase-org/template-linkedin-ghostwriter/tar.gz/main',
      await buildTarball({
        'AGENTS.md': '# LinkedIn Ghostwriter\n\nTurn work notes into posts.\n',
        'workflows/setup.md': '# Setup Ghostwriter\n\n1. Share your LinkedIn goals.\n',
      }),
    ],
  ]);

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    const redirectMatch = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/tarball$/.exec(url);
    if (redirectMatch) {
      return new Response(null, {
        status: 302,
        headers: {
          location: `https://codeload.github.com/${redirectMatch[1]}/${redirectMatch[2]}/tar.gz/main`,
        },
      });
    }
    const archive = archives.get(url);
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
            repo: 'https://github.com/stashbase-org/template-software-architect',
          },
          {
            id: 'linkedin-ghostwriter',
            name: 'LinkedIn Ghostwriter',
            repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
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
        fetch: fakeFetch,
        register: async (target) => {
          registered.push(target);
        },
        publish: publishStagedRepository,
        download: downloadGitHubSnapshot,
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

    // Verify snapshot error handling: 404, 502, corrupt archive, submodules, LFS all clean staging.
    const lfsArchive = await buildTarball({ '.gitattributes': '*.bin filter=lfs diff=lfs merge=lfs -text\n' });
    const submodulesArchive = await buildTarball({ '.gitmodules': '[submodule "sub"]\n\tpath = sub\n' });
    const errorCases: Array<{
      name: string;
      repo: string;
      responder: typeof fetch;
      expectedCode: string;
    }> = [
      {
        name: 'Missing',
        repo: 'https://github.com/stashbase-org/missing',
        responder: async () => new Response('', { status: 404 }),
        expectedCode: 'PRIVATE_OR_NOT_FOUND',
      },
      {
        name: 'Upstream',
        repo: 'https://github.com/stashbase-org/upstream-err',
        responder: async () => new Response('Bad Gateway', { status: 502 }),
        expectedCode: 'DOWNLOAD_FAILED',
      },
      {
        name: 'Corrupt',
        repo: 'https://github.com/stashbase-org/corrupt',
        responder: async () => new Response(Buffer.from('not-a-gzip-tar'), { status: 200 }),
        expectedCode: 'INVALID_ARCHIVE',
      },
      {
        name: 'Lfs',
        repo: 'https://github.com/stashbase-org/lfs-repo',
        responder: async () => new Response(new Uint8Array(lfsArchive), { status: 200 }),
        expectedCode: 'UNSUPPORTED_LFS',
      },
      {
        name: 'Submodules',
        repo: 'https://github.com/stashbase-org/submod-repo',
        responder: async () => new Response(new Uint8Array(submodulesArchive), { status: 200 }),
        expectedCode: 'UNSUPPORTED_SUBMODULES',
      },
    ];

    for (const errCase of errorCases) {
      await assert.rejects(
        () =>
          createOnboardingWorkspace(
            {
              workspaceName: `Fail ${errCase.name}`,
              location: root,
              templates: [{ id: 'bad', name: errCase.name, repo: errCase.repo }],
            },
            {
              folderHome: () => root,
              fetch: errCase.responder,
              register: async (target) => {
                registered.push(target);
              },
              publish: publishStagedRepository,
              download: downloadGitHubSnapshot,
            },
          ),
        (err: unknown) => err instanceof GitHubImportError && err.code === errCase.expectedCode,
      );
      assert.equal(fs.existsSync(path.join(root, `Fail ${errCase.name}`)), false);
    }
    assert.deepEqual(
      fs.readdirSync(root).filter((entry) => entry.startsWith('.onboarding-staging-')),
      [],
    );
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
