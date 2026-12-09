import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { advanceStore, publishedStoreVersion, STORE_APP, STORE_IDENTITY, STORE_PUBLISHER, storeStatus, updateStorePackages, verifyStoreRun, verifyStorePackageSource } from './store-submission.mjs';
import { createStoreClient, uploadStoreArchive, uploadTarget } from './store-client.mjs';

const packageFor = version => ({ fileName: `StashBase-${version}-store-x64.msix`, fileStatus: 'Uploaded', version: `${version}.0`, architecture: 'X64' });

test('Store CLI can correct a tentative source but cannot replace a bound receipt or write in read-only mode', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'store-source-# retry-'));
  try {
    const preload = path.join(root, 'mock.mjs');
    const receiptPath = path.join(root, 'receipt.json');
    await writeFile(preload, String.raw`
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const statePath = 'receipt.json';
const sha = 'a'.repeat(40);
cp.execFileSync = (command, args, options = {}) => {
  if (command !== 'gh' || args[0] !== 'api') throw new Error('Unexpected subprocess');
  const route = args[1];
  const body = options.input ? JSON.parse(options.input) : null;
  let value;
  if (body && process.env.STORE_TEST_READ_ONLY) throw new Error('Unexpected read-only write');
  if (body && route.endsWith('/deployments')) {
    value = { id: 900, payload: body.payload };
    fs.writeFileSync(statePath, JSON.stringify(value));
  } else if (body && route.includes('/statuses')) value = { id: 1 };
  else if (route.includes('/releases/')) value = { tag_name: 'v2.19.2', draft: false, prerelease: false };
  else if (route.includes('/commits/')) value = { sha };
  else if (route.includes('/deployments?')) value = fs.existsSync(statePath) ? [JSON.parse(fs.readFileSync(statePath, 'utf8'))] : [];
  else if (route.endsWith('/artifacts?per_page=100')) value = { artifacts: [] };
  else if (/actions\/runs\/\d+$/.test(route)) value = {
    head_branch: route.endsWith('/333') ? 'untrusted-branch' : 'main',
    head_repository: { full_name: 'liliu-z/stashbase' },
    path: '.github/workflows/release.yml', event: 'workflow_run', status: 'completed',
  };
  else if (route.includes('/git/ref/tags/')) value = { object: { type: 'commit', sha } };
  else if (route.includes('/actions/workflows/ci.yml/runs?')) value = {
    workflow_runs: [{ id: 500, head_sha: sha, event: 'push', status: 'completed', conclusion: 'success' }],
  };
  else throw new Error('Unexpected GitHub route: ' + route);
  return JSON.stringify(value);
};
syncBuiltinESMExports();
process.env.MS_STORE_TENANT_ID = '11111111-1111-1111-1111-111111111111';
process.env.MS_STORE_CLIENT_ID = '22222222-2222-2222-2222-222222222222';
process.env.MS_STORE_CLIENT_SECRET = 'fixture-only';
delete process.env.GITHUB_STEP_SUMMARY;
globalThis.fetch = async (url, options) => {
  let value;
  if (String(url).includes('/oauth2/token')) value = { access_token: 'fixture-only' };
  else if (options.method === 'GET' && String(url).endsWith('/9N1Z6TB2H2P5')) value = {
    id: '9N1Z6TB2H2P5', packageIdentityName: 'StashBase.StashBase',
    publisherName: 'CN=7009CBF4-3C51-44A5-943B-4BA69A1EA67B', lastPublishedApplicationSubmission: { id: '1' },
  };
  else if (options.method === 'GET' && String(url).endsWith('/submissions/1')) value = {
    id: '1', status: 'Published', applicationPackages: [{ fileName: 'old.msix', fileStatus: 'Uploaded', architecture: 'X64', version: '2.19.1.0' }],
  };
  else throw new Error('Unexpected network operation');
  return new Response(JSON.stringify(value), { status: 200 });
};
`);
    const run = async (source, readOnly = false) => {
      const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href,
        fileURLToPath(new URL('../store-release.mjs', import.meta.url)), '--source-run', source,
        ...(readOnly ? ['--read-only'] : [])], {
        cwd: root, encoding: 'utf8', timeout: 10_000,
        env: { ...process.env, STORE_TEST_READ_ONLY: readOnly ? '1' : '' },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1, result.stderr);
      const report = JSON.parse(await readFile(path.join(root, 'release.nosync/channel-status/store.json'), 'utf8'));
      return report.channels['Microsoft Store'].detail;
    };
    const receipt = async () => JSON.parse(await readFile(receiptPath, 'utf8'));
    assert.match(await run('111'), /MSIX artifact is missing/);
    assert.equal((await receipt()).payload.sourceRun, '111');
    assert.match(await run('222'), /MSIX artifact is missing/);
    const tentative = await receipt();
    assert.equal(tentative.payload.sourceRun, '222');
    assert.match(await run('333'), /approved workflow/);
    assert.deepEqual(await receipt(), tentative);
    assert.match(await run('111', true), /Published/);
    assert.deepEqual(await receipt(), tentative);
    for (const binding of [{ packageSha256: 'hash' }, { submissionId: '2' }]) {
      const bound = { ...tentative, payload: { ...tentative.payload, ...binding } };
      await writeFile(receiptPath, JSON.stringify(bound));
      assert.match(await run('111'), /original artifact run/);
      assert.deepEqual(await receipt(), bound);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Store artifact runs trust the release workflow ref, not the checkout commit in run.head_sha', () => {
  const target = { repository: 'liliu-z/stashbase', tag: 'v2.19.2', sha: 'tagged-commit' };
  const run = { head_sha: 'newer-main-commit', head_branch: 'main',
    head_repository: { full_name: target.repository }, path: '.github/workflows/release.yml',
    event: 'workflow_run', status: 'in_progress' };
  assert.doesNotThrow(() => verifyStoreRun(run, target));
  assert.doesNotThrow(() => verifyStoreRun({ ...run, event: 'workflow_dispatch',
    path: '.github/workflows/build-msix.yml' }, target));
  assert.doesNotThrow(() => verifyStoreRun({ ...run, event: 'workflow_dispatch',
    head_branch: target.tag, head_sha: target.sha }, target));
  for (const patch of [{ head_branch: 'untrusted-branch' }, { event: 'pull_request' },
    { head_branch: target.tag }, { path: '.github/workflows/ci.yml' },
    { head_repository: { full_name: 'other/fork' } }]) {
    assert.throws(() => verifyStoreRun({ ...run, ...patch }, target), /approved workflow/);
  }
});

test('Store submission binds the checked out release to the downloaded MSIX bytes and original run', () => {
  const source = { tag: 'v2.19.2', sha: 'tagged-commit', sourceRun: '123', packageSha256: 'package-hash' };
  assert.doesNotThrow(() => verifyStorePackageSource(source, source));
  for (const key of Object.keys(source)) {
    assert.throws(() => verifyStorePackageSource({ ...source, [key]: 'different' }, source), /provenance mismatch/);
    const missing = { ...source }; delete missing[key];
    assert.throws(() => verifyStorePackageSource(missing, source), /provenance mismatch/);
  }
  assert.throws(() => verifyStorePackageSource(undefined, source), /provenance mismatch/);
});
function fixture() {
  const events = [];
  const app = { id: STORE_APP, packageIdentityName: STORE_IDENTITY, publisherName: STORE_PUBLISHER, lastPublishedApplicationSubmission: { id: '1' } };
  const submissions = { '1': { id: '1', status: 'Published', applicationPackages: [packageFor('2.19.1')],
    pricing: { priceId: 'Free' }, listings: { 'en-us': { baseListing: { description: 'Preserve me' } } }, notesForCertification: 'Existing instructions', hasExternalInAppProducts: true } };
  const api = {
    getApp: async () => structuredClone(app), getSubmission: async id => structuredClone(submissions[id]),
    createSubmission: async () => {
      events.push('create'); app.pendingApplicationSubmission = { id: '2' };
      submissions['2'] = { ...structuredClone(submissions['1']), id: '2', status: 'PendingCommit' };
      return structuredClone(submissions['2']);
    },
    updateSubmission: async (id, body) => { events.push('update'); Object.assign(submissions[id], body); submissions[id].fileUploadUrl = 'private-sas'; },
    commitSubmission: async id => { events.push('commit'); submissions[id].status = 'PreProcessing'; },
  };
  const options = { api, version: '2.19.2', receipt: { sourceRun: '100' },
    saveReceipt: async receipt => { events.push('receipt'); options.receipt = receipt; },
    preparePackage: async () => ({ fileName: packageFor('2.19.2').fileName, sha256: 'hash', zipPath: 'upload.zip' }),
    upload: async () => events.push('upload') };
  return { options, events, app, submissions };
}

test('submission records ownership before upload, preserves declarations, and tracks without recommitting', async () => {
  const f = fixture();
  assert.equal((await advanceStore(f.options)).state, 'pending');
  assert.deepEqual(f.events, ['create', 'receipt', 'update', 'upload', 'commit']);
  assert.equal(f.options.receipt.submissionId, '2');
  assert.equal(f.submissions['2'].listings['en-us'].baseListing.description, 'Preserve me');
  assert.equal(f.submissions['2'].hasExternalInAppProducts, true);
  assert.equal(f.submissions['2'].applicationPackages[0].fileStatus, 'PendingDelete');
  assert.equal(f.submissions['2'].applicationPackages[1].fileStatus, 'PendingUpload');
  f.events.length = 0;
  assert.equal((await advanceStore(f.options)).state, 'pending');
  assert.deepEqual(f.events, []);
  f.submissions['2'].status = 'Published';
  f.submissions['2'].applicationPackages = [packageFor('2.19.2')];
  f.app.lastPublishedApplicationSubmission = { id: '2' };
  delete f.app.pendingApplicationSubmission;
  assert.equal((await advanceStore(f.options)).state, 'success');
  assert.deepEqual(f.events, []);
});

test('lost upload resumes owned submission; changed bytes and unknown drafts are refused', async () => {
  const f = fixture();
  f.options.upload = async () => { throw new Error('network'); };
  await assert.rejects(advanceStore(f.options), /network/);
  f.events.length = 0;
  f.options.upload = async () => f.events.push('upload');
  f.options.receipt.packageSha256 = 'different';
  await assert.rejects(advanceStore(f.options), /differs/);
  assert.deepEqual(f.events, []);
  f.options.receipt.packageSha256 = 'hash';
  assert.equal((await advanceStore(f.options)).state, 'pending');
  assert.deepEqual(f.events, ['update', 'upload', 'commit']);
  f.submissions['2'].status = 'PendingCommit';
  f.options.receipt = { sourceRun: '100' };
  await assert.rejects(advanceStore(f.options), /Unowned Store draft/);
});

test('receipt failure leaves a recoverable draft without updating or committing', async () => {
  const f = fixture();
  f.options.saveReceipt = async () => { throw new Error('receipt unavailable'); };
  await assert.rejects(advanceStore(f.options), /receipt unavailable/);
  assert.deepEqual(f.events, ['create']);
  await assert.rejects(advanceStore(f.options), /Unowned Store draft/);
});

test('new releases wait for older certification, then submit the current version', async () => {
  const f = fixture();
  f.app.pendingApplicationSubmission = { id: '3' };
  f.submissions['3'] = { id: '3', status: 'Certification', applicationPackages: [packageFor('2.19.1')] };
  assert.match((await advanceStore(f.options)).detail, /waiting before submitting 2.19.2/);
  assert.deepEqual(f.events, []);
  delete f.app.pendingApplicationSubmission;
  assert.equal((await advanceStore(f.options)).state, 'pending');
  assert.equal(f.events.filter(e => e === 'create').length, 1);
});

test('first manual submission, rejection, identity mismatch and downgrades never trigger an upload', async () => {
  const f = fixture();
  f.options.version = '2.18.1';
  await assert.rejects(advanceStore(f.options), /not newer/);
  f.app.publisherName = 'unexpected';
  await assert.rejects(advanceStore(f.options), /identity/);
  f.app.publisherName = STORE_PUBLISHER;
  delete f.app.lastPublishedApplicationSubmission;
  assert.equal((await advanceStore(f.options)).state, 'pending');
  f.app.pendingApplicationSubmission = { id: '3' };
  f.submissions['3'] = { id: '3', status: 'CertificationFailed', statusDetails: { errors: [{ code: 'BadPackage' }] } };
  assert.equal((await advanceStore(f.options)).state, 'failure');
  assert.deepEqual(f.events, []);
});

test('only a matching published x64 package is success; new and failed states fail closed', () => {
  const sub = { id: '2', status: 'Published', applicationPackages: [packageFor('2.19.2')] };
  assert.equal(storeStatus(sub, '2.19.2', '1').state, 'failure');
  assert.equal(storeStatus(sub, '2.19.1', '2').state, 'failure');
  sub.applicationPackages[0].version = '2.19.2.7';
  assert.equal(storeStatus(sub, '2.19.2', '2').state, 'success');
  assert.equal(publishedStoreVersion(sub), '2.19.2');
  assert.equal(publishedStoreVersion({ ...sub, status: 'Certification' }), null);
  sub.applicationPackages[0].architecture = 'ARM';
  assert.equal(storeStatus(sub, '2.19.2', '2').state, 'failure');
  assert.equal(publishedStoreVersion(sub), null);
  for (const status of ['MysteryState', 'CommitFailed', 'PreProcessingFailed', 'Canceled', 'ReleaseFailed', 'PublishFailed']) {
    assert.equal(storeStatus({ ...sub, status }, '2.19.2', '2').state, 'failure');
  }
  assert.throws(() => updateStorePackages({ status: 'PendingCommit', pricing: { priceId: 'Unknown' } }, 'file.msix'), /pricing/);
});

test('authentication and block upload never disclose credentials or a SAS in errors', async () => {
  const env = { MS_STORE_TENANT_ID: '1'.repeat(36), MS_STORE_CLIENT_ID: '2'.repeat(36), MS_STORE_CLIENT_SECRET: 'private-secret' };
  await assert.rejects(createStoreClient(env, async () => { throw new Error('private-secret'); }), error => !error.message.includes('private-secret'));
  for (const value of ['http://account.blob.core.windows.net/a?sig=secret', 'https://evil.test/a?sig=secret', 'https://account.blob.core.windows.net.evil.test/a?sig=secret']) {
    assert.throws(() => uploadTarget(value), /Invalid Store upload destination/);
  }
  const root = await mkdtemp(path.join(os.tmpdir(), 'store-client-'));
  try {
    const file = path.join(root, 'upload.zip');
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024 + 3));
    const calls = [];
    await uploadStoreArchive('https://account.blob.core.windows.net/a?sig=private-sas', file, async (url, options) => {
      calls.push({ comp: url.searchParams.get('comp'), body: options.body });
      return new Response(null, { status: 201 });
    });
    assert.deepEqual(calls.map(c => c.comp), ['block', 'block', 'blocklist']);
    assert.equal(calls[1].body.length, 3);
    assert.match(calls[2].body, /<Latest>MDAwMDAwMDE=<\/Latest>/);
    await assert.rejects(uploadStoreArchive('https://account.blob.core.windows.net/a?sig=private-sas', file, async () => {
      throw new Error('private-sas');
    }), error => !error.message.includes('private-sas'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
