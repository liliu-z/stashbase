import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { GitHubImportError, publishStagedRepository } from './github-import.ts';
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

test('createOnboardingWorkspace creates an empty workspace when no templates are selected', async () => {
  const root = makeTempDir('stashbase-onboard-empty-');
  const registered: string[] = [];
  try {
    const result = await createOnboardingWorkspace(
      { workspaceName: 'My Workspace', location: root, templates: [] },
      fakeDeps(root, registered, {}),
    );
    assert.equal(result.workspaceName, 'My Workspace');
    assert.deepEqual(result.copiedTemplates, []);
    assert.equal(fs.statSync(result.path).isDirectory(), true);
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace copies one template directly into the workspace preserving structure', async () => {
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
          'index.html': '<h1>Dashboard</h1>',
          '.stashbase/meta.json': '{"template":"linkedin"}',
          'guides/voice.md': 'Write clearly.',
        },
      }),
    );

    assert.equal(result.copiedTemplates.length, 1);
    assert.equal(result.copiedTemplates[0]?.relativePath, '');
    assert.equal(
      fs.readFileSync(path.join(result.path, 'guides', 'voice.md'), 'utf8'),
      'Write clearly.',
    );
    assert.equal(
      fs.readFileSync(path.join(result.path, '.stashbase', 'meta.json'), 'utf8'),
      '{"template":"linkedin"}',
    );
    assert.deepEqual(registered, [result.path]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace isolates multiple templates in subfolders without collisions', async () => {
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
      },
      fakeDeps(root, registered, {
        'stashbase-org/template-linkedin-ghostwriter': {
          'README.md': '# LinkedIn\n',
          'index.html': '<h1>LinkedIn</h1>',
        },
        'stashbase-org/template-software-architect': {
          'README.md': '# Architect\n',
          'index.html': '<h1>Architect</h1>',
          'specs/system.md': 'Architecture notes',
        },
      }),
    );

    assert.equal(result.copiedTemplates.length, 2);
    assert.equal(
      fs.readFileSync(path.join(result.path, 'LinkedIn Ghostwriter', 'README.md'), 'utf8'),
      '# LinkedIn\n',
    );
    assert.equal(
      fs.readFileSync(path.join(result.path, 'Software Architect', 'README.md'), 'utf8'),
      '# Architect\n',
    );
    assert.equal(
      fs.readFileSync(path.join(result.path, 'Software Architect', 'specs', 'system.md'), 'utf8'),
      'Architecture notes',
    );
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

test('allocateTemplateSubfolderName deduplicates colliding template names cleanly', () => {
  const used = new Set<string>();
  assert.equal(allocateTemplateSubfolderName('Writing Kit', 'writing-1', used), 'Writing Kit');
  assert.equal(allocateTemplateSubfolderName('writing kit', 'writing-2', used), 'writing kit-2');
  assert.equal(allocateTemplateSubfolderName('Writing Kit', 'writing-3', used), 'Writing Kit-3');
});
