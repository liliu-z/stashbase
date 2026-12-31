import '../__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { runWithFolderRoot } from '../folder.ts';
import { mountFileAssetRoutes } from './file-assets.ts';
import { closeStateDb } from '../state-db.ts';

async function harness(t: { after(fn: () => unknown): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-asset-failure-'));
  const app = express();
  app.use((_req, res, next) => {
    void runWithFolderRoot(root, () => new Promise<void>((resolve) => {
      res.once('close', resolve);
      next();
    })).catch(next);
  });
  mountFileAssetRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeStateDb();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { root, origin: `http://127.0.0.1:${address.port}` };
}

test('a file disappearing after asset admission returns an error and the server stays responsive', async (t) => {
  const { root, origin } = await harness(t);
  const target = path.join(await fs.promises.realpath(root), 'gone.png');
  fs.writeFileSync(target, 'image');
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, 'createReadStream', (...args: Parameters<typeof createReadStream>) => {
    if (String(args[0]) === target && fs.existsSync(target)) fs.unlinkSync(target);
    return createReadStream(...args);
  });
  const response = await fetch(`${origin}/asset/gone.png`);
  assert.equal(response.status, 404);
  fs.writeFileSync(path.join(root, 'okay.png'), 'still serving');
  assert.equal(await (await fetch(`${origin}/asset/okay.png`)).text(), 'still serving');
});

test('asset transfer retains Range support and allowed hidden-directory resources', async (t) => {
  const { root, origin } = await harness(t);
  fs.mkdirSync(path.join(root, '.images'));
  fs.writeFileSync(path.join(root, '.images', 'diagram.png'), '0123456789');
  const response = await fetch(`${origin}/asset/.images/diagram.png`, { headers: { range: 'bytes=2-4' } });
  assert.equal(response.status, 206);
  assert.equal(await response.text(), '234');
  assert.equal(response.headers.get('content-type'), 'image/png');
});

test('retired /asset-derived route returns 404 because DOCX previews render sources directly', async (t) => {
  const { root, origin } = await harness(t);
  fs.writeFileSync(path.join(root, 'document.docx'), 'DOCX source fixture');
  assert.equal((await fetch(`${origin}/asset-derived/document.docx`)).status, 404);
});


test('original media assets retain Range playback without conversion routes', async (t) => {
  const { root, origin } = await harness(t);
  fs.writeFileSync(path.join(root, 'movie.mp4'), '0123456789');
  const response = await fetch(`${origin}/asset/movie.mp4`, { headers: { range: 'bytes=2-4' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-type'), 'video/mp4');
  assert.equal(await response.text(), '234');
});

test('HEIC assets decode on demand without modifying disk and surface structured corrupt errors', async (t) => {
  const { root, origin } = await harness(t);
  const fixturePath = path.resolve(
    import.meta.dirname,
    '../../scripts/fixtures/manual-test/template/drop-files/whiteboard-photo.heic',
  );
  const original = fs.readFileSync(fixturePath);
  const target = path.join(root, 'whiteboard-photo.heic');
  fs.writeFileSync(target, original);

  const response = await fetch(`${origin}/asset/whiteboard-photo.heic`);
  if (process.platform === 'darwin') {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /^image\/(?:jpeg|png)$/u);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  } else {
    assert.ok(response.status === 200 || response.status === 501);
    if (response.status === 501) {
      const body = (await response.json()) as { code?: string };
      assert.equal(body.code, 'HEIC_CODEC_MISSING');
    }
  }
  assert.deepEqual(fs.readFileSync(target), original);

  fs.writeFileSync(path.join(root, 'corrupt.heic'), 'not a real heic');
  const bad = await fetch(`${origin}/asset/corrupt.heic`);
  assert.equal(bad.status, 422);
  assert.equal(((await bad.json()) as { code?: string }).code, 'HEIC_CORRUPT');
});

test('project assets serve supported types and exclude hidden and unknown files', async (t) => {
  const { root, origin } = await harness(t);
  for (const name of ['.env', '.env.local.js', '.git/config.json', '.hg/logo.png', '.stashbase/note.html', '.images/.secret.png', '.derived.html', 'unknown.bin']) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture');
    assert.equal((await fetch(origin + '/asset/' + name)).status, 404, name);
  }
  fs.writeFileSync(path.join(root, 'document.docx'), 'fixture');
  const response = await fetch(origin + '/asset/document.docx');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.equal(await response.text(), 'fixture');
});

test('asset paths cannot alias a protected directory', async (t) => {
  const { root, origin } = await harness(t);
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'logo.png'), 'fixture');
  fs.symlinkSync(path.join(root, '.git'), path.join(root, 'pictures'), 'junction');
  assert.equal((await fetch(origin + '/asset/pictures/logo.png')).status, 404);
});

test('a file disappearing before realpath validation returns 404 instead of 500', async (t) => {
  const { root, origin } = await harness(t);
  const target = path.join(root, 'vanishing.png');
  fs.writeFileSync(target, 'image');
  const realpath = fs.promises.realpath;
  let removed = false;
  t.mock.method(fs.promises, 'realpath', (candidate: fs.PathLike, ...rest: unknown[]) => {
    if (!removed && String(candidate).endsWith('vanishing.png') && fs.existsSync(target)) {
      removed = true;
      fs.unlinkSync(target);
    }
    return (realpath as (...args: unknown[]) => Promise<string>)(candidate, ...rest);
  });
  const response = await fetch(`${origin}/asset/vanishing.png`);
  assert.equal(response.status, 404);
  assert.equal(removed, true);
});
