import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stageBaseTemplateFromArchiveUrl, stageModuleFromArchiveUrl } from '../../server/module-archive.ts';
import { templateIndexSchema } from '../../shared/protocols/http/templates.ts';
import { checkModulesDirectory } from './check.ts';
import { packModules } from './pack.ts';

async function listen(app: express.Express): Promise<{ server: HttpServer; port: number }> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { server, port: address.port };
}

test('checkModulesDirectory validates the repository modules and packModules emits a valid CDN bundle', async (t) => {
  const checked = checkModulesDirectory(path.resolve('modules'));
  assert.deepEqual(checked.errors, []);
  assert.ok(checked.base, '_base starter template should be validated');
  assert.ok(checked.onboarding, 'onboarding.json focus options should be validated');
  assert.equal(checked.onboarding.focusOptions.length, 8);
  assert.deepEqual(
    checked.modules.map((mod) => mod.id),
    [
      'file-organizer',
      'research-analyst',
      'linkedin-ghostwriter',
      'story-architect',
      'study-tutor',
      'career-partner',
      'humanizer',
      'blog-writer',
      'data-analyst',
      'report-drafter',
      'client-coordinator',
      'systems-architect',
      'standard-reviewer',
      'christmas-card',
    ],
  );

  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-pack-modules-'));
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-stage-modules-'));
  const cdnApp = express();
  cdnApp.use(express.static(outDir));
  const cdn = await listen(cdnApp);
  const cdnBase = `http://127.0.0.1:${cdn.port}`;
  process.env.STASHBASE_TEMPLATES_INDEX_URL = `${cdnBase}/modules.json`;

  t.after(async () => {
    delete process.env.STASHBASE_TEMPLATES_INDEX_URL;
    await new Promise<void>((resolve) => cdn.server.close(() => resolve()));
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(stageDir, { recursive: true, force: true });
  });

  const packed = await packModules({
    modulesRoot: path.resolve('modules'),
    outDir,
    cdnBaseUrl: cdnBase,
  });

  const parsedIndex = templateIndexSchema.safeParse(packed);
  assert.equal(parsedIndex.success, true);
  assert.ok(packed.base?.archive, 'packed index should include _base archive');
  assert.equal(packed.onboarding?.focusOptions.length, 8);

  const stagedBase = await stageBaseTemplateFromArchiveUrl(
    packed.base.archive,
    path.join(stageDir, '_base'),
    new AbortController().signal,
  );
  assert.deepEqual(stagedBase.manifest.emptyDirs ?? [], []);
  assert.deepEqual(stagedBase.manifest.shortcuts, [{ id: 'set-me-up', label: 'Set me up' }]);
  const baseEntries = (await fs.readdir(stagedBase.stagedDir)).sort();
  assert.equal(baseEntries.includes('base.json'), false, 'base.json must be stripped after validation');
  assert.equal(baseEntries.includes('AGENTS.md'), true);
  assert.equal(baseEntries.includes('README.md'), true);
  assert.deepEqual(await fs.readdir(path.join(stagedBase.stagedDir, 'context')), ['me.md']);

  const linkedin = packed.modules.find((mod) => mod.id === 'linkedin-ghostwriter');
  assert.ok(linkedin?.archive);
  assert.ok(linkedin?.screenshot);
  assert.deepEqual(linkedin.onboarding?.primary, ['social-content']);

  const staged = await stageModuleFromArchiveUrl(
    linkedin.archive,
    linkedin.id,
    path.join(stageDir, 'linkedin-ghostwriter'),
    new AbortController().signal,
  );
  assert.equal(staged.manifest.dir, 'linkedin-ghostwriter');
  const entries = (await fs.readdir(staged.stagedDir)).sort();
  assert.equal(entries.includes('module.json'), false, 'module.json must be stripped after validation');
  assert.equal(entries.some((name) => /^cover\./i.test(name)), false, 'cover image must not be staged into user projects');
  assert.equal(entries.includes('AGENTS.md'), true);

  const christmasCard = packed.modules.find((mod) => mod.id === 'christmas-card');
  assert.ok(christmasCard?.archive);
  assert.ok(christmasCard?.screenshot);
  assert.equal(christmasCard.placement, 'welcome-card');

  const stagedChristmasCard = await stageModuleFromArchiveUrl(
    christmasCard.archive,
    christmasCard.id,
    path.join(stageDir, 'christmas-card'),
    new AbortController().signal,
  );
  assert.equal(stagedChristmasCard.manifest.dir, 'christmas-card');
  assert.equal(stagedChristmasCard.manifest.placement, 'welcome-card');
  const cardEntries = (await fs.readdir(stagedChristmasCard.stagedDir)).sort();
  assert.equal(cardEntries.includes('module.json'), false, 'module.json must be stripped after validation');
  assert.equal(cardEntries.some((name) => /^cover\./i.test(name)), false, 'cover image must not be staged into user projects');
  assert.equal(cardEntries.includes('AGENTS.md'), true);
  assert.equal(cardEntries.includes('index.html'), true);
  assert.deepEqual(
    (await fs.readdir(path.join(stagedChristmasCard.stagedDir, 'assets'))).sort(),
    ['bgm.mp3', 'card.json'],
  );
});

test('a published module archive with additive manifest metadata still stages successfully', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-module-compatibility-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modulesRoot = path.join(root, 'modules');
  const moduleDir = path.join(modulesRoot, 'christmas-card');
  await fs.cp(path.resolve('modules/christmas-card'), moduleDir, { recursive: true });
  const manifestPath = path.join(moduleDir, 'module.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, futureMetadata: { featured: true } }));

  const outDir = path.join(root, 'cdn');
  const packed = await packModules({ modulesRoot, outDir });
  assert.equal(packed.modules.length, 1);
  const archive = packed.modules[0].archive;
  const archiveBytes = await fs.readFile(path.join(outDir, 'modules', path.basename(new URL(archive).pathname)));
  const staged = await stageModuleFromArchiveUrl(
    archive,
    'christmas-card',
    path.join(root, 'stage'),
    new AbortController().signal,
    async () => new Response(new Uint8Array(archiveBytes), { status: 200 }),
  );
  assert.equal(staged.manifest.placement, 'welcome-card');
  assert.equal('futureMetadata' in staged.manifest, false);
  assert.ok((await fs.stat(path.join(staged.stagedDir, 'index.html'))).isFile());
});

test('checkModulesDirectory rejects oversized audio assets inside a module', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-audio-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modDir = path.join(root, 'music-demo');
  await fs.mkdir(path.join(modDir, 'assets'), { recursive: true });
  await fs.writeFile(
    path.join(modDir, 'module.json'),
    JSON.stringify({
      id: 'music-demo',
      name: 'Music Demo',
      category: 'seasonal',
      description: 'Audio validation test.',
      about: 'Validates audio file size limits.',
      dir: 'music-demo',
    }),
  );
  await fs.writeFile(path.join(modDir, 'AGENTS.md'), '# Music Demo\n');
  await fs.writeFile(path.join(modDir, 'assets', 'too-big.mp3'), Buffer.alloc(512 * 1024 + 1));

  const checked = checkModulesDirectory(root);
  assert.equal(
    checked.errors.some((err) => err.includes('music-demo/assets/too-big.mp3') && err.includes('audio exceeds')),
    true,
  );
});

test('checkModulesDirectory validates onboarding.json icons and cross-checks module focus IDs', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-onboarding-check-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(root, 'onboarding.json'),
    JSON.stringify({
      focusOptions: [
        { id: 'writing', label: 'Writing', icon: 'pen-line' },
        { id: 'bad-icon', label: 'Bad Icon', icon: 'not-a-real-icon' },
      ],
    }),
  );
  const modDir = path.join(root, 'demo-writer');
  await fs.mkdir(modDir, { recursive: true });
  await fs.writeFile(
    path.join(modDir, 'module.json'),
    JSON.stringify({
      id: 'demo-writer',
      name: 'Demo Writer',
      category: 'writing',
      description: 'Writes drafts.',
      about: 'About demo writer.',
      dir: 'demo-writer',
      onboarding: {
        primary: ['writing', 'missing-focus'],
        secondary: ['writing'],
      },
    }),
  );
  await fs.writeFile(path.join(modDir, 'AGENTS.md'), '# Demo Writer\n');

  const checked = checkModulesDirectory(root);
  assert.equal(
    checked.errors.some((err) => err.includes('onboarding.json [focusOptions.1.icon]')),
    true,
  );
  assert.equal(
    checked.errors.some((err) => err.includes('onboarding.primary references unknown focus "missing-focus"')),
    true,
  );
  assert.equal(
    checked.errors.some((err) => err.includes('cannot appear in both onboarding.primary and onboarding.secondary')),
    true,
  );
});
