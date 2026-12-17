import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createSpeechModel } from './model.ts';

const bytes = Buffer.from('GGUF voice model fixture');
const part = { sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), url: 'https://model.example/pinned.gguf' };
const manifest = { sizeBytes: bytes.length, sha256: part.sha256, parts: [part] };
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i++) { if (await predicate()) return; await delay(5); }
  assert.fail('Model operation did not settle');
}

test('silent preparation shares one transfer; Stop persists, Resume ranges, and verified models are reused offline', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-model-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let paused = false;
  const ranges: (string | null)[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const range = new Headers(init?.headers).get('range');
    ranges.push(range);
    if (range) {
      assert.equal(range, 'bytes=4-');
      return new Response(bytes.subarray(4), { status: 206, headers: { 'Content-Range': `bytes 4-${bytes.length - 1}/${bytes.length}` } });
    }
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 4));
        init?.signal?.addEventListener('abort', () => controller.error(new Error('paused')), { once: true });
      },
    }));
  };
  const options = { root, paused: () => paused, setPaused: (value: boolean) => { paused = value; }, manifest, fetch, supported: true };
  const first = createSpeechModel(options);
  t.after(() => first.close());
  await first.initialize();
  assert.equal(first.status().phase, 'missing');
  assert.equal(ranges.length, 0, 'status reads must not download');
  await Promise.all([first.start(), first.start()]);
  await until(() => first.status().downloadedBytes === 4);
  assert.equal(ranges.length, 1);
  await first.command('stop');
  assert.equal(first.status().phase, 'paused');
  assert.equal(paused, true);
  await assert.rejects(fs.stat(path.join(root, `${manifest.sha256}.gguf`)), { code: 'ENOENT' });
  await first.close();
  const second = createSpeechModel(options);
  t.after(() => second.close());
  await second.start();
  assert.equal(second.status().phase, 'paused');
  assert.equal(ranges.length, 1, 'launch cannot undo an explicit Stop');
  await second.command('resume');
  await until(() => second.status().phase === 'ready');
  assert.deepEqual(await fs.readFile(second.path()!), bytes);
  const offline = createSpeechModel({ ...options, fetch: async () => { throw new Error('Offline'); } });
  t.after(() => offline.close());
  await offline.start();
  assert.equal(offline.status().phase, 'ready');
  assert.equal(offline.path(), second.path());
});

test('corrupt model bytes never publish and explicit retry downloads a fresh verified file', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-corrupt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let good = false;
  const model = createSpeechModel({ root, manifest, paused: () => false, setPaused() {}, supported: true,
    fetch: async () => new Response(good ? bytes : Buffer.alloc(bytes.length)),
  });
  t.after(() => model.close());
  await model.start();
  await until(() => model.status().phase === 'failed');
  assert.equal(model.path(), null);
  assert.deepEqual(await fs.readdir(root), []);
  good = true;
  await model.command('retry');
  await until(() => model.status().phase === 'ready');
  assert.deepEqual(await fs.readFile(model.path()!), bytes);
});

test('a resumed response with an incorrect range cannot append or publish bytes', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-range-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, `${manifest.sha256}.gguf.partial`), bytes.subarray(0, 4));
  const model = createSpeechModel({ root, manifest, paused: () => false, setPaused() {}, supported: true,
    fetch: async () => new Response(bytes, { status: 206, headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` } }),
  });
  t.after(() => model.close());
  await model.start();
  await until(() => model.status().phase === 'failed');
  assert.equal(model.path(), null);
  assert.deepEqual(await fs.readFile(path.join(root, `${manifest.sha256}.gguf.partial`)), bytes.subarray(0, 4));
});

const chunks = [bytes.subarray(0, 9), bytes.subarray(9, 18), bytes.subarray(18)];
const splitManifest = {
  ...manifest,
  parts: chunks.map((chunk, i) => ({
    url: `https://model.example/part-${i + 1}.bin`,
    sizeBytes: chunk.length,
    sha256: createHash('sha256').update(chunk).digest('hex'),
  })),
};

async function splitFixture(t: test.TestContext, fetch: typeof globalThis.fetch, prefix = 0, sha256 = manifest.sha256) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-parts-'));
  const partial = path.join(root, `${sha256}.gguf.partial`);
  if (prefix) await fs.writeFile(partial, bytes.subarray(0, prefix));
  const model = createSpeechModel({
    root, manifest: { ...splitManifest, sha256 }, supported: true, paused: () => false, setPaused() {}, fetch,
  });
  t.after(async () => {
    await model.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  await model.start();
  return { model, partial };
}

test('an existing GGUF prefix resumes inside part two using local offsets, then requests the entire last part', async (t) => {
  const calls: [string, string | null][] = [];
  const { model } = await splitFixture(t, async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('accept-encoding'), 'identity');
    assert.equal(init?.redirect, 'error');
    calls.push([String(url), headers.get('range')]);
    if (calls.length === 1) return new Response(bytes.subarray(12, 18), {
      status: 206, headers: { 'Content-Range': 'bytes 3-8/9', 'Content-Length': '6' },
    });
    return new Response(bytes.subarray(18));
  }, 12);
  await until(() => model.status().phase === 'ready');
  assert.deepEqual(calls, [[splitManifest.parts[1]!.url, 'bytes=3-'], [splitManifest.parts[2]!.url, null]]);
  assert.equal(model.status().downloadedBytes, bytes.length);
  assert.deepEqual(await fs.readFile(model.path()!), bytes);
});

test('a truncated part resumes when a 200 retry repeats the prefix across chunks', async (t) => {
  const ranges: (string | null)[] = [];
  const { model, partial } = await splitFixture(t, async (_url, init) => {
    ranges.push(new Headers(init?.headers).get('range'));
    if (ranges.length === 1) return new Response(bytes.subarray(9, 12));
    if (ranges.length === 2) return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(9, 11));
        controller.enqueue(bytes.subarray(11, 18));
        controller.close();
      },
    }), { headers: { 'Content-Length': '9' } });
    return new Response(bytes.subarray(18));
  }, 9);
  await until(() => model.status().phase === 'failed');
  assert.deepEqual(await fs.readFile(partial), bytes.subarray(0, 12));
  assert.equal(model.status().downloadedBytes, 12);
  await model.command('retry');
  await until(() => model.status().phase === 'ready');
  assert.deepEqual(ranges, [null, 'bytes=3-', null]);
  assert.deepEqual(await fs.readFile(model.path()!), bytes);
});

test('Stop while a 200 response repeats saved bytes preserves the current part and the next Range', async (t) => {
  const ranges: (string | null)[] = [];
  let replaying = false;
  const { model, partial } = await splitFixture(t, async (_url, init) => {
    ranges.push(new Headers(init?.headers).get('range'));
    if (ranges.length === 1) return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(9, 11));
        init?.signal?.addEventListener('abort', () => controller.error(new Error('paused')), { once: true });
      },
      pull() { replaying = true; },
    }, { highWaterMark: 0 }));
    if (ranges.length === 2) return new Response(bytes.subarray(15, 18), {
      status: 206, headers: { 'Content-Range': 'bytes 6-8/9' },
    });
    return new Response(bytes.subarray(18));
  }, 15);
  await until(() => replaying);
  const stopped = await model.command('stop');
  assert.equal(stopped.downloadedBytes, 15);
  assert.deepEqual(await fs.readFile(partial), bytes.subarray(0, 15));
  await model.command('resume');
  await until(() => model.status().phase === 'ready');
  assert.deepEqual(ranges, ['bytes=6-', 'bytes=6-', null]);
  assert.deepEqual(await fs.readFile(model.path()!), bytes);
});

test('a bad part checksum preserves earlier parts and retry starts at the failed boundary', async (t) => {
  const requested: string[] = [];
  const { model, partial } = await splitFixture(t, async (url) => {
    requested.push(String(url));
    if (requested.length === 2) return new Response(Buffer.alloc(9));
    return new Response(chunks[splitManifest.parts.findIndex((p) => p.url === url)]!);
  });
  await until(() => model.status().phase === 'failed');
  assert.equal(model.path(), null);
  assert.equal(model.status().downloadedBytes, 9);
  assert.deepEqual(await fs.readFile(partial), chunks[0]);
  await model.command('retry');
  await until(() => model.status().phase === 'ready');
  assert.deepEqual(requested, [0, 1, 1, 2].map((i) => splitManifest.parts[i]!.url));
  assert.deepEqual(await fs.readFile(model.path()!), bytes);
});

test('invalid part responses cannot overwrite the saved prefix or advance to the next object', async (t) => {
  for (const response of [
    new Response(bytes.subarray(9, 11)),
    new Response(bytes.subarray(9, 18), { headers: { 'Content-Range': 'bytes 0-8/9' } }),
    new Response(bytes.subarray(12), { status: 206, headers: { 'Content-Range': 'bytes 12-23/24' } }),
    new Response(bytes.subarray(9), { headers: { 'Content-Length': '15' } }),
    new Response(bytes.subarray(9, 18), { headers: { 'Content-Encoding': 'gzip' } }),
    new Response(bytes.subarray(12), { status: 206, headers: { 'Content-Range': 'bytes 3-8/9' } }),
  ]) {
    let calls = 0;
    const { model, partial } = await splitFixture(t, async () => { calls++; return response; }, 12);
    await until(() => model.status().phase === 'failed');
    assert.equal(calls, 1);
    assert.equal(model.path(), null);
    assert.deepEqual(await fs.readFile(partial), bytes.subarray(0, 12));
  }
});

test('valid parts still require the full GGUF digest before publication', async (t) => {
  const { model, partial } = await splitFixture(t, async () => {
    throw new Error('a complete partial needs no network');
  }, bytes.length, '0'.repeat(64));
  await until(() => model.status().phase === 'failed');
  assert.equal(model.path(), null);
  assert.equal(model.status().downloadedBytes, 0);
  await assert.rejects(fs.stat(partial), { code: 'ENOENT' });
});
