import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { acceptProject, copySources, installSpeechFixture } from './packaging/product-acceptance.mjs';
import { fixtureEmail, fixtureSessionToken, fixtureUser, piHistorySeedArgs, startPackagedPiAuthFixture } from './packaging/pi-smoke-fixture.mjs';
import { createExtractorRuntime } from '../server/extractor-runtime.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { getCurrentFuseWire, FuseV1Options } from '@electron/fuses';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const releaseDir = path.join(root, 'release.nosync');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const args = process.argv.slice(2);
const productName = pkg.build?.productName || pkg.name;
const legacyHistoryId = 'ses_packaged_upgrade';
const legacyPrompt = 'Earlier writing prompt from OpenCode.';
const legacyReply = 'Earlier writing reply from OpenCode.';

function fixtureFolder(home) { return path.join(home, 'User Yuan Li', 'Documents', 'StashBase Demo'); }
function digest(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }

function argValue(name) {
  const eq = args.find((arg) => arg.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  return null;
}

function findPackagedApp() {
  const explicit = argValue('--app');
  if (explicit) return path.resolve(explicit);

  const candidates = packagedAppCandidates();
  const hit = candidates.find((candidate) => fs.existsSync(candidate));
  if (hit) return hit;

  throw new Error(
    `No packaged ${productName} app found. Run the matching \`pnpm dist:*\` command or pass --app=/path/to/app.`,
  );
}

function packagedAppCandidates() {
  if (process.platform === 'darwin') {
    return [
      path.join(releaseDir, process.arch === 'arm64' ? 'mac-arm64' : 'mac', `${productName}.app`),
    ];
  }
  if (process.platform === 'win32') {
    return [
      path.join(releaseDir, 'win-unpacked'),
      path.join(releaseDir, 'win-ia32-unpacked'),
      path.join(releaseDir, 'win-arm64-unpacked'),
    ];
  }
  if (process.platform === 'linux') {
    return [
      path.join(releaseDir, 'linux-unpacked'),
    ];
  }
  throw new Error(`Unsupported packaged smoke platform: ${process.platform}`);
}

function packagedLayout(appPath) {
  if (process.platform === 'darwin') {
    const resourcesPath = path.join(appPath, 'Contents', 'Resources');
    return {
      appRoot: path.join(resourcesPath, 'app.asar'),
      electronBin: path.join(appPath, 'Contents', 'MacOS', productName),
      resourcesPath,
    };
  }
  if (process.platform === 'win32') {
    const resourcesPath = path.join(appPath, 'resources');
    return {
      appRoot: path.join(resourcesPath, 'app.asar'),
      electronBin: path.join(appPath, `${productName}.exe`),
      resourcesPath,
    };
  }
  const resourcesPath = path.join(appPath, 'resources');
  return {
    appRoot: path.join(resourcesPath, 'app.asar'),
    electronBin: findLinuxElectronBin(appPath),
    resourcesPath,
  };
}

function findLinuxElectronBin(appPath) {
  const candidates = [
    path.join(appPath, productName),
    path.join(appPath, pkg.name),
    path.join(appPath, String(productName).toLowerCase()),
    path.join(appPath, String(pkg.name).toLowerCase()),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

function requestJson(port, requestPath, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    const body = options.body == null ? undefined : JSON.stringify(options.body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        timeout: timeoutMs,
        headers: {
          ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 2_000_000) body += chunk;
        });
        res.on('end', () => {
          try {
            resolve({ ok: true, statusCode: res.statusCode ?? 0, body: JSON.parse(body) });
          } catch {
            resolve({ ok: true, statusCode: res.statusCode ?? 0, body: null });
          }
        });
      },
    );
    req.on('error', () => resolve({ ok: false, statusCode: 0, body: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, body: null });
    });
    if (body) req.write(body);
    req.end();
  });
}

function requestText(port, requestPath, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        timeout: timeoutMs,
        headers: options.headers ?? {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({
          ok: true,
          statusCode: res.statusCode ?? 0,
          body,
        }));
      },
    );
    req.on('error', () => resolve({ ok: false, statusCode: 0, body: '' }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, body: '' });
    });
    req.end();
  });
}

function requestBytes(port, requestPath, timeoutMs, options = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        timeout: timeoutMs,
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          ok: true,
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }));
      },
    );
    req.on('error', () => resolve({ ok: false, statusCode: 0, headers: {}, body: Buffer.alloc(0) }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, headers: {}, body: Buffer.alloc(0) });
    });
    req.end();
  });
}

async function requestOk(port, timeoutMs) {
  const res = await requestJson(port, '/api/health', timeoutMs);
  return res.ok && res.statusCode === 200 && res.body?.app === 'stashbase' && res.body?.ok === true;
}

async function requestApi(port, method, requestPath, body, timeout = 15_000) {
  const res = await requestJson(port, requestPath, timeout, {
    method,
    body,
    headers: { 'x-stashbase-window-id': 'packaged-smoke' },
  });
  if (!res.ok || res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`${method} ${requestPath} failed: status=${res.statusCode} body=${JSON.stringify(res.body)}`);
  }
  return res.body;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sidecarCandidates(root, name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const base = path.join(root, 'python', 'sidecar');
  return [
    path.join(base, name, exe),
    path.join(base, exe),
  ];
}

function findSidecarExecutable(root, name) {
  return sidecarCandidates(root, name).find((candidate) => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  }) ?? sidecarCandidates(root, name)[0];
}

async function checkPdfResources(port) {
  // PDF JavaScript is already bundled into the renderer. These resources are
  // fetched at runtime and must survive removal of pdfjs-dist's duplicate builds.
  for (const [directory, file] of [
    ['cmaps', 'Adobe-Japan1-UCS2.bcmap'],
    ['standard_fonts', 'LiberationSans-Regular.ttf'],
    ['wasm', 'openjpeg.wasm'],
  ]) {
    const response = await requestBytes(port, `/pdfjs-assets/${directory}/${file}`, 5_000);
    if (!response.ok || response.statusCode !== 200 || response.body.length === 0) {
      throw new Error(`Packaged PDF resource unavailable: ${directory}/${file}`);
    }
  }
  console.log('[smoke] packaged PDF fonts, CMaps and WASM are available');
}

async function waitForServer(port, child, output) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode != null || child.signalCode != null) break;
    if (await requestOk(port, 250)) return;
    await sleep(150);
  }

  const tail = output.join('').slice(-8_000);
  throw new Error(`Packaged server did not respond on :${port} within 10s.\n${tail}`);
}

function assertFile(file, label) {
  if (!fs.existsSync(file)) throw new Error(`Missing ${label}: ${file}`);
}

async function assertPackagedHealth(port, expected) {
  const res = await requestJson(port, '/api/health', 1000);
  if (!res.ok || res.statusCode !== 200 || !res.body || typeof res.body !== 'object') {
    throw new Error(`packaged health probe failed: status=${res.statusCode}`);
  }
  for (const [key, value] of Object.entries(expected)) {
    if (res.body[key] !== value) {
      throw new Error(
        `packaged health ${key} mismatch:\n` +
          `  expected: ${value}\n` +
          `  actual: ${res.body[key]}`,
      );
    }
  }
}

async function assertPackagedRendererWorkers(port) {
  const page = await requestText(port, '/', 5_000);
  const entryPath = page.body.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
  if (!page.ok || page.statusCode !== 200 || !entryPath) {
    throw new Error(`packaged renderer entry is unavailable: status=${page.statusCode}`);
  }
  const entry = await requestText(port, entryPath, 5_000);
  if (!entry.ok || entry.statusCode !== 200) {
    throw new Error(`packaged renderer entry is unavailable: status=${entry.statusCode}`);
  }

  const workerPattern = /\bdocx(?:Preview|-preview)\.worker-[A-Za-z0-9_-]+\.js\b/i;
  let workerName = entry.body.match(workerPattern)?.[0];
  if (!workerName) {
    const docxChunkName = entry.body.match(/\bDocxPreview-[A-Za-z0-9_-]+\.js\b/)?.[0];
    if (!docxChunkName) {
      throw new Error('packaged renderer does not reference the DOCX preview chunk');
    }
    const docxChunk = await requestText(port, `/assets/${docxChunkName}`, 5_000);
    workerName = docxChunk.body.match(workerPattern)?.[0];
    if (!docxChunk.ok || docxChunk.statusCode !== 200 || !workerName) {
      throw new Error(`packaged DOCX preview chunk does not reference its worker: status=${docxChunk.statusCode}`);
    }
  }
  let worker = await requestText(port, `/assets/${workerName}`, 5_000);
  if (worker.ok && worker.statusCode === 200 && !/convertToHtml/.test(worker.body)) {
    const nestedWorkerName = worker.body.match(workerPattern)?.[0];
    if (nestedWorkerName && nestedWorkerName !== workerName) {
      workerName = nestedWorkerName;
      worker = await requestText(port, `/assets/${workerName}`, 5_000);
    }
  }
  if (!worker.ok || worker.statusCode !== 200 || !/convertToHtml/.test(worker.body)) {
    throw new Error(`packaged DOCX renderer worker is unavailable: status=${worker.statusCode}`);
  }
  console.log('[smoke] packaged renderer serves the DOCX worker asset from app.asar');
}

async function assertPackagedUserFlow(port, home) {
  const folderRoot = fixtureFolder(home);
  fs.mkdirSync(path.join(folderRoot, '项目 A', '子目录'), { recursive: true });
  fs.writeFileSync(path.join(folderRoot, 'README Windows.md'), '# Hello Windows\n\nkeyword-one body\n', 'utf8');
  fs.writeFileSync(path.join(folderRoot, '项目 A', '测试 file.md'), '# Nested Note\n\nkeyword-two nested\n', 'utf8');
  fs.writeFileSync(path.join(folderRoot, 'page with space.html'), '<h1>HTML Test</h1> keyword-one', 'utf8');
  fs.writeFileSync(path.join(folderRoot, '项目 A', '子目录', 'deep.md'), '# Deep\n\nkeyword-three\n', 'utf8');
  copySources(folderRoot, 'project-a');

  const opened = await requestApi(port, 'POST', '/api/projects/open', { path: folderRoot });
  if (opened?.current?.name !== 'StashBase Demo') {
    throw new Error(`open folder returned unexpected payload: ${JSON.stringify(opened)}`);
  }

  const listing = await requestApi(port, 'GET', '/api/files');
  const files = (listing?.files ?? []).map((file) => file.name).sort();
  const folders = (listing?.folders ?? []).map((folder) => folder.path).sort();
  const expectedFiles = ['README Windows.md', 'page with space.html', 'sources/interview.docx', '项目 A/测试 file.md', '项目 A/子目录/deep.md'];
  for (const expected of expectedFiles) {
    if (!files.includes(expected)) throw new Error(`file listing missing ${expected}: ${JSON.stringify(listing)}`);
  }
  for (const expected of ['项目 A', '项目 A/子目录']) {
    if (!folders.includes(expected)) throw new Error(`folder listing missing ${expected}: ${JSON.stringify(listing)}`);
  }

  const nested = await requestApi(port, 'GET', `/api/files/${encodePath('项目 A/测试 file.md')}`);
  if (!/Nested Note/.test(nested?.content ?? '')) throw new Error(`nested file read failed: ${JSON.stringify(nested)}`);

  const html = await requestApi(port, 'GET', `/api/files/${encodePath('page with space.html')}`);
  if (html?.format !== 'html') throw new Error(`HTML file read failed: ${JSON.stringify(html)}`);

  await requestApi(port, 'POST', '/api/files/prepare', { path: 'sources/interview.docx' });
  const docxReadUrl = `/api/project/file?path=${encodeURIComponent(path.join(folderRoot, 'sources/interview.docx'))}`;
  const docxDeadline = Date.now() + 20_000;
  let docxRead = null;
  while (Date.now() < docxDeadline) {
    docxRead = await requestText(port, docxReadUrl, 15_000, {
      headers: { 'x-stashbase-window-id': 'packaged-smoke' },
    });
    if (docxRead.ok && docxRead.statusCode === 200) break;
    if (docxRead.statusCode !== 409) {
      throw new Error(`packaged DOCX read failed: status=${docxRead.statusCode} body=${docxRead.body.slice(0, 1_000)}`);
    }
    await sleep(100);
  }
  if (!docxRead?.ok || docxRead.statusCode !== 200) {
    const conversionStatus = await requestApi(port, 'GET', '/api/index-status');
    throw new Error(`packaged DOCX conversion did not finish: ${JSON.stringify(conversionStatus)}`);
  }
  const docxPayload = JSON.parse(docxRead.body);
  if (docxPayload.format !== 'docx-derived-md') {
    throw new Error(`packaged DOCX read returned unexpected format: ${JSON.stringify(docxPayload)}`);
  }
  if (!/docx-searchable-token/.test(docxPayload.content ?? '')) {
    throw new Error(`packaged DOCX read lost fixture content: ${String(docxPayload.content ?? '').slice(0, 1_000)}`);
  }
  if (!/stashbase-docx-conversion: complete/.test(docxPayload.content ?? '')) {
    throw new Error('packaged DOCX read is missing the durable completion marker');
  }
  if (/\son[a-z]+\s*=/i.test(docxPayload.content ?? '')) {
    throw new Error('packaged DOCX preview contains an inline event handler');
  }
  console.log('[smoke] packaged DOCX worker converted a fixture from app.asar');

  await requestApi(port, 'POST', '/api/folders', { path: 'New Folder' });
  const created = await requestApi(port, 'POST', '/api/files', {
    name: 'draft windows',
    dir: 'New Folder',
    content: '# Draft\n\nkeyword-four',
  });
  if (created?.name !== 'New Folder/draft windows.md') {
    throw new Error(`create note returned unexpected name: ${JSON.stringify(created)}`);
  }

  const renamed = await requestApi(port, 'PATCH', `/api/files/${encodePath(created.name)}`, {
    new_name: 'renamed windows.md',
    cascade: false,
  });
  if (renamed?.name !== 'New Folder/renamed windows.md') {
    throw new Error(`basename rename did not preserve parent folder: ${JSON.stringify(renamed)}`);
  }

  const moved = await requestApi(port, 'PATCH', `/api/files/${encodePath(renamed.name)}`, {
    new_name: '项目 A/moved windows.md',
    cascade: false,
  });
  if (moved?.name !== '项目 A/moved windows.md') {
    throw new Error(`full-path move returned unexpected name: ${JSON.stringify(moved)}`);
  }

  const movedBody = await requestApi(port, 'GET', `/api/files/${encodePath('项目 A/moved windows.md')}`);
  if (!/keyword-four/.test(movedBody?.content ?? '')) throw new Error(`moved file read failed: ${JSON.stringify(movedBody)}`);

  const keyword = await requestApi(port, 'POST', '/api/project/keyword-search', {
    folder: folderRoot,
    query: 'keyword-one',
  });
  assert.deepEqual(keyword.files.map(file => file.path).sort(), ['README Windows.md', 'page with space.html']);

  // An in-app move must be discoverable immediately, before any external sync.
  const movedSearch = await requestApi(port, 'POST', '/api/project/keyword-search', {
    folder: folderRoot,
    query: 'keyword-four',
  });
  const movedPaths = (movedSearch?.files ?? []).map((file) => file.path.replaceAll('\\', '/'));
  if (movedPaths.length !== 1 || movedPaths[0] !== '项目 A/moved windows.md') {
    throw new Error(`keyword search after move returned unexpected paths: ${JSON.stringify(movedSearch)}`);
  }

  await requestApi(port, 'DELETE', `/api/files/${encodePath('项目 A/moved windows.md')}`);
  const deletedSearch = await requestApi(port, 'POST', '/api/project/keyword-search', {
    folder: folderRoot,
    query: 'keyword-four',
  });
  assert.equal(deletedSearch.totalMatches, 0, 'A deleted note still appears in search');

  // Exercise the explicit refresh a returning window uses after an external edit.
  const query = new URLSearchParams({ folder: folderRoot });
  const statusPath = '/api/index-status?' + query;
  const before = await requestApi(port, 'GET', statusPath);
  fs.writeFileSync(path.join(folderRoot, 'README Windows.md'), '# Edited outside StashBase\n', 'utf8');
  const sync = await requestApi(port, 'POST', '/api/sync?' + query + '&fresh=true');
  assert.ok(!sync.cancelled, 'External refresh was cancelled');
  const after = await requestApi(port, 'GET', statusPath);
  assert.ok(after.treeVersion > before.treeVersion, 'External refresh did not notify the file tree');
  const refreshed = await requestApi(port, 'POST', '/api/project/keyword-search', {
    folder: folderRoot, query: 'keyword-one',
  });
  assert.deepEqual(refreshed.files.map(file => file.path), ['page with space.html']);
  await requestApi(port, 'DELETE', `/api/folders/${encodePath('New Folder')}`);
  console.log('[smoke] packaged user file flow passed');
  return folderRoot;
}

function runProcess(command, commandArgs, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      const tail = out.trim() ? `\n${out.slice(-4_000)}` : '';
      reject(new Error(`${path.basename(command)} timed out${tail}`));
    }, options.timeoutMs ?? 10_000);
    child.stdout.on('data', (chunk) => { out += chunk.toString(); });
    child.stderr.on('data', (chunk) => { out += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output: out });
    });
  });
}

function piFixturePreload() {
  const source = `
    const actualFetch = globalThis.fetch;
    const profile = 'stashbase-agent-default';
    globalThis.fetch = async (input, options) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.origin !== 'https://api.stashbase.ai') return actualFetch(input, options);
      if (url.pathname === '/v1/agent/models') return Response.json({ models: [{
        id: profile, version: 1, displayName: 'Fixture', isDefault: true, contextTokenLimit: 128000, outputTokenLimit: 8000
      }] });
      if (url.pathname !== '/v1/agent/chat/completions') throw new Error('Unexpected hosted API call in packaged smoke.');
      const request = JSON.parse(Buffer.from(options.body).toString());
      const result = request.messages.find(message => message.role === 'tool');
      if (!JSON.stringify(request.messages).includes(${JSON.stringify(legacyPrompt)})) {
        throw new Error('Packaged Pi did not receive the imported conversation.');
      }
      if (result && !JSON.stringify(result.content).includes('README Windows.md')) {
        throw new Error('The packaged Pi tool did not return the project file.');
      }
      const delta = result ? { content: 'probe ok' } : { tool_calls: [{
        index: 0, id: 'fixture-glob', type: 'function',
        function: { name: 'glob', arguments: JSON.stringify({ pattern: '*.md' }) }
      }] };
      const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
        id: 'packaged-fixture', object: 'chat.completion.chunk', created: 1, model: profile,
        choices: [{ index: 0, delta, finish_reason }]
      }) + '\\n\\n';
      return new Response(frame(delta, null) + frame({}, result ? 'stop' : 'tool_calls') + 'data: [DONE]\\n\\n',
        { headers: { 'content-type': 'text/event-stream' } });
    };
  `;
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

async function assertPackagedPiTurn(port, folder) {
  const query = new URLSearchParams({ agent: 'stashbase', folder, windowId: 'packaged-smoke', access: 'auto', resume: legacyHistoryId });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/agent?${query}`);
  try {
    await new Promise((resolve, reject) => {
      let text = '';
      const deadline = setTimeout(() => reject(new Error('Packaged Pi did not complete a turn.')), 20_000);
      const finish = (error) => { clearTimeout(deadline); error ? reject(error) : resolve(); };
      socket.once('error', finish);
      socket.once('close', () => finish(new Error('Packaged Pi closed during the probe.')));
      socket.on('message', data => {
        try {
          const message = JSON.parse(data.toString());
          const event = message.t === 'stream' ? message.event : message;
          if (event.t === 'session-id' && event.id !== legacyHistoryId) finish(new Error('Packaged Pi changed the imported conversation ID.'));
          if (event.t === 'ready') socket.send(JSON.stringify({ t: 'prompt', text: 'Find the Markdown files and say probe ok.' }));
          if (event.t === 'text') text += event.delta;
          if (event.t === 'error' || event.t === 'exit') finish(new Error(event.message ?? 'Packaged Pi exited.'));
          if (event.t === 'turn-end') finish(event.isError || text !== 'probe ok'
            ? new Error(`Unexpected packaged Pi result ${JSON.stringify(text)}`) : undefined);
        } catch (error) { finish(error); }
      });
    });
    console.log('[smoke] packaged Pi completed a model turn using the packaged project search tool');
  } finally { socket.close(); }
}

async function smokeElectronMainDependencies(electronBin, appRoot, resourcesPath) {
  const entry = path.join(appRoot, 'electron', 'multi-window.cjs');
  const mainEntry = path.join(appRoot, 'electron', 'main.cjs');
  const probeScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const { createRequire } = require('node:module');
    const [appRoot, entry, mainEntry] = process.argv.slice(1);
    require(entry);
    createRequire(mainEntry)('electron-updater');
    const missing = [];
    function walk(dir) {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        if (ent.name.startsWith('@')) {
          for (const sub of fs.readdirSync(path.join(dir, ent.name), { withFileTypes: true })) {
            check(path.join(dir, ent.name, sub.name));
          }
        } else {
          check(path.join(dir, ent.name));
        }
      }
    }
    function check(pkgDir) {
      const pj = path.join(pkgDir, 'package.json');
      if (!fs.existsSync(pj)) return;
      const manifest = JSON.parse(fs.readFileSync(pj, 'utf8'));
      for (const dep of Object.keys(manifest.dependencies || {})) {
        let cur = pkgDir;
        let found = false;
        while (cur === appRoot || cur.startsWith(appRoot + path.sep)) {
          if (fs.existsSync(path.join(cur, 'node_modules', dep, 'package.json'))) { found = true; break; }
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
        if (!found) missing.push(manifest.name + '@' + manifest.version + ' -> ' + dep);
      }
      walk(path.join(pkgDir, 'node_modules'));
    }
    walk(path.join(appRoot, 'node_modules'));
    if (missing.length > 0) {
      console.error('Missing packaged production dependencies:\\n' + missing.join('\\n'));
      process.exit(1);
    }
  `;
  const probe = await runProcess(
    electronBin,
    ['-e', probeScript, appRoot, entry, mainEntry],
    {
      cwd: resourcesPath,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeoutMs: 10_000,
    },
  );
  if (probe.code !== 0) {
    throw new Error(
      `packaged Electron main dependency load failed: exit=${probe.code ?? probe.signal}\n${probe.output.slice(-4_000)}`,
    );
  }
  console.log('[smoke] packaged Electron main dependencies load from app.asar');
}

async function smokePackagedWindow(electronBin, home, resourcesPath) {
  const reportFile = path.join(home, 'gui-smoke-report.json');
  const userDataDir = path.join(home, 'gui-smoke-profile');
  const guiPort = 18_000 + Math.floor(Math.random() * 20_000);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    STASHBASE_TELEMETRY_DISABLED: '1',
    STASHBASE_WINDOW_SMOKE_REPORT: reportFile,
  };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronArgs = [
    `--user-data-dir=${userDataDir}`,
    `--port=${guiPort}`,
  ];
  if (process.platform === 'linux' && process.env.CI === 'true') {
    electronArgs.unshift('--no-sandbox');
  }

  let command = electronBin;
  let args = electronArgs;
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    command = 'xvfb-run';
    args = ['-a', electronBin, ...electronArgs];
  }

  const run = await runProcess(command, args, {
    cwd: resourcesPath,
    env,
    timeoutMs: 35_000,
  });
  if (run.code !== 0) {
    const reportDetail = fs.existsSync(reportFile) ? `\nreport=${fs.readFileSync(reportFile, 'utf8')}` : '';
    throw new Error(
      `packaged GUI window smoke exited abnormally: code=${run.code ?? run.signal}${reportDetail}\n${run.output.slice(-4_000)}`,
    );
  }
  if (!fs.existsSync(reportFile)) {
    throw new Error(`packaged GUI window smoke exited 0 without writing report\n${run.output.slice(-4_000)}`);
  }
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  if (!report.ok || !report.preloadReady || !(report.rootChildCount > 0) || !String(report.url || '').startsWith('app://renderer/')) {
    throw new Error(`packaged GUI window smoke reported invalid state: ${JSON.stringify(report)}`);
  }
  // Confirm the owned server exited cleanly with the window (no orphan listener).
  const stillUp = await requestOk(guiPort, 500);
  if (stillUp) {
    throw new Error(`packaged GUI window quit left an orphan server listening on :${guiPort}`);
  }
  console.log(`[smoke] packaged GUI window mounted (${report.url}, root children=${report.rootChildCount}) and quit cleanly`);
}

async function smoke(appPath, home) {
  const layout = packagedLayout(appPath);
  const { resourcesPath, appRoot, electronBin } = layout;
  const localDataRoot = path.join(home, 'data');
  const fuseWire = await getCurrentFuseWire(electronBin);
  for (const [name, option] of [
    ['runAsNode', FuseV1Options.RunAsNode],
    ['enableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable],
    ['enableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments],
  ]) {
    const expected = pkg.build.electronFuses[name] ? 49 : 48; // fuse wire uses ASCII '1' / '0'
    if (fuseWire[option] !== expected) throw new Error(`Packaged Electron fuse ${name} does not match build policy`);
  }
  console.log('[smoke] packaged Electron fuse policy verified');
  const serverEntry = path.join(appRoot, 'dist', 'server', 'index.mjs');
  if (fs.existsSync(findSidecarExecutable(resourcesPath, 'stashbase-daemon'))) throw new Error('Installer still includes the retired index daemon');
  const bundledExtractBin = findSidecarExecutable(resourcesPath, 'stashbase-extract');
  if (fs.existsSync(bundledExtractBin)) throw new Error('Base installer unexpectedly includes the downloadable extractor');
  const ripgrepBin = path.join(resourcesPath, 'agent', process.platform === 'win32' ? 'rg.exe' : 'rg');
  assertFile(electronBin, 'packaged Electron binary');
  assertFile(appRoot, 'app.asar');
  assertFile(ripgrepBin, 'packaged Agent ripgrep binary');
  assertFile(path.join(resourcesPath, 'python', 'extractor-runtime.json'), 'pinned extractor component manifest');

  await smokeElectronMainDependencies(electronBin, appRoot, resourcesPath);
  await smokePackagedWindow(electronBin, home, resourcesPath);
  const ripgrepProbe = await runProcess(ripgrepBin, ['--version'], { timeoutMs: 10_000 });
  if (ripgrepProbe.code !== 0 || !/^ripgrep \d+/m.test(ripgrepProbe.output)) {
    throw new Error(`unexpected packaged ripgrep binary: exit=${ripgrepProbe.code} output=${ripgrepProbe.output.trim()}`);
  }
  const sourceHistory = path.join(localDataRoot, 'opencode', 'data', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(sourceHistory), { recursive: true });
  const seedArgs = piHistorySeedArgs(sourceHistory, fixtureFolder(home), legacyHistoryId, legacyPrompt, legacyReply);
  const sqliteProbe = await runProcess(electronBin, seedArgs, {
    cwd: resourcesPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: 15_000,
  });
  if (sqliteProbe.code !== 0) throw new Error(`packaged SQLite history fixture failed: ${sqliteProbe.output}`);
  const sourceHistoryHash = digest(sourceHistory);
  console.log('[smoke] packaged ripgrep and built-in SQLite verified');
  {
    const componentHome = path.join(home, 'data', 'ext');
    const manifest = JSON.parse(fs.readFileSync(path.join(resourcesPath, 'python', 'extractor-runtime.json'), 'utf8'));
    const archive = path.join(releaseDir, manifest.asset);
    assertFile(archive, 'release extractor component');
    const fixtureServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': fs.statSync(archive).size });
      fs.createReadStream(archive).pipe(res);
    });
    await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
    try {
      const runtime = createExtractorRuntime({
        root: componentHome, manifest: async () => manifest,
        fetch: (_url, options) => fetch(`http://127.0.0.1:${fixtureServer.address().port}/component`, options),
      });
      const extractBin = await runtime.ensure(AbortSignal.timeout(120_000));
      const offline = createExtractorRuntime({ root: componentHome, manifest: async () => manifest, fetch: async () => { throw new Error('offline'); } });
      if (await offline.ensure() !== extractBin) throw new Error('Installed component was not reused offline');
      console.log('[smoke] downloaded, verified, installed and reused the independent PDF/OCR component');
    } finally {
      fixtureServer.closeAllConnections();
      await new Promise((resolve) => fixtureServer.close(resolve));
    }
  }

  const port = Number(argValue('--port')) || 18_000 + Math.floor(Math.random() * 20_000);
  const folderHome = path.join(home, 'folders');
  const appData = path.join(home, 'AppData', 'Roaming');
  const localAppData = path.join(home, 'AppData', 'Local');
  const settings = path.join(home, '.stashbase', 'config.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ account: { session: {
    userId: fixtureUser, email: fixtureEmail, accessToken: 'fixture',
    sessionToken: fixtureSessionToken, expiresAt: Math.floor(Date.now() / 1000) + 3600,
  } } }), { mode: 0o600 });

  console.log(`[smoke] app ${path.relative(root, appPath)}`);
  console.log(`[smoke] server ${serverEntry}`);
  console.log(`[smoke] port ${port}`);

  const api = (method, url, body, timeout) => requestApi(port, method, url, body, timeout);
  async function withServer(run) {
    const output = [];
    const authFixture = await startPackagedPiAuthFixture();
    const child = spawn(electronBin, ['--use-system-ca', '--import', piFixturePreload(), serverEntry, `--port=${port}`], {
      cwd: resourcesPath,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HOME: home,
        USERPROFILE: home,
        HOMEDRIVE: path.parse(home).root.replace(/[\\/]$/, ''),
        HOMEPATH: home.slice(path.parse(home).root.length - (path.parse(home).root.endsWith(path.sep) ? 1 : 0)),
        APPDATA: appData,
        LOCALAPPDATA: localAppData,
        STASHBASE_FOLDER_HOME: folderHome,
        STASHBASE_LOCAL_DATA_ROOT: localDataRoot,
        STASHBASE_APP_ROOT: appRoot,
        STASHBASE_RESOURCES_PATH: resourcesPath,
        STASHBASE_PACKAGED: '1',
        STASHBASE_ISOLATED_AGENTS: '1',
        STASHBASE_AUTH_NETWORK_PORT: String(authFixture.port),
        STASHBASE_AUTH_NETWORK_TOKEN: authFixture.token,
        STASHBASE_TELEMETRY_DISABLED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout.on('data', (chunk) => output.push(chunk.toString()));
    child.stderr.on('data', (chunk) => output.push(chunk.toString()));

    try {
      await waitForServer(port, child, output);
      await assertPackagedHealth(port, {
        app: 'stashbase',
        ok: true,
        protocolVersion: 1,
        appRoot,
        resourcesPath,
      });
      console.log('[smoke] packaged server responded');
      const result = await run();
      if (result?.failures?.length && output.length) {
        console.error('[smoke] packaged server log tail:\n' + output.join('').slice(-4000));
      }
      return result;
    } finally {
      try {
        if (child.exitCode == null && child.signalCode == null) {
          const exited = once(child, 'exit');
          const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
          try {
            child.kill('SIGTERM');
            await exited;
          } finally { clearTimeout(force); }
        }
      } finally { await authFixture.close(); }
    }
  }
  const draft = await withServer(async () => {
    await checkPdfResources(port);
    const telemetry = await requestApi(port, 'GET', '/api/telemetry');
    if (telemetry.available !== false) throw new Error('Packaged smoke must disable telemetry before exercising user flows');
    await assertPackagedRendererWorkers(port);
    const smokeFolderRoot = await assertPackagedUserFlow(port, home);
    const scope = new URLSearchParams({ folder: smokeFolderRoot });
    const sessions = await api('GET', `/api/agents/stashbase/sessions?${scope}`);
    assert.ok(sessions.some(session => session.id === legacyHistoryId && session.title === 'Legacy chat'));
    const historyUrl = `/api/agents/stashbase/sessions/${legacyHistoryId}/replay?${scope}`;
    const earlier = await api('GET', historyUrl);
    assert.deepEqual(earlier.messages.map(message => message.text), [legacyPrompt, legacyReply]);
    await assertPackagedPiTurn(port, smokeFolderRoot);
    const replay = await api('GET', historyUrl);
    assert.deepEqual(replay.messages.slice(0, 2), earlier.messages);
    assert.equal(replay.messages.at(-1).text, 'probe ok');
    assert.equal(digest(sourceHistory), sourceHistoryHash);
    console.log('[smoke] packaged OpenCode history migrated, resumed and preserved its source database');
    const mcpStatus = await requestApi(port, 'GET', '/api/mcp/status');
    const mcpConfig = mcpStatus.config?.mcpServers?.stashbase;
    assertFile(mcpConfig?.command, 'packaged stdio MCP launcher');
    const transport = new StdioClientTransport({
      command: mcpConfig.command,
      args: mcpConfig.args ?? [],
      cwd: home,
      env: {
        HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: localAppData,
        HOMEDRIVE: path.parse(home).root.replace(/[\\/]$/, ''),
        HOMEPATH: home.slice(path.parse(home).root.length - (path.parse(home).root.endsWith(path.sep) ? 1 : 0)),
        PATH: process.env.PATH ?? '', ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        STASHBASE_TELEMETRY_DISABLED: '1',
      },
      stderr: 'inherit',
    });
    const mcp = new Client({ name: 'packaged-smoke', version: '1.0.0' });
    try {
      await mcp.connect(transport, { timeout: 10_000 });
      const projects = await mcp.callTool({ name: 'list_projects', arguments: {} }, undefined, { timeout: 10_000 });
      if (projects.isError || !JSON.stringify(projects.content).includes('StashBase Demo')) {
        throw new Error(`Packaged stdio MCP could not read the host project: ${JSON.stringify(projects)}`);
      }
      return await acceptProject({
        api,
        rawApi: (method, url, body, timeout = 15_000) => requestJson(port, url, timeout, {
          method,
          body,
          headers: { 'x-stashbase-window-id': 'packaged-smoke' },
        }),
        mcp, folder: smokeFolderRoot,
        async checkAsset(name) {
          const asset = await requestBytes(port, '/asset/__window/packaged-smoke/' + encodePath(name), 10_000);
          assert.equal(asset.statusCode, 200, name);
          assert.deepEqual(asset.body, fs.readFileSync(path.join(smokeFolderRoot, name)));
        },
        async fetchAsset(name) {
          return await requestBytes(port, '/asset/__window/packaged-smoke/' + encodePath(name), 20_000);
        },
      });
    } finally {
      await mcp.close();
      await transport.close();
    }
  });
  await withServer(async () => {
    await api('POST', '/api/projects/open', { path: draft.folder });
    const read = await api('GET', '/api/files/' + encodePath(draft.name));
    assert.equal(read.content, draft.saved);
    console.log('[acceptance] PASS saved Markdown reopened after server restart');
  });
  if (draft.failures.length) throw new Error('Packaged acceptance failed: ' + draft.failures.join(', '));
}

// Node resolves relative to the entry point, even when cwd is elsewhere.
// Preserve framework links without leaving a link back into the checkout.
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-')));
try {
  const source = findPackagedApp();
  const app = path.join(sandbox, path.basename(source));
  const home = path.join(sandbox, 'home');
  if (sandbox.startsWith(fs.realpathSync(root) + path.sep)) throw new Error('Set the temp directory outside the checkout');
  fs.cpSync(source, app, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
  await installSpeechFixture(root, home, args);
  // Only the harness needs access to CI tooling and the pinned model cache.
  // Do not forward provider credentials, developer overrides or signing keys.
  // Preserve baseline Windows OS paths required by PowerShell/.NET/WinRT.
  for (const key of Object.keys(process.env)) {
    if (!/^(PATH|SYSTEMROOT|WINDIR|PATHEXT|COMSPEC|SYSTEMDRIVE|TEMP|TMP|TMPDIR|LANG|LC_ALL|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|COMMONPROGRAMFILES\(X86\)|ALLUSERSPROFILE|PSMODULEPATH|PUBLIC|CI|DISPLAY|XAUTHORITY)$/i.test(key))
      delete process.env[key];
  }
  process.env.STASHBASE_TELEMETRY_DISABLED = '1';
  process.env.NO_PROXY = '127.0.0.1,localhost,::1';
  process.env.HTTP_PROXY = process.env.HTTPS_PROXY = 'http://127.0.0.1:1';
  process.env.PATH = (process.env.PATH ?? '').split(path.delimiter)
    .filter(dir => path.isAbsolute(dir) && !dir.includes('node_modules') && !dir.startsWith(root)).join(path.delimiter);
  process.env.HOME = process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  fs.mkdirSync(process.env.APPDATA, { recursive: true });
  fs.mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
  process.chdir(sandbox);
  await smoke(app, home);
} finally {
  process.chdir(root);
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
