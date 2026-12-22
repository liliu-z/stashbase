import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AppConfigFile } from './app-config.ts';
import { createInstallationAttribution, readInstallerDownloadId } from './installation-attribution.ts';

const ticket = 'a'.repeat(32);
const other = 'b'.repeat(32);

function fixture(initial: AppConfigFile = {}) {
  let config = initial;
  let requests = 0;
  let response = new Response(JSON.stringify({ claimed: true }));
  const service = createInstallationAttribution({
    available: true, read: () => structuredClone(config), write: (value) => { config = value; },
    installerTicket: () => ticket, initialIdentity: () => undefined,
    request: async () => { requests++; return response.clone(); },
  });
  return { service, config: () => config, requests: () => requests, respond: (value: Response) => { response = value; } };
}

test('installer attribution uses the usage identity, persists first-touch and claims once', async () => {
  const f = fixture();
  const proof = f.service.proof();
  assert.equal(proof?.download_id, ticket);
  assert.equal(proof?.installation_id, f.config().telemetry?.installationId);
  await Promise.all([f.service.claim(), f.service.claim()]);
  assert.equal(f.requests(), 1);
  f.service.accept(other);
  assert.deepEqual(f.service.proof(), proof);
  await f.service.claim();
  assert.equal(f.requests(), 1);
});

test('disabled analytics prevents installation claims and handoff', async () => {
  const f = fixture({ telemetry: { enabled: false } });
  f.service.accept(other);
  assert.equal(f.service.browserIdentity(), undefined);
  assert.equal(f.service.proof(), undefined);
  await f.service.claim();
  assert.equal(f.requests(), 0);
  assert.deepEqual(f.config(), { telemetry: { enabled: false } });
});

test('network failure is retryable; a rejected installer ticket permits an explicit handoff', async () => {
  const f = fixture();
  f.respond(new Response(null, { status: 503 }));
  await f.service.claim();
  assert.equal(f.service.proof()?.download_id, ticket);
  f.respond(new Response(JSON.stringify({ claimed: false })));
  await f.service.claim();
  assert.equal(f.service.proof(), undefined);
  f.service.accept(other);
  assert.equal(f.service.proof()?.download_id, other);
});


test('first-party browser login can use the existing anonymous installation ID with no EXE ticket', () => {
  const f = fixture({ telemetry: { enabled: true, installationAttribution: { status: 'ignored' } } });
  const id = f.service.browserIdentity();
  assert.ok(id);
  assert.equal(id, f.config().telemetry?.installationId);
  assert.equal(f.service.proof(), undefined);
  f.service.accept(other);
  assert.deepEqual(f.service.proof(), { download_id: other, installation_id: id });
});

test('the host reads only the exact opaque installer sidecar and rejects corrupt contents', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-install-attribution-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.equal(readInstallerDownloadId(directory), undefined);
  const file = path.join(directory, 'stashbase-download-id');
  for (const invalid of ['x'.repeat(32), ticket + '\n', 'https://example.test']) {
    fs.writeFileSync(file, invalid);
    assert.equal(readInstallerDownloadId(directory), undefined);
  }
  fs.writeFileSync(file, ticket);
  assert.equal(readInstallerDownloadId(directory), ticket);
});

test('opt-out cancels an in-flight claim and cannot restore deleted analytics state', async () => {
  let config: AppConfigFile = {};
  let signal: AbortSignal | undefined;
  let finish!: (response: Response) => void;
  const service = createInstallationAttribution({ available: true, read: () => structuredClone(config), write: (value) => { config = value; },
    installerTicket: () => ticket, initialIdentity: () => undefined,
    request: (_proof, requestSignal) => { signal = requestSignal; return new Promise(resolve => { finish = resolve; }); },
  });
  const pending = service.claim();
  service.cancel();
  config = { telemetry: { enabled: false } };
  assert.equal(signal?.aborted, true);
  finish(Response.json({ claimed: true }));
  await pending;
  assert.deepEqual(config, { telemetry: { enabled: false } });
});


test('a failed preference write still stops attribution in the running process until explicit re-enable', async () => {
  const f = fixture();
  assert.equal(f.service.proof()?.download_id, ticket);
  f.service.cancel();
  assert.equal(f.config().telemetry?.enabled, true);
  assert.equal(f.service.browserIdentity(), undefined);
  assert.equal(f.service.proof(), undefined);
  f.service.accept(other);
  await f.service.claim();
  assert.equal(f.requests(), 0);
  f.service.resume();
  assert.equal(f.service.proof()?.download_id, ticket);
});
