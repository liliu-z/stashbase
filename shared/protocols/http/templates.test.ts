import assert from 'node:assert/strict';
import { test } from 'node:test';

import { templateIndexSchema, templateModuleSchema } from './templates.ts';

const MODULE = {
  category: 'writing',
  description: 'Turn work notes and ideas into LinkedIn posts that sound like you.',
  dir: 'linkedin-posts',
  id: 'linkedin-posts',
  name: 'LinkedIn Posts',
  archive: 'https://assets.stashbase.ai/modules/linkedin-posts-abc123.tar.gz',
};

test('carries a module that publishes only its required fields', () => {
  const parsed = templateModuleSchema.parse(MODULE);
  assert.equal(parsed.screenshot, undefined);
  assert.equal(parsed.author, undefined);
});

test('ignores a field a newer templates index publishes', () => {
  // Additive-only: an index published by a newer catalog must still read here,
  // or shipping one field would break every older build.
  const parsed = templateModuleSchema.parse({ ...MODULE, difficulty: 'beginner' });
  assert.equal('difficulty' in parsed, false);
});

test('refuses an offline error envelope without a catalog', () => {
  assert.equal(templateIndexSchema.safeParse({ error: 'offline' }).success, false);
});

test('refuses the whole index when one module is unusable', () => {
  const index = templateIndexSchema.safeParse({
    modules: [MODULE, { ...MODULE, id: '   ' }],
  });
  assert.equal(index.success, false);
});

test('refuses an index longer than a shelf a reader browses', () => {
  const modules = Array.from({ length: 501 }, (_unused, index) => ({
    ...MODULE,
    dir: `mod-${index}`,
    id: `mod-${index}`,
  }));
  assert.equal(templateIndexSchema.safeParse({ modules }).success, false);
  assert.equal(
    templateIndexSchema.safeParse({ modules: modules.slice(0, 500) }).success,
    true,
  );
});

test('refuses reserved root directory names and invalid source URLs', () => {
  for (const dir of ['context', 'workflows', 'README.md', 'AGENTS.md', '../escape']) {
    assert.equal(templateModuleSchema.safeParse({ ...MODULE, dir }).success, false);
  }
  for (const sourceUrl of ['plain text', 'http://github.com/liliu-z/stashbase', 'https://user:pass@github.com/x']) {
    assert.equal(templateModuleSchema.safeParse({ ...MODULE, sourceUrl }).success, false);
  }
  for (const authorUrl of ['plain text', 'http://example.com', 'https://user:pass@example.com/a']) {
    assert.equal(templateModuleSchema.safeParse({ ...MODULE, authorUrl }).success, false);
  }
  assert.equal(
    templateModuleSchema.safeParse({
      ...MODULE,
      author: 'Alex Chen',
      authorUrl: 'https://github.com/alexchen',
      sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
    }).success,
    true,
  );
});

test('reads a catalog without a version gate in publisher order with one cover per module', () => {
  const cover = 'https://assets.stashbase.ai/covers/linkedin-posts-abc123.png';
  const parsed = templateIndexSchema.safeParse({
    modules: [
      { ...MODULE, screenshot: cover },
      { ...MODULE, id: 'paper-notes', dir: 'paper-notes', name: 'Paper Notes' },
    ],
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data.modules.map((entry) => entry.id), ['linkedin-posts', 'paper-notes']);
  assert.equal(parsed.data.modules[0]?.screenshot, cover);
});

test('accepts optional welcome-card placement and safe dashboard path', () => {
  const parsed = templateModuleSchema.safeParse({
    ...MODULE,
    placement: 'welcome-card',
    dashboard: 'index.html',
  });
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.placement, 'welcome-card');
    assert.equal(parsed.data.dashboard, 'index.html');
  }
  assert.equal(
    templateModuleSchema.safeParse({ ...MODULE, dashboard: '../escape.html' }).success,
    false,
  );
  assert.equal(
    templateModuleSchema.safeParse({ ...MODULE, dashboard: 'index.html](https://evil.example)' }).success,
    false,
  );
  assert.equal(
    templateModuleSchema.safeParse({ ...MODULE, dashboard: 'notes.md' }).success,
    false,
  );
  // Unknown future placement values degrade cleanly to undefined (shelf) for forward compatibility.
  const futurePlacement = templateModuleSchema.safeParse({ ...MODULE, placement: 'future-banner' });
  assert.equal(futurePlacement.success, true);
  if (futurePlacement.success) {
    assert.equal(futurePlacement.data.placement, undefined);
  }
});

test('accepts catalog onboarding focus options and per-module recommendation metadata tolerantly', () => {
  const parsed = templateIndexSchema.safeParse({
    onboarding: {
      focusOptions: [
        { id: 'building-in-public', label: 'Building in public', icon: 'megaphone', extra: true },
        { id: 'future-focus', label: 'Future focus', icon: 'unknown-future-icon' },
      ],
      futureFlag: true,
    },
    modules: [
      {
        ...MODULE,
        onboarding: {
          primary: ['building-in-public', 'future-focus'],
          secondary: ['research-analysis'],
          keywords: ['linkedin', 'ghostwriter'],
          futureWeight: 10,
        },
      },
    ],
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;
  assert.deepEqual(parsed.data.onboarding, {
    focusOptions: [
      { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
      { id: 'future-focus', label: 'Future focus', icon: undefined },
    ],
  });
  assert.deepEqual(parsed.data.modules[0]?.onboarding, {
    primary: ['building-in-public', 'future-focus'],
    secondary: ['research-analysis'],
    keywords: ['linkedin', 'ghostwriter'],
  });
});
