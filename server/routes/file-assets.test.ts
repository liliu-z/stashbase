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
  const target = path.join(root, 'gone.png');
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

test('HEIC assets are served verbatim as image/heic without modifying source bytes', async (t) => {
  const { root, origin } = await harness(t);
  const rawBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
  fs.writeFileSync(path.join(root, 'whiteboard.heic'), rawBytes);
  const response = await fetch(`${origin}/asset/whiteboard.heic`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/heic');
  const received = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(received, rawBytes);
  assert.deepEqual(fs.readFileSync(path.join(root, 'whiteboard.heic')), rawBytes);
});
