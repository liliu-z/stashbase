import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  packPublishedWebArchive,
  resolvePublishedWebVersion,
} from './publish-published-web.ts';

test('resolvePublishedWebVersion uses release tag, explicit override, or commit-qualified version', () => {
  assert.equal(
    resolvePublishedWebVersion({
      manifestVersion: '2.22.26',
      env: { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.22.27' },
    }),
    '2.22.27',
  );
  assert.equal(
    resolvePublishedWebVersion({
      manifestVersion: '2.22.26',
      explicitVersion: 'v2.22.26-rc.1',
      env: {},
    }),
    '2.22.26-rc.1',
  );
  assert.equal(
    resolvePublishedWebVersion({
      manifestVersion: '2.22.26',
      env: { GITHUB_REF_TYPE: 'branch', GITHUB_REF_NAME: 'feat/project-publish' },
      shortCommit: 'abcd1234',
    }),
    '2.22.26-abcd1234',
  );
});

test('packPublishedWebArchive creates a flat tar.gz with index.html, manifest, and __viewer/', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-pubweb-test-'));
  try {
    const bundleDir = path.join(tmp, 'bundle');
    const outDir = path.join(tmp, 'out');
    const extractDir = path.join(tmp, 'extract');
    fs.mkdirSync(path.join(bundleDir, '__viewer', 'assets'), { recursive: true });
    fs.mkdirSync(path.join(bundleDir, '__viewer', 'pdfjs-assets'), { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(extractDir, { recursive: true });

    fs.writeFileSync(path.join(bundleDir, 'index.html'), '<!doctype html><title>SB</title>\n');
    fs.writeFileSync(
      path.join(bundleDir, 'viewer-manifest.json'),
      JSON.stringify({
        assetPrefix: '/__viewer/',
        builtAt: '2026-12-29T15:00:00.000Z',
        entryHtml: 'index.html',
        version: '2.22.26',
      }),
    );
    fs.writeFileSync(path.join(bundleDir, '__viewer', 'assets', 'app.js'), 'console.log(1);\n');
    fs.writeFileSync(path.join(bundleDir, '__viewer', 'pdfjs-assets', 'cmap.bcmap'), 'ok');

    const { archivePath, metadata } = packPublishedWebArchive({
      bundleDir,
      version: '2.22.26-abcd1234',
      cdnBaseUrl: 'https://assets.stashbase.ai',
      commit: 'abcd1234deadbeef',
      outDir,
    });

    assert.equal(metadata.asset, 'v2.22.26-abcd1234.tar.gz');
    assert.equal(
      metadata.url,
      'https://assets.stashbase.ai/published-web/v2.22.26-abcd1234.tar.gz',
    );
    assert.match(metadata.sha256, /^[0-9a-f]{64}$/u);
    assert.ok(metadata.sizeBytes > 0);

    execFileSync('tar', ['-xzf', archivePath, '-C', extractDir]);
    assert.ok(fs.existsSync(path.join(extractDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(extractDir, 'viewer-manifest.json')));
    assert.ok(fs.existsSync(path.join(extractDir, '__viewer', 'assets', 'app.js')));
    assert.ok(fs.existsSync(path.join(extractDir, '__viewer', 'pdfjs-assets', 'cmap.bcmap')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
