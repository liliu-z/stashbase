import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';
import { runWithWindowId } from './folder.ts';
import { asyncHandler, fileManagerRevealCommand, HttpError, requireFolder, sendError } from './http.ts';

test('Explorer receives the selected path quoted inside its /select switch', () => {
  // Spaces, commas and forward slashes each made Explorer open another folder.
  for (const [input, selected] of [
    ['C:\\Users\\Smith, John\\My Notes\\draft one.md', 'C:\\Users\\Smith, John\\My Notes\\draft one.md'],
    ['C:/Projects/plain/note.md', 'C:\\Projects\\plain\\note.md'],
  ]) {
    assert.deepEqual(fileManagerRevealCommand(input, 'win32'), {
      command: 'explorer.exe',
      args: [`/select,"${selected}"`],
      windowsVerbatimArguments: true,
    });
  }
  assert.deepEqual(fileManagerRevealCommand('/Users/me/My Notes/a.md', 'darwin'), {
    command: 'open', args: ['-R', '/Users/me/My Notes/a.md'],
  });
  assert.deepEqual(fileManagerRevealCommand('/home/me/My Notes/a.md', 'linux'), {
    command: 'xdg-open', args: ['/home/me/My Notes'],
  });
});
test('folder-explicit preparation routes work without an open window folder', async () => {
  for (const path of ['/prepare', '/reprocess', '/cancel-preparation']) {
    let nextCalled = false;
    let responseStatus = 0;
    await runWithWindowId(`folder-explicit-gate-${path}`, () => {
      requireFolder({
        method: 'POST',
        baseUrl: '/api/files',
        path,
        body: { folder: '/tmp/member-folder' },
      } as any, {
        status(code: number) {
          responseStatus = code;
          return this;
        },
        json() { return this; },
      } as any, () => { nextCalled = true; });
    });
    assert.equal(responseStatus, 0, path);
    assert.equal(nextCalled, true, path);
  }
});

test('manual reprocess rejects hidden-directory content before scheduling work', async () => {
  const { reprocessFileInFolder } = await import('./routes/indexing.ts');
  await assert.rejects(
    reprocessFileInFolder('.private/report.pdf'),
    (err: any) => err?.status === 400 && err?.code === 'PATH_NOT_PREPARABLE',
  );
});

test('HttpError preserves status, optional code, and cause through sendError', () => {
  const capture = () => {
    let status = 0;
    let payload: unknown;
    const res = {
      locals: {},
      status(code: number) { status = code; return this; },
      json(body: unknown) { payload = body; return this; },
    };
    return { res: res as any, result: () => ({ status, payload }) };
  };

  const bare = new HttpError('missing item', 404);
  assert.equal(bare.name, 'HttpError');
  assert.equal(bare.status, 404);
  assert.equal(bare.code, undefined);
  const bareOut = capture();
  sendError(bareOut.res, bare);
  assert.deepEqual(bareOut.result(), { status: 404, payload: { error: 'missing item' } });

  const rootCause = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
  const coded = new HttpError('config locked', 500, { code: 'CONFIG_NOT_WRITABLE', cause: rootCause });
  assert.equal(coded.cause, rootCause);
  const codedOut = capture();
  sendError(codedOut.res, coded);
  assert.deepEqual(codedOut.result(), {
    status: 500,
    payload: { error: 'config locked', code: 'CONFIG_NOT_WRITABLE' },
  });
});

test('asyncHandler forwards rejected promises and sync throws to Express error middleware', async (t) => {
  const app = express();
  app.get('/ok', asyncHandler(async (_req, res) => {
    await Promise.resolve();
    res.json({ ok: true });
  }));
  app.get('/reject', asyncHandler(async () => {
    await Promise.resolve();
    throw new Error('async boom');
  }));
  app.get('/throw', asyncHandler(() => {
    throw new Error('sync boom');
  }));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;

  const ok = await fetch(`${base}/ok`);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true });

  const rejected = await fetch(`${base}/reject`);
  assert.equal(rejected.status, 500);
  assert.deepEqual(await rejected.json(), { error: 'async boom' });

  const thrown = await fetch(`${base}/throw`);
  assert.equal(thrown.status, 500);
  assert.deepEqual(await thrown.json(), { error: 'sync boom' });
});
