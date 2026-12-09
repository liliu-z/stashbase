import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import express from 'express';

import { mount } from './onboarding.ts';

async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
  }
}

test('onboarding routes persist preferences in config.json and reject invalid updates', async () => {
  const configPath = path.join(os.homedir(), '.stashbase', 'config.json');
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ appearance: { theme: 'dark' } }), 'utf8');

  await withServer(async (baseUrl) => {
    const initial = await fetch(`${baseUrl}/api/onboarding`);
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as {
      completed: boolean;
      skipped: boolean;
      interests: string[];
    };
    assert.equal(initialBody.completed, false);
    assert.equal(initialBody.skipped, false);
    assert.deepEqual(initialBody.interests, []);

    const badEmpty = await fetch(`${baseUrl}/api/onboarding`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(badEmpty.status, 400);

    const badUnknown = await fetch(`${baseUrl}/api/onboarding`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ completed: true, rogue: 'value' }),
    });
    assert.equal(badUnknown.status, 400);

    const saved = await fetch(`${baseUrl}/api/onboarding`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        completed: true,
        skipped: false,
        interests: ['building-in-public', 'developer'],
        goals: ['document-software-architecture', 'write-linkedin-posts'],
        workspaceName: 'Engineering Notes',
      }),
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as {
      completed: boolean;
      interests: string[];
      workspaceName: string;
    };
    assert.equal(savedBody.completed, true);
    assert.deepEqual(savedBody.interests, ['building-in-public', 'developer']);
    assert.equal(savedBody.workspaceName, 'Engineering Notes');

    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.appearance.theme, 'dark');
    assert.equal(persisted.onboarding.completed, true);
  });
});

test('POST /api/onboarding/workspace creates an empty workspace and refuses duplicate names', async () => {
  const folderHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-onboard-route-'));
  try {
    await withServer(async (baseUrl) => {
      const created = await fetch(`${baseUrl}/api/onboarding/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceName: 'My Workspace',
          location: folderHome,
          templates: [],
        }),
      });
      assert.equal(created.status, 200);
      const createdBody = (await created.json()) as {
        workspaceName: string;
        path: string;
      };
      assert.equal(createdBody.workspaceName, 'My Workspace');
      assert.equal(fs.statSync(createdBody.path).isDirectory(), true);

      const duplicate = await fetch(`${baseUrl}/api/onboarding/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceName: 'My Workspace',
          location: folderHome,
          templates: [],
        }),
      });
      assert.equal(duplicate.status, 409);
      const duplicateBody = (await duplicate.json()) as { code?: string };
      assert.equal(duplicateBody.code, 'DESTINATION_EXISTS');
    });
  } finally {
    fs.rmSync(folderHome, { recursive: true, force: true });
  }
});
