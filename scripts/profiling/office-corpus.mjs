// Office-format corpus preparation, isolated visual review, and headless baseline checks.
//
// Usage:
//   pnpm profile:office --prepare                 # generate profiling.nosync/office-corpus/project
//   pnpm profile:office --prepare --corpus <dir>  # also copy custom samples into 99-custom/
//   pnpm profile:office --open                    # open the corpus in an isolated Electron window
//   pnpm profile:office --label before            # run headless prep/preview/agent/search baseline
//   pnpm profile:office --diff before,after       # diff two saved snapshots

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  hostProbeArguments,
  launchApp,
  parseArguments,
  processTreeMemory,
  profilingDirectory,
  readHostProbe,
  repositoryRoot,
  sourceRevision,
} from './harness.mjs';
import { isolatedEnvironment } from '../testing/environment.ts';
import {
  LOCK_FILES,
  OFFICE_CORPUS_FILES,
  OFFICE_SEARCH_QUERIES,
  writeOfficeCorpusProject,
} from './office-fixtures.mjs';

const options = parseArguments(process.argv.slice(2), {
  prepare: false,
  open: false,
  label: '',
  diff: '',
  corpus: '',
  port: 8192,
  keep: false,
  renderer: 'dev',
});

const scenarioDir = profilingDirectory('office-corpus');
const defaultProjectDir = path.join(scenarioDir, 'project');

class UsageError extends Error {}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

function encodePathSegments(relPath) {
  return relPath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

async function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function startHost(profile, logFile, port) {
  if (!(await portIsFree(port))) {
    throw new UsageError(`Port ${port} is in use. Stop the other run or pass --port.`);
  }
  const token = crypto.randomBytes(16).toString('hex');
  const env = { ...isolatedEnvironment(profile), STASHBASE_SHUTDOWN_TOKEN: token, STASHBASE_DEV_RUNTIME: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = fs.openSync(logFile, 'a');
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', 'tsx', ...hostProbeArguments, 'server/index.ts', `--port=${port}`], {
    cwd: repositoryRoot,
    env,
    stdio: ['ignore', output, output, 'ipc'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  fs.closeSync(output);

  const origin = `http://127.0.0.1:${port}`;
  const childExited = () => child.exitCode !== null || child.signalCode !== null;

  const stop = async () => {
    if (childExited()) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    await fetch(`${origin}/api/internal/shutdown`, {
      method: 'POST',
      headers: { 'x-stashbase-shutdown-token': token },
    }).catch(() => undefined);
    if (await Promise.race([exited.then(() => true), delay(15_000).then(() => false)])) return;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
    if (!childExited()) await exited;
  };

  try {
    for (;;) {
      if (childExited()) {
        throw new UsageError(`Host exited unexpectedly (${child.signalCode ?? child.exitCode}). Log: ${logFile}`);
      }
      if (performance.now() - started > 90_000) throw new UsageError(`Host did not start within 90 s. Log: ${logFile}`);
      try {
        if ((await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) break;
      } catch {
        // Not listening yet.
      }
      await delay(100);
    }
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    origin,
    startupMs: Math.round(performance.now() - started),
    stop,
    async memory() {
      const probe = await readHostProbe(child).catch(() => null);
      return {
        ...processTreeMemory(child.pid),
        ...(probe ? { hostPeakRssMb: probe.memory.peakRssMb } : {}),
      };
    },
  };
}

async function rawRequest(origin, method, route, body) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const text = method === 'HEAD' ? '' : await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, headers: response.headers, json, text };
}

async function jsonRequest(origin, method, route, body) {
  const res = await rawRequest(origin, method, route, body);
  if (!res.ok) {
    throw new Error(`${method} ${route} returned HTTP ${res.status}: ${res.text.slice(0, 300)}`);
  }
  return res.json;
}

async function waitForPreparation(origin, projectDir, convertiblePaths) {
  const started = performance.now();
  const deadline = started + 10 * 60_000;
  const prepared = new Set();
  const failureMap = new Map();

  for (;;) {
    if (performance.now() > deadline) {
      throw new Error('Timed out waiting for office-corpus preparation to settle.');
    }
    const status = await jsonRequest(origin, 'GET', `/api/index-status?${new URLSearchParams({ folder: projectDir })}`);
    failureMap.clear();
    for (const failure of status.preparationFailures ?? []) {
      const normalized = failure.path.replaceAll('\\', '/');
      failureMap.set(normalized, failure.error || failure.reason || 'failed');
    }
    for (const rel of convertiblePaths) {
      if (prepared.has(rel) || failureMap.has(rel)) continue;
      const res = await rawRequest(origin, 'GET', `/api/project/file?${new URLSearchParams({ path: path.join(projectDir, rel) })}`);
      if (res.ok && res.json?.derived) prepared.add(rel);
    }
    const idle = (status.pendingConversions?.length ?? 0) === 0
      && Object.keys(status.conversionProgress ?? {}).length === 0;
    if (idle && prepared.size + failureMap.size >= convertiblePaths.length) {
      await jsonRequest(origin, 'POST', `/api/sync?${new URLSearchParams({ folder: projectDir, fresh: 'true' })}`);
      return {
        preparationMs: Math.round(performance.now() - started),
        prepared: [...prepared].sort(),
        failed: Object.fromEntries([...failureMap.entries()].sort(([a], [b]) => a.localeCompare(b))),
      };
    }
    await delay(400);
  }
}

async function probeUiSurface(origin, projectDir, relPath, treeFormat) {
  const folderQuery = new URLSearchParams({ folder: projectDir }).toString();
  const encoded = encodePathSegments(relPath);

  if (treeFormat === 'md' || treeFormat === 'txt' || treeFormat === 'html' || treeFormat === 'json') {
    const res = await rawRequest(origin, 'GET', `/api/files/${encoded}?${folderQuery}`);
    return {
      route: '/api/files',
      httpStatus: res.status,
      kind: res.json?.error ? `error:${res.json.error.code}` : 'text',
      encoding: res.json?.encoding ?? null,
      chars: typeof res.json?.content === 'string' ? res.json.content.length : 0,
      message: res.json?.error?.message ?? (res.ok ? null : res.json?.error ?? res.text.slice(0, 160)),
    };
  }

  if (treeFormat === 'csv') {
    const tableRes = await rawRequest(origin, 'GET', `/api/file-table/${encoded}?start=0&count=25&${folderQuery}`);
    const sourceRes = await rawRequest(origin, 'GET', `/api/files/${encoded}?${folderQuery}`);
    const tableKind = tableRes.ok
      ? (tableRes.json?.kind ?? 'table')
      : `error:${tableRes.json?.code ?? tableRes.status}`;
    return {
      route: '/api/file-table',
      httpStatus: tableRes.status,
      kind: tableKind,
      encoding: tableRes.json?.encoding ?? null,
      delimiter: tableRes.json?.delimiter ?? null,
      rowCount: tableRes.json?.rowCount ?? tableRes.json?.rows?.length ?? null,
      sourceStatus: sourceRes.json?.error?.code ?? (sourceRes.ok ? 'ok' : `http:${sourceRes.status}`),
      message: tableRes.ok ? null : (tableRes.json?.error ?? tableRes.text.slice(0, 180)),
    };
  }

  if (treeFormat === 'generic') {
    const res = await rawRequest(origin, 'GET', `/api/file-preview/${encoded}?${folderQuery}`);
    const data = res.json ?? {};
    const summary = {
      route: '/api/file-preview',
      httpStatus: res.status,
      kind: data.kind ?? (res.ok ? 'unknown' : `http:${res.status}`),
      message: data.message ?? (!res.ok ? (data.error ?? res.text.slice(0, 180)) : null),
    };
    if (data.kind === 'spreadsheet' && data.workbook) {
      summary.sheets = data.workbook.sheets?.map((sheet) => ({
        name: sheet.name,
        rows: sheet.totalRows ?? sheet.rows?.length ?? 0,
        columns: sheet.totalColumns ?? sheet.columns?.length ?? 0,
      })) ?? [];
    } else if (data.kind === 'text' && typeof data.content === 'string') {
      summary.chars = data.content.length;
    }
    return summary;
  }

  // Convertible / binary viewer formats: pdf, docx, image, audio
  const head = await rawRequest(origin, 'HEAD', `/api/files/${encoded}?${folderQuery}`);
  return {
    route: 'HEAD /api/files',
    httpStatus: head.status,
    kind: head.status === 204 ? treeFormat : `http:${head.status}`,
    message: null,
  };
}

async function probeAgentRead(origin, projectDir, relPath) {
  const absPath = path.join(projectDir, relPath);
  const res = await rawRequest(origin, 'GET', `/api/project/file?${new URLSearchParams({ path: absPath })}`);
  if (!res.ok) {
    return {
      httpStatus: res.status,
      readable: false,
      derived: false,
      chars: 0,
      sha256: null,
      error: res.json?.error ?? res.text.slice(0, 200),
      excerpt: null,
    };
  }
  const content = typeof res.json?.content === 'string' ? res.json.content : '';
  return {
    httpStatus: res.status,
    readable: true,
    derived: res.json?.derived === true,
    encoding: res.json?.encoding ?? null,
    chars: content.length,
    sha256: sha256(content),
    error: null,
    excerpt: content.replace(/\s+/gu, ' ').trim().slice(0, 160),
  };
}

function listAllProjectFiles(rootDir, currentDir = rootDir) {
  const results = [];
  for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
    const abs = path.join(currentDir, entry.name);
    const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
    if (entry.isDirectory()) {
      results.push(...listAllProjectFiles(rootDir, abs));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

function formatSummaryLine(file) {
  const prep = file.preparation ?? '-';
  const ui = file.ui ? `${file.ui.kind}${file.ui.encoding ? ` (${file.ui.encoding})` : ''}` : '-';
  const agent = file.agent?.readable
    ? `ok (${file.agent.chars} ch${file.agent.derived ? ', derived' : ''})`
    : `no (${file.agent?.httpStatus ?? '?'})`;
  return [
    file.path.padEnd(50),
    (file.treeFormat ?? 'HIDDEN').padEnd(10),
    prep.padEnd(10),
    ui.padEnd(28),
    agent,
  ].join(' ');
}

function runPrepare() {
  const generated = writeOfficeCorpusProject(defaultProjectDir, { extraCorpusDir: options.corpus });
  console.log(`Prepared office corpus at: ${generated.projectDir}`);
  console.log(`Files generated: ${generated.files.length} (+ ${generated.lockFiles.length} lock files)`);
  if (!generated.pythonAssetsGenerated) {
    console.log(`Note: PyMuPDF was unavailable (${generated.warning}); generated minimal fallback PDF/PNG instead of scanned OCR invoice. Run \`pnpm setup:python-extract\` for full OCR fixtures.`);
  }
  console.log('');
  console.log('Next steps:');
  console.log(`  1) Open directly in StashBase:  ${generated.projectDir}`);
  console.log('  2) Or launch isolated review:   pnpm profile:office --open');
  console.log('  3) Run headless baseline:       pnpm profile:office --label before');
  return generated;
}

async function runOpen() {
  if (options.prepare || !fs.existsSync(path.join(defaultProjectDir, 'README.md'))) {
    runPrepare();
  }
  const workDir = path.join(scenarioDir, 'open-session');
  console.log(`Launching isolated StashBase (${options.renderer}) on ${defaultProjectDir} ...`);
  const app = await launchApp({
    workDirectory: workDir,
    renderer: options.renderer,
    hostPort: options.port,
    debugPort: 9335,
  });
  try {
    await app.openProject(defaultProjectDir);
    console.log('');
    console.log('Office corpus is open in an isolated StashBase window (your real projects/settings are untouched).');
    console.log('Close the window or press Ctrl+C here to stop the session.');
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        resolve();
      };
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
      const poll = setInterval(async () => {
        try {
          await app.window.evaluate('document.readyState');
        } catch {
          finish();
        }
      }, 1500);
      poll.unref?.();
    });
  } finally {
    await app.stop();
  }
}

async function runBaseline() {
  if (!options.label) {
    throw new UsageError('Pass --label <name> (e.g. --label before), --prepare, --open, or --diff before,after.');
  }
  if (options.prepare || !fs.existsSync(path.join(defaultProjectDir, 'README.md'))) {
    writeOfficeCorpusProject(defaultProjectDir, { extraCorpusDir: options.corpus });
  }

  const workDir = path.join(scenarioDir, 'work');
  const profileDir = path.join(workDir, 'profile');
  const logFile = path.join(scenarioDir, 'logs', `host-${options.label}.log`);
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.rmSync(logFile, { force: true });

  const host = await startHost(profileDir, logFile, options.port);
  try {
    const startedAt = performance.now();
    await jsonRequest(host.origin, 'POST', '/api/projects/open', { path: defaultProjectDir });
    const listing = await jsonRequest(host.origin, 'GET', `/api/files?${new URLSearchParams({ folder: defaultProjectDir })}`);

    const treeFormatByPath = new Map();
    for (const entry of listing.files ?? []) {
      treeFormatByPath.set(entry.name.replaceAll('\\', '/'), entry.format);
    }

    const diskFiles = listAllProjectFiles(defaultProjectDir);
    const lockSet = new Set(LOCK_FILES);
    const metadataByPath = new Map(OFFICE_CORPUS_FILES.map((item) => [item.path, item]));
    const visibleDiskFiles = diskFiles.filter((rel) => !lockSet.has(rel));
    // Automatic folder discovery prepares DOCX and PDF; standalone images only
    // run OCR on explicit Reprocess (`server/conversion-dispatch.ts`).
    const convertiblePaths = visibleDiskFiles.filter((rel) => {
      const fmt = treeFormatByPath.get(rel);
      return fmt === 'pdf' || fmt === 'docx';
    });

    const prep = await waitForPreparation(host.origin, defaultProjectDir, convertiblePaths);
    const prepSet = new Set(prep.prepared);

    const fileResults = [];
    for (const rel of visibleDiskFiles) {
      const treeFormat = treeFormatByPath.get(rel) ?? null;
      const isConvertible = convertiblePaths.includes(rel);
      const preparation = !isConvertible
        ? null
        : prepSet.has(rel)
          ? 'prepared'
          : prep.failed[rel]
            ? 'failed'
            : 'pending';
      const ui = treeFormat ? await probeUiSurface(host.origin, defaultProjectDir, rel, treeFormat) : null;
      const agent = await probeAgentRead(host.origin, defaultProjectDir, rel);
      fileResults.push({
        path: rel,
        group: metadataByPath.get(rel)?.group ?? 'custom',
        note: metadataByPath.get(rel)?.note ?? '',
        treeFormat,
        preparation,
        preparationError: prep.failed[rel] ?? null,
        ui,
        agent,
      });
    }

    const lockFileVisibility = LOCK_FILES.map((rel) => ({
      path: rel,
      hiddenFromTree: !treeFormatByPath.has(rel),
    }));

    const searchResults = [];
    for (const query of OFFICE_SEARCH_QUERIES) {
      if (query.target && !visibleDiskFiles.includes(query.target)) continue;
      const res = await jsonRequest(host.origin, 'POST', '/api/project/keyword-search', {
        query: query.query,
        folder: defaultProjectDir,
      });
      const matchedFiles = (res.files ?? []).map((entry) => entry.path.replaceAll('\\', '/')).sort();
      const passed = query.mustNotMatch
        ? matchedFiles.length === 0
        : matchedFiles.includes(query.target);
      searchResults.push({
        name: query.name,
        query: query.query,
        target: query.target ?? null,
        mustNotMatch: query.mustNotMatch === true,
        matchedFiles,
        totalMatches: res.totalMatches ?? 0,
        passed,
      });
    }

    const memory = await host.memory();
    const totalMs = Math.round(performance.now() - startedAt);

    const snapshot = {
      scenario: 'office-corpus',
      label: options.label,
      revision: sourceRevision(),
      timestamp: new Date().toISOString(),
      projectDir: defaultProjectDir,
      hostStartupMs: host.startupMs,
      preparationMs: prep.preparationMs,
      totalMs,
      memory,
      lockFileVisibility,
      files: fileResults,
      search: searchResults,
    };

    const snapshotFile = path.join(scenarioDir, `snapshot-${options.label}.json`);
    fs.writeFileSync(snapshotFile, `${JSON.stringify(snapshot, null, 2)}\n`);

    const summary = {
      scenario: 'office-corpus',
      label: options.label,
      run: 1,
      revision: snapshot.revision,
      hostStartupMs: host.startupMs,
      preparationMs: prep.preparationMs,
      totalMs,
      totalMb: memory.totalMb,
      hostMb: memory.hostMb,
      pythonMb: memory.pythonMb,
      filesTotal: fileResults.length,
      uiReadable: fileResults.filter((f) => f.ui && !String(f.ui.kind).startsWith('error:') && f.ui.kind !== 'binary').length,
      agentReadable: fileResults.filter((f) => f.agent?.readable).length,
      searchPassed: searchResults.filter((q) => q.passed).length,
      searchTotal: searchResults.length,
      leakedLockFiles: lockFileVisibility.filter((l) => !l.hiddenFromTree).length,
    };
    fs.appendFileSync(path.join(scenarioDir, 'results.jsonl'), `${JSON.stringify(summary)}\n`);

    console.log('');
    console.log(`Office Corpus Baseline [${options.label}] (${snapshot.revision}) — ${totalMs} ms (prep ${prep.preparationMs} ms)`);
    console.log('─'.repeat(118));
    console.log(`${'FILE'.padEnd(50)} ${'TREE'.padEnd(10)} ${'PREP'.padEnd(10)} ${'UI PREVIEW'.padEnd(28)} AGENT READ`);
    console.log('─'.repeat(118));
    for (const file of fileResults) {
      console.log(formatSummaryLine(file));
    }
    console.log('─'.repeat(118));
    console.log(`Lock files hidden: ${lockFileVisibility.filter((l) => l.hiddenFromTree).length}/${lockFileVisibility.length}`
      + (summary.leakedLockFiles > 0 ? `  [LEAKED: ${lockFileVisibility.filter((l) => !l.hiddenFromTree).map((l) => l.path).join(', ')}]` : ''));
    console.log(`Search checks:     ${summary.searchPassed}/${summary.searchTotal} matched target`);
    for (const item of searchResults.filter((q) => !q.passed)) {
      console.log(`  MISS  ${item.name.padEnd(22)} query="${item.query}" expected=${item.mustNotMatch ? 'none' : item.target} got=[${item.matchedFiles.join(', ')}]`);
    }
    console.log('');
    console.log(`Snapshot saved: ${snapshotFile}`);
  } finally {
    await host.stop();
    if (!options.keep) fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

function runDiff() {
  const [leftLabel, rightLabel] = options.diff.split(',', 2);
  if (!leftLabel || !rightLabel) {
    throw new UsageError('Pass --diff <before>,<after>.');
  }
  const readSnap = (label) => {
    const file = path.join(scenarioDir, `snapshot-${label}.json`);
    if (!fs.existsSync(file)) throw new UsageError(`Snapshot not found: ${file}`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const left = readSnap(leftLabel);
  const right = readSnap(rightLabel);

  const leftFiles = new Map(left.files.map((f) => [f.path, f]));
  const rightFiles = new Map(right.files.map((f) => [f.path, f]));
  const allPaths = [...new Set([...leftFiles.keys(), ...rightFiles.keys()])].sort();

  let changes = 0;
  console.log(`Diff office-corpus: ${leftLabel} (${left.revision}) -> ${rightLabel} (${right.revision})`);
  console.log('');
  for (const rel of allPaths) {
    const a = leftFiles.get(rel);
    const b = rightFiles.get(rel);
    if (!a) {
      changes += 1;
      console.log(`+ ${rel} (added)`);
      continue;
    }
    if (!b) {
      changes += 1;
      console.log(`- ${rel} (removed)`);
      continue;
    }
    const diffs = [];
    if (a.treeFormat !== b.treeFormat) diffs.push(`tree: ${a.treeFormat} -> ${b.treeFormat}`);
    if (a.preparation !== b.preparation) diffs.push(`prep: ${a.preparation} -> ${b.preparation}`);
    if (a.ui?.kind !== b.ui?.kind) diffs.push(`ui: ${a.ui?.kind} -> ${b.ui?.kind}`);
    if (a.agent?.readable !== b.agent?.readable) {
      diffs.push(`agent: ${a.agent?.readable ? 'readable' : 'unreadable'} -> ${b.agent?.readable ? 'readable' : 'unreadable'}`);
    } else if (a.agent?.sha256 !== b.agent?.sha256) {
      diffs.push(`agent text changed (${a.agent?.chars ?? 0} -> ${b.agent?.chars ?? 0} chars)`);
    }
    if (diffs.length > 0) {
      changes += 1;
      console.log(`~ ${rel}`);
      for (const line of diffs) console.log(`    ${line}`);
    }
  }

  const leftSearch = new Map(left.search.map((q) => [q.name, q]));
  const rightSearch = new Map(right.search.map((q) => [q.name, q]));
  for (const name of [...new Set([...leftSearch.keys(), ...rightSearch.keys()])].sort()) {
    const a = leftSearch.get(name);
    const b = rightSearch.get(name);
    if (a?.passed !== b?.passed || JSON.stringify(a?.matchedFiles) !== JSON.stringify(b?.matchedFiles)) {
      changes += 1;
      console.log(`~ search[${name}]: passed ${a?.passed} -> ${b?.passed} | files [${(a?.matchedFiles ?? []).join(', ')}] -> [${(b?.matchedFiles ?? []).join(', ')}]`);
    }
  }

  if (changes === 0) console.log('No differences in file handling or search results.');
}

async function main() {
  if (options.diff) {
    runDiff();
  } else if (options.open) {
    await runOpen();
  } else if (options.label) {
    await runBaseline();
  } else if (options.prepare) {
    runPrepare();
  } else {
    runPrepare();
  }
}

main().catch((error) => {
  if (error instanceof UsageError) {
    console.error(error.message);
    process.exit(2);
  }
  console.error(error);
  process.exit(1);
});
