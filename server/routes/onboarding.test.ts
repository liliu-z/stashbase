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
        interests: ['building-in-public', 'freelancer-agency'],
        goals: ['manage-clients', 'write-linkedin-posts'],
        workspaceName: 'Client Studio',
      }),
    });
    assert.equal(saved.status, 200);
    const savedBody = (await saved.json()) as {
      completed: boolean;
      interests: string[];
      workspaceName: string;
    };
    assert.equal(savedBody.completed, true);
    assert.deepEqual(savedBody.interests, ['building-in-public', 'freelancer-agency']);
    assert.equal(savedBody.workspaceName, 'Client Studio');

    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.appearance.theme, 'dark');
    assert.equal(persisted.onboarding.completed, true);

    // Stale removed template IDs stored on disk or sent via PUT are ignored cleanly.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        onboarding: {
          ...persisted.onboarding,
          selectedTemplateIds: ['linkedin-posts', 'software-architect', 'seo-article-writer'],
        },
      }),
      'utf8',
    );
    const reloaded = await fetch(`${baseUrl}/api/onboarding`);
    assert.equal(reloaded.status, 200);
    const reloadedBody = (await reloaded.json()) as { selectedTemplateIds: string[] };
    assert.deepEqual(reloadedBody.selectedTemplateIds, ['linkedin-posts']);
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
          templates: [
            { id: 'software-architect', name: 'Software Architect' },
            { id: 'seo-article-writer', name: 'SEO Article Writer' },
          ],
        }),
      });
      assert.equal(created.status, 200);
      const createdBody = (await created.json()) as {
        workspaceName: string;
        path: string;
        copiedTemplates: unknown[];
      };
      assert.equal(createdBody.workspaceName, 'My Workspace');
      assert.deepEqual(createdBody.copiedTemplates, []);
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

test('onboarding workspace route handles seed, receipt polling, unknown receipts, invalid payloads, and cancellation', async () => {
  const folderHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-onboard-receipt-'));
  try {
    await withServer(async (baseUrl) => {
      const invalid = await fetch(`${baseUrl}/api/onboarding/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workspaceName: 'Bad Seed',
          location: folderHome,
          templates: [],
          seed: { interests: ['not-a-real-interest'] },
        }),
      });
      assert.equal(invalid.status, 400);

      const unknownReceipt = await fetch(
        `${baseUrl}/api/onboarding/workspace/11111111-1111-4111-8111-111111111111`,
      );
      assert.equal(unknownReceipt.status, 404);
      const unknownBody = (await unknownReceipt.json()) as { code?: string };
      assert.equal(unknownBody.code, 'OUTCOME_UNKNOWN');

      const operationId = '22222222-2222-4222-8222-222222222222';
      const created = await fetch(`${baseUrl}/api/onboarding/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId,
          workspaceName: 'Seeded Studio',
          location: folderHome,
          templates: [],
          seed: {
            interests: ['building-in-public'],
            goals: ['write-linkedin-posts'],
            otherInterest: 'developer notes',
          },
        }),
      });
      assert.equal(created.status, 200);
      const createdBody = (await created.json()) as {
        path: string;
        workspaceName: string;
        copiedTemplates: unknown[];
        rootFiles: string[];
      };
      assert.deepEqual(createdBody.copiedTemplates, []);
      assert.ok(createdBody.rootFiles.includes('AGENTS.md'));
      assert.ok(createdBody.rootFiles.includes('README.md'));
      assert.ok(createdBody.rootFiles.includes('CLAUDE.md'));
      assert.match(
        fs.readFileSync(path.join(createdBody.path, 'context', 'me.md'), 'utf8'),
        /Interested in: Building in Public/,
      );

      // Receipt replay returns the same outcome without recreating or failing.
      const replayed = await fetch(`${baseUrl}/api/onboarding/workspace/${operationId}`);
      assert.equal(replayed.status, 200);
      const replayedBody = (await replayed.json()) as { path: string };
      assert.equal(replayedBody.path, createdBody.path);

      // Receipt conflict with different payload fails with 409.
      const mismatch = await fetch(`${baseUrl}/api/onboarding/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          operationId,
          workspaceName: 'Different Name',
          location: folderHome,
          templates: [],
        }),
      });
      assert.equal(mismatch.status, 409);

      // Cancelling an operationId records cancellation.
      const cancelledOp = '33333333-3333-4333-8333-333333333333';
      const cancelRes = await fetch(`${baseUrl}/api/onboarding/workspace/${cancelledOp}`, {
        method: 'DELETE',
      });
      assert.equal(cancelRes.status, 200);
    });
  } finally {
    fs.rmSync(folderHome, { recursive: true, force: true });
  }
});
