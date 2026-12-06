import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isolatedEnvironment } from '../testing/environment.ts';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const phrase = 'adaptive mesh refinement';
const sourceName = 'evidence.pdf';
const phaseTimeoutMs = 240_000;
const requestTimeoutMs = 150_000;
const output = path.join(repositoryRoot, 'profiling.nosync', 'pdf-search');
fs.mkdirSync(output, { recursive: true });
const runId = `${new Date().toISOString().replace(/[:.]/gu, '-')}-${crypto.randomUUID().slice(0, 8)}`;
const runDirectory = path.join(path.dirname(output), `pdf-${runId}`);
const profileRoot = path.join(runDirectory, 'profile');
const project = path.join(runDirectory, 'project');
const logsDirectory = path.join(output, 'logs');
const logFile = path.join(logsDirectory, `${runId}.log`);
const resultsFile = path.join(output, 'results.jsonl');
const instanceId = crypto.randomUUID();
const shutdownToken = crypto.randomUUID();
const windowId = `pdf-search-${crypto.randomUUID()}`;
const statusPolls = [];

fs.mkdirSync(project, { recursive: true });
fs.mkdirSync(logsDirectory, { recursive: true });
for (const directory of ['home', 'config', 'data']) {
  fs.mkdirSync(path.join(profileRoot, directory), { recursive: true });
}
fs.writeFileSync(path.join(project, sourceName), searchablePdf(phrase));

let child;
let spawnError;
let serverOrigin;
let phase = 'starting backend';
let health;
let projectOpen;
let finalSearch;
let finalRead;
let failure;
let cleanupFailure;
const startedAt = performance.now();

try {
  const port = await reserveLoopbackPort();
  const environment = isolatedEnvironment(profileRoot);
  Object.assign(environment, {
    STASHBASE_APP_ROOT: repositoryRoot,
    STASHBASE_DEV_VITE: '1',
    STASHBASE_SERVER_INSTANCE_ID: instanceId,
    STASHBASE_SHUTDOWN_TOKEN: shutdownToken,
    STASHBASE_LOG: 'debug',
  });

  const logDescriptor = fs.openSync(logFile, 'a');
  try {
    child = spawn(process.execPath, [
      '--import', 'tsx', 'server/index.ts', `--port=${port}`,
    ], {
      cwd: repositoryRoot,
      env: environment,
      stdio: ['ignore', logDescriptor, logDescriptor],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logDescriptor);
  }
  child.on('error', (error) => { spawnError = error; });

  const origin = `http://127.0.0.1:${port}`;
  serverOrigin = origin;
  phase = 'waiting for backend health';
  health = await waitForHealth(origin);
  assert.equal(health.app, 'stashbase', 'health must identify StashBase');
  assert.equal(health.pid, child.pid, 'health must come from the child process launched by this run');
  assert.equal(health.instanceId, instanceId, 'health must identify this isolated instance');
  assert.equal(health.preparationStorage?.ok, true, JSON.stringify(health.preparationStorage));

  const headers = { 'x-stashbase-window-id': windowId };
  phase = 'opening the temporary project';
  const opened = await requestJson(origin, '/api/projects/open', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ path: project }),
  });
  expectStatus(opened, 200, 'Opening the temporary project');
  projectOpen = opened.body;
  const openedPath = path.resolve(projectOpen.current?.path ?? '');
  const expectedProjectPath = process.platform === 'win32' ? project.toLowerCase() : project;
  assert.equal(process.platform === 'win32' ? openedPath.toLowerCase() : openedPath, expectedProjectPath,
    'the server must open the temporary project created by this run');

  phase = 'waiting for PDF preparation, keyword search, and prepared read';
  const deadline = Date.now() + phaseTimeoutMs;
  while (Date.now() < deadline) {
    ensureChildRunning();
    const statusResult = await requestJson(
      origin,
      `/api/index-status?${new URLSearchParams({ folder: project })}`,
      { headers },
      remainingMs(deadline),
    );
    expectStatus(statusResult, 200, 'Reading folder index status');
    const status = statusResult.body;
    assert.ok(Array.isArray(status.pendingConversions), 'Index status must return pendingConversions as an array.');
    const pendingConversions = status.pendingConversions;
    const failures = status.preparationFailures ?? [];
    statusPolls.push({
      at: new Date().toISOString(),
      pendingConversions,
      preparationFailures: failures,
      indexed: status.indexed,
      total: status.total,
    });
    const sourceFailure = failures.find((entry) => path.basename(entry.path).toLowerCase() === sourceName);
    if (sourceFailure) {
      throw new Error(`PDF preparation failed: ${JSON.stringify(sourceFailure)}`);
    }

    if (pendingConversions.some((entry) => path.basename(entry).toLowerCase() === sourceName)) {
      await delay(500);
      continue;
    }

    const search = await requestJson(
      origin,
      `/api/keyword-search?${new URLSearchParams({ folder: project, q: phrase, case_strict: '1' })}`,
      { headers },
      remainingMs(deadline),
    );
    expectStatus(search, 200, 'Searching prepared PDF text');
    const file = (search.body.files ?? []).find((entry) => entry.path === sourceName);
    const match = file?.matches?.find((entry) => entry.text.toLowerCase().includes(phrase));
    if (match) {
      const range = match.ranges?.find(([start, end]) => match.text.slice(start, end).toLowerCase() === phrase);
      assert.ok(range, 'the search highlight range must select the known phrase');

      const read = await requestJson(
        origin,
        `/api/project/file?${new URLSearchParams({ path: path.join(project, sourceName) })}`,
        { headers },
        remainingMs(deadline),
      );
      if (read.status === 409 && read.body.code === 'CONVERSION_NOT_READY') {
        await delay(500);
        continue;
      }
      expectStatus(read, 200, 'Reading the prepared PDF through the project file route');
      assert.match(read.body.content, /adaptive mesh refinement/i);
      assert.equal(read.body.sourceFormat, 'pdf');
      assert.equal(read.body.derived, true);
      finalSearch = search.body;
      finalRead = {
        ...read.body,
        sha256: crypto.createHash('sha256').update(read.body.content, 'utf8').digest('hex'),
      };
      break;
    }

    const read = await requestJson(
      origin,
      `/api/project/file?${new URLSearchParams({ path: path.join(project, sourceName) })}`,
      { headers },
      remainingMs(deadline),
    );
    if (read.status === 409 && read.body.code === 'CONVERSION_NOT_READY') {
      await delay(500);
      continue;
    }
    if (read.status !== 200) expectStatus(read, 200, 'Checking prepared PDF text');
    assert.match(read.body.content, /adaptive mesh refinement/i);
    assert.equal(read.body.sourceFormat, 'pdf');
    assert.equal(read.body.derived, true);
    finalRead = {
      ...read.body,
      sha256: crypto.createHash('sha256').update(read.body.content, 'utf8').digest('hex'),
    };
    await delay(500);
  }

  assert.ok(finalSearch, `Keyword search did not find "${phrase}" before the ${phaseTimeoutMs} ms timeout.`);
  assert.ok(finalRead, 'The prepared PDF text could not be read.');
} catch (error) {
  failure = error;
}

try {
  await stopBackend();
} catch (error) {
  cleanupFailure = error;
}

const succeeded = !failure && !cleanupFailure;
const record = {
  scenario: 'pdf-search-smoke',
  runId,
  at: new Date().toISOString(),
  revision: sourceRevision(),
  outcome: succeeded ? 'passed' : 'failed',
  failedPhase: failure || cleanupFailure ? phase : undefined,
  error: failure?.message ?? cleanupFailure?.message,
  cleanupError: cleanupFailure?.message,
  elapsedMs: Math.round(performance.now() - startedAt),
  instanceId,
  health,
  project: { path: '<temporary-project>', opened: projectOpen?.current?.path ?? null },
  statusPolls,
  keywordSearch: finalSearch,
  preparedRead: finalRead,
  logFile: path.relative(output, logFile),
};
fs.appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);

if (child?.exitCode != null || child?.signalCode != null || !child) {
  fs.rmSync(runDirectory, { recursive: true, force: true });
} else {
  console.error(`Backend PID ${child.pid} is still running; temporary data was kept at ${runDirectory}.`);
}

if (!succeeded) {
  console.error(`PDF search smoke failed during ${phase}. See ${logFile}`);
  throw failure ?? cleanupFailure;
}

console.log(`PDF search smoke passed. Evidence: ${resultsFile}`);
console.log(`Backend log: ${logFile}`);

async function waitForHealth(origin) {
  const deadline = Date.now() + 60_000;
  let lastError;
  while (Date.now() < deadline) {
    ensureChildRunning();
    try {
      const response = await requestJson(origin, '/api/health', {}, 1_000);
      if (response.status === 200) return response.body;
      lastError = new Error(`Health returned HTTP ${response.status}: ${JSON.stringify(response.body)}`);
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for the launched backend health check: ${lastError?.message ?? 'no response'}`);
}

async function requestJson(origin, route, init = {}, timeoutMs = requestTimeoutMs) {
  const response = await fetch(new URL(route, origin), {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Expected JSON from ${route}; received HTTP ${response.status}: ${text.slice(0, 500)}`);
  }
  return { status: response.status, body };
}

function expectStatus(response, status, operation) {
  if (response.status !== status) {
    throw new Error(`${operation} returned HTTP ${response.status}: ${JSON.stringify(response.body)}`);
  }
}

function remainingMs(deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Timed out waiting for PDF preparation and retrieval.');
  return Math.min(requestTimeoutMs, remaining);
}

function ensureChildRunning() {
  if (spawnError) throw new Error(`Could not start the backend: ${spawnError.message}`);
  if (!child) throw new Error('Backend process was not created.');
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`Backend exited before completing the smoke run (code ${child.exitCode}, signal ${child.signalCode}).`);
  }
}

async function stopBackend() {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (spawnError && child.pid === undefined) return;
  if (serverOrigin) {
    try {
      const response = await fetch(`${serverOrigin}/api/internal/shutdown`, {
        method: 'POST',
        headers: { 'x-stashbase-shutdown-token': shutdownToken },
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 202) {
        throw new Error(`Graceful shutdown returned HTTP ${response.status}.`);
      }
    } catch {
      child.kill('SIGTERM');
    }
  } else {
    child.kill('SIGTERM');
  }

  const exited = await waitForExit(child, 10_000);
  if (!exited) {
    child.kill('SIGTERM');
    if (!(await waitForExit(child, 7_000))) {
      throw new Error(`Backend PID ${child.pid} did not exit after graceful shutdown.`);
    }
  }
}

function waitForExit(processHandle, timeoutMs) {
  if (processHandle.exitCode !== null || processHandle.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const done = (exited) => {
      clearTimeout(timer);
      processHandle.removeListener('exit', onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    processHandle.once('exit', onExit);
    timer = setTimeout(() => done(false), timeoutMs);
    if (processHandle.exitCode !== null || processHandle.signalCode !== null) done(true);
  });
}

async function reserveLoopbackPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const address = listener.address();
  assert.ok(address && typeof address === 'object');
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

function searchablePdf(text) {
  const pdfText = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
  const stream = `BT /F1 18 Tf 40 80 Td (${pdfText}) Tj ET\n`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  pdf += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

function sourceRevision() {
  const git = (...args) => execFileSync('git', args, { cwd: repositoryRoot, encoding: 'utf8' }).trim();
  const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
  return `${git('rev-parse', '--short', 'HEAD')}${dirty ? '+dirty' : ''}`;
}
