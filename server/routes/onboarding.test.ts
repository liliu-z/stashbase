import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const isolatedEnvNames = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'XDG_DATA_HOME',
  'STASHBASE_LOCAL_DATA_ROOT',
  'STASHBASE_FOLDER_HOME',
] as const;

test('onboarding routes persist and normalize local completion and skip state', async (t) => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-onboarding-route-'));
  const originalEnv = new Map(isolatedEnvNames.map((name) => [name, process.env[name]]));
  let server: HttpServer | undefined;

  t.after(async () => {
    if (server?.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
    for (const [name, value] of originalEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(testHome, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  });

  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, 'LocalAppData');
  process.env.XDG_DATA_HOME = path.join(testHome, 'xdg-data');
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(testHome, 'stashbase-data');
  process.env.STASHBASE_FOLDER_HOME = path.join(testHome, 'default-home');

  const [{ default: express }, { withWindowContext }, onboardingRoutes] = await Promise.all([
    import('express'),
    import('../http.ts'),
    import('./onboarding.ts'),
  ]);

  const app = express();
  app.use(express.json());
  app.use(withWindowContext);
  onboardingRoutes.mount(app);

  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const headers = {
    'content-type': 'application/json',
    'x-stashbase-window-id': 'onboarding-window',
  };

  const initial = await fetch(`${baseUrl}/api/onboarding`, { headers });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), {
    completed: false,
    skipped: false,
    updatedAt: null,
  });

  const invalid = await fetch(`${baseUrl}/api/onboarding`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(invalid.status, 400);

  const skipped = await fetch(`${baseUrl}/api/onboarding`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ skipped: true }),
  });
  assert.equal(skipped.status, 200);
  const skippedBody = (await skipped.json()) as {
    completed: boolean;
    skipped: boolean;
    updatedAt: string | null;
  };
  assert.equal(skippedBody.completed, false);
  assert.equal(skippedBody.skipped, true);
  assert.ok(typeof skippedBody.updatedAt === 'string' && skippedBody.updatedAt.length > 0);

  const completed = await fetch(`${baseUrl}/api/onboarding`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ completed: true }),
  });
  assert.equal(completed.status, 200);
  const completedBody = (await completed.json()) as {
    completed: boolean;
    skipped: boolean;
    updatedAt: string | null;
  };
  assert.equal(completedBody.completed, true);
  assert.equal(completedBody.skipped, true);

  const reloaded = await fetch(`${baseUrl}/api/onboarding`, { headers });
  assert.equal(reloaded.status, 200);
  assert.deepEqual(await reloaded.json(), completedBody);
});
