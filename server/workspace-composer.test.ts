import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { OnboardingWorkspaceCreateError } from './onboarding-error.ts';
import { composeWorkspace } from './workspace-composer.ts';
import { createOnboardingWorkspace, type OnboardingWorkspaceDeps } from './workspace-onboarding.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(baseDir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('composeWorkspace writes all root files and keeps module files byte-identical', async () => {
  const root = makeTempDir('stashbase-composer-basic-');
  try {
    const moduleDir = path.join(root, 'modules', 'Software Architect');
    const originalAgents = '# Software Architect\r\n\r\nDesign modular software systems.\r\n';
    const originalSpec = 'Exact bytes\nwith\ttabs and spaces.\n';
    writeFiles(moduleDir, {
      'AGENTS.md': originalAgents,
      'workflows/design.md': '# Design Workflow\n\nPlan modules.\n',
      'index.html': '<!doctype html><h1>Architecture Diagram</h1>',
      'assets/data.bin': originalSpec,
    });

    const result = await composeWorkspace(
      root,
      [
        {
          id: 'software-architect',
          name: 'Software Architect',
          folder: 'Software Architect',
          repo: 'https://github.com/stashbase-org/template-software-architect',
        },
      ],
      {
        interests: ['building-in-public', 'developer'],
        goals: ['document-software-architecture'],
        otherInterest: 'local-first apps',
      },
      { workspaceName: 'Builder Studio' },
    );

    assert.deepEqual(result.rootFiles, [
      'AGENTS.md',
      'CLAUDE.md',
      'context/profile.md',
      'workflows/setup.md',
      'index.html',
      'stashbase.modules.json',
    ]);

    assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
    assert.equal(fs.statSync(path.join(root, 'context', 'work')).isDirectory(), true);
    assert.equal(fs.statSync(path.join(root, 'past-work')).isDirectory(), true);

    // Module files are untouched byte-for-byte.
    assert.equal(fs.readFileSync(path.join(moduleDir, 'AGENTS.md'), 'utf8'), originalAgents);
    assert.equal(fs.readFileSync(path.join(moduleDir, 'assets', 'data.bin'), 'utf8'), originalSpec);

    const rootAgents = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(rootAgents, /Interested in: Building in Public, Developer \/ Software Engineer/);
    assert.match(rootAgents, /Goals: Document software architecture/);
    assert.match(rootAgents, /Focus note: local-first apps/);
    assert.match(rootAgents, /\| Software Architect \| `modules\/Software Architect\/` \| Design Workflow \| \[AGENTS\.md\]\(modules\/Software%20Architect\/AGENTS\.md\) \|/);
    assert.match(rootAgents, /skip any question already answered in root `context\/profile\.md`/);
    assert.match(rootAgents, /Root "My standing instructions" override module instructions\./);
    assert.match(rootAgents, /Cross-module tasks may READ across modules but only WRITE inside the owning module/);
    assert.match(rootAgents, /Replies link edited files with workspace-root-relative paths\./);
    assert.match(rootAgents, /## My standing instructions/);

    const rootProfile = fs.readFileSync(path.join(root, 'context', 'profile.md'), 'utf8');
    assert.match(rootProfile, /- Interested in: Building in Public, Developer \/ Software Engineer/);

    const setupMd = fs.readFileSync(path.join(root, 'workflows', 'setup.md'), 'utf8');
    assert.match(setupMd, /skip any question already answered in \[profile\.md\]\(\.\.\/context\/profile\.md\)/);
    assert.match(setupMd, /Software Architect/);

    const manifest = JSON.parse(
      fs.readFileSync(path.join(root, 'stashbase.modules.json'), 'utf8'),
    ) as { version: number; modules: Array<{ id: string; guide: string | null; dashboard: string | null }> };
    assert.equal(manifest.version, 1);
    assert.equal(manifest.modules[0]?.id, 'software-architect');
    assert.equal(manifest.modules[0]?.guide, 'AGENTS.md');
    assert.equal(manifest.modules[0]?.dashboard, 'index.html');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('composeWorkspace falls back to convention when stashbase-module.json is absent, even with minimal files', async () => {
  const root = makeTempDir('stashbase-composer-convention-');
  try {
    writeFiles(path.join(root, 'modules', 'Minimal Module'), {
      'README.md': '# Minimal\n',
    });

    const result = await composeWorkspace(root, [
      {
        id: 'minimal-module',
        name: 'Minimal Module',
        folder: 'Minimal Module',
        repo: 'https://github.com/stashbase-org/minimal-module',
        description: 'Fallback description from gallery.',
      },
    ]);

    assert.equal(result.modules[0]?.guide, 'README.md');
    assert.equal(result.modules[0]?.dashboard, null);
    assert.equal(result.modules[0]?.description, 'Fallback description from gallery.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('composeWorkspace rejects malicious manifest paths (traversal, absolute, symlinks)', async (t) => {
  const root = makeTempDir('stashbase-composer-malicious-');
  try {
    const outsideDir = path.join(root, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.md'), 'secret', 'utf8');

    for (const badManifest of [
      { guide: '../outside/secret.md' },
      { dashboard: '/etc/passwd' },
      { workflows: [{ when: 'Evil', path: '..\\..\\secret.md' }] },
      { unknownField: 'not-allowed' },
    ]) {
      const modDir = path.join(root, 'modules', 'Bad');
      fs.rmSync(modDir, { recursive: true, force: true });
      writeFiles(modDir, {
        'stashbase-module.json': JSON.stringify(badManifest),
      });
      await assert.rejects(
        () =>
          composeWorkspace(root, [
            {
              id: 'bad',
              name: 'Bad',
              folder: 'Bad',
              repo: 'https://github.com/stashbase-org/bad',
            },
          ]),
        (err: unknown) => err instanceof OnboardingWorkspaceCreateError && err.stage === 'composition',
      );
    }

    // Symlink / junction check: a symlink inside the module directory must be rejected.
    const symlinkModDir = path.join(root, 'modules', 'Symlinked');
    fs.mkdirSync(symlinkModDir, { recursive: true });
    const linkTarget = path.join(symlinkModDir, 'linked');
    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideDir, linkTarget, process.platform === 'win32' ? 'junction' : 'dir');
      createdRealSymlink = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err;
      fs.mkdirSync(linkTarget, { recursive: true });
      fs.writeFileSync(path.join(linkTarget, 'secret.md'), 'secret', 'utf8');
      const realLstat = fs.promises.lstat.bind(fs.promises);
      t.mock.method(fs.promises, 'lstat', async (targetPath: fs.PathLike) => {
        const stat = await realLstat(targetPath);
        if (path.resolve(String(targetPath)) === path.resolve(linkTarget)) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
            isSymbolicLink: () => true,
          });
        }
        return stat;
      });
    }
    fs.writeFileSync(
      path.join(symlinkModDir, 'stashbase-module.json'),
      JSON.stringify({ guide: 'linked/secret.md' }),
      'utf8',
    );
    await assert.rejects(
      () =>
        composeWorkspace(root, [
          {
            id: 'symlinked',
            name: 'Symlinked',
            folder: 'Symlinked',
            repo: 'https://github.com/stashbase-org/symlinked',
          },
        ]),
      (err: unknown) => err instanceof OnboardingWorkspaceCreateError && err.stage === 'composition',
    );
    if (!createdRealSymlink) {
      t.mock.restoreAll();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('composeWorkspace escapes HTML in root index.html hub', async () => {
  const root = makeTempDir('stashbase-composer-html-');
  try {
    writeFiles(path.join(root, 'modules', 'XssMod'), {
      'stashbase-module.json': JSON.stringify({
        name: '<script>alert(1)</script> & Co',
        description: 'Avoid <img src=x onerror=alert(2)> in descriptions',
        guide: 'AGENTS.md',
      }),
      'AGENTS.md': '# Safe\n',
    });

    await composeWorkspace(
      root,
      [
        {
          id: 'xss-mod',
          name: '<script>alert(1)</script>',
          folder: 'XssMod',
          repo: 'https://github.com/stashbase-org/xss-mod',
        },
      ],
      undefined,
      { workspaceName: '<Title> & "Hub"' },
    );

    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('<img src=x'), false);
    assert.match(html, /&lt;Title&gt; &amp; &quot;Hub&quot;/);
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; Co/);
    assert.match(html, /&lt;img src=x onerror=alert\(2\)&gt;/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('composeWorkspace is idempotent on re-run and preserves standing instructions, profile, and user files', async () => {
  const root = makeTempDir('stashbase-composer-idempotent-');
  try {
    writeFiles(path.join(root, 'modules', 'Module A'), {
      'AGENTS.md': '# Module A\n\nFirst module.\n',
    });

    await composeWorkspace(
      root,
      [
        {
          id: 'module-a',
          name: 'Module A',
          folder: 'Module A',
          repo: 'https://github.com/stashbase-org/module-a',
        },
      ],
      {
        interests: ['building-in-public'],
        goals: ['write-linkedin-posts'],
        otherInterest: 'developer notes',
      },
    );

    // Simulate user edits to standing instructions, profile, context/work, and past-work.
    const agentsPath = path.join(root, 'AGENTS.md');
    const originalAgents = fs.readFileSync(agentsPath, 'utf8');
    const updatedAgents = originalAgents.replace(
      /<!-- Add only explicit user instructions[\s\S]*$/,
      '* Always use short, direct sentences.\n* Never use emojis.\n',
    );
    fs.writeFileSync(agentsPath, updatedAgents, 'utf8');
    fs.writeFileSync(path.join(root, 'context', 'profile.md'), '# Profile\n\nCustom user bio.\n', 'utf8');
    fs.writeFileSync(path.join(root, 'context', 'work', 'roadmap.md'), 'Q1 Launch\n', 'utf8');
    fs.writeFileSync(path.join(root, 'past-work', 'post-1.md'), 'Original post.\n', 'utf8');

    // Add Module B and re-run composeWorkspace without seed.
    writeFiles(path.join(root, 'modules', 'Module B'), {
      'AGENTS.md': '# Module B\n\nSecond module.\n',
      'index.html': '<h1>Module B Dashboard</h1>',
    });

    await composeWorkspace(root, [
      {
        id: 'module-a',
        name: 'Module A',
        folder: 'Module A',
        repo: 'https://github.com/stashbase-org/module-a',
      },
      {
        id: 'module-b',
        name: 'Module B',
        folder: 'Module B',
        repo: 'https://github.com/stashbase-org/module-b',
      },
    ]);

    const regeneratedAgents = fs.readFileSync(agentsPath, 'utf8');
    assert.match(regeneratedAgents, /Module A/);
    assert.match(regeneratedAgents, /Module B/);
    assert.match(regeneratedAgents, /### Who this workspace is for/);
    assert.match(regeneratedAgents, /- Interested in: Building in Public/);
    assert.match(regeneratedAgents, /\* Always use short, direct sentences\./);
    assert.match(regeneratedAgents, /\* Never use emojis\./);
    assert.equal(
      fs.readFileSync(path.join(root, 'context', 'profile.md'), 'utf8'),
      '# Profile\n\nCustom user bio.\n',
    );
    assert.equal(fs.readFileSync(path.join(root, 'context', 'work', 'roadmap.md'), 'utf8'), 'Q1 Launch\n');
    assert.equal(fs.readFileSync(path.join(root, 'past-work', 'post-1.md'), 'utf8'), 'Original post.\n');
    assert.match(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), /Module B/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('createOnboardingWorkspace handles colliding template folder names under modules/', async () => {
  const root = makeTempDir('stashbase-composer-collisions-');
  const registered: string[] = [];
  const deps: OnboardingWorkspaceDeps = {
    folderHome: () => root,
    assertAvailable: () => {},
    register: async (target) => {
      registered.push(target);
    },
    acquireModules: async (moduleIds, stagingRoot) =>
      moduleIds.map((id) => {
        const stagedDir = path.join(stagingRoot, id);
        writeFiles(stagedDir, {
          'AGENTS.md': `# ${id}\n\nNotes for ${id}.\n`,
        });
        return { id, stagedDir };
      }),
  };
  try {
    const result = await createOnboardingWorkspace(
      {
        workspaceName: 'Collision Test',
        location: root,
        templates: [
          {
            id: 'writer-one',
            name: 'Writing Kit',
            dir: 'writer-one',
          },
          {
            id: 'writer-two',
            name: 'writing kit',
            dir: 'writer-two',
          },
        ],
      },
      deps,
    );

    assert.deepEqual(
      result.copiedTemplates.map((item) => item.relativePath),
      ['modules/Writing Kit', 'modules/writing kit-2'],
    );
    assert.match(
      fs.readFileSync(path.join(result.path, 'modules', 'Writing Kit', 'AGENTS.md'), 'utf8'),
      /writer-one/,
    );
    assert.match(
      fs.readFileSync(path.join(result.path, 'modules', 'writing kit-2', 'AGENTS.md'), 'utf8'),
      /writer-two/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('composeWorkspace integrates the scratchpad SEO Article Writer manifest with convention modules', async () => {
  const root = makeTempDir('stashbase-composer-seo-');
  const seoSource = path.resolve(process.cwd(), 'scratchpad', 'template-seo-article-writer');
  try {
    fs.cpSync(seoSource, path.join(root, 'modules', 'SEO Article Writer'), { recursive: true });
    writeFiles(path.join(root, 'modules', 'LinkedIn Ghostwriter'), {
      'AGENTS.md': '# LinkedIn Ghostwriter\n\nTurn work notes into LinkedIn posts.\n',
      'workflows/setup.md': '# Setup\n\n1. Ask about target audience.\n',
      'index.html': '<h1>LinkedIn Dashboard</h1>',
    });

    const composed = await composeWorkspace(
      root,
      [
        {
          id: 'seo-article-writer',
          name: 'SEO Article Writer',
          folder: 'SEO Article Writer',
          repo: 'https://github.com/stashbase-org/template-seo-article-writer',
        },
        {
          id: 'linkedin-ghostwriter',
          name: 'LinkedIn Ghostwriter',
          folder: 'LinkedIn Ghostwriter',
          repo: 'https://github.com/stashbase-org/template-linkedin-ghostwriter',
        },
      ],
      {
        interests: ['seo-blog', 'building-in-public'],
        goals: ['write-seo-articles', 'write-linkedin-posts'],
        otherInterest: '',
      },
      { workspaceName: 'Growth Workspace' },
    );

    const seoModule = composed.modules.find((m) => m.id === 'seo-article-writer');
    assert.ok(seoModule);
    assert.equal(seoModule.guide, 'AGENTS.md');
    assert.equal(seoModule.setupWorkflow, 'workflows/setup.md');
    assert.equal(seoModule.dashboard, 'index.html');
    assert.equal(seoModule.workflows?.length, 3);

    const agentsMd = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(agentsMd, /SEO Article Writer/);
    assert.match(agentsMd, /Create a keyword\/topic brief or article outline/);
    assert.match(agentsMd, /LinkedIn Ghostwriter/);

    const setupMd = fs.readFileSync(path.join(root, 'workflows', 'setup.md'), 'utf8');
    assert.match(setupMd, /\.\.\/modules\/SEO%20Article%20Writer\/workflows\/setup\.md/);
    assert.match(setupMd, /\.\.\/modules\/LinkedIn%20Ghostwriter\/workflows\/setup\.md/);

    const hubHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.match(hubHtml, /modules\/SEO%20Article%20Writer\/AGENTS\.md/);
    assert.match(hubHtml, /modules\/SEO%20Article%20Writer\/index\.html/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
