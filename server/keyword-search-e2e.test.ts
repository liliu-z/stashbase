/**
 * End-to-end keyword-search, preparation-availability, project-isolation,
 * mutation-consistency, and MCP verification against a real isolated host.
 *
 * Intentionally avoids mocking `retrieval`: every assertion goes through public
 * HTTP and MCP surfaces, so the suite guards behavior whatever implements search.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createProjectMcpServer } from '../mcp/project-server.ts';
import { isolatedEnvironment } from '../scripts/testing/environment.ts';
import { fileSymlink } from './__tests__/filesystem-links.ts';
import { DOCX_COMPLETE_MARKER } from './docx.ts';
import { filesystemPath } from './filesystem-path.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

interface KeywordMatch {
  line: number;
  text: string;
  ranges: Array<[number, number]>;
  sheet?: string;
  column?: number;
  pdfPage?: number;
}

interface KeywordFile {
  path: string;
  totalMatches: number;
  matches: KeywordMatch[];
}

interface KeywordSearchResponse {
  query: string;
  folder: string;
  files: KeywordFile[];
  totalMatches: number;
  truncated: boolean;
}

interface ProjectSearchHit {
  fileName: string;
  folder: string;
  path: string;
  content: string;
  line?: number;
  startLine: number;
  pdfPage?: number;
}

interface ProjectSearchResponse {
  mode: string;
  folder: string;
  hits: ProjectSearchHit[];
  truncated?: boolean;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not acquire ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startIsolatedHost(profileDir: string): Promise<{
  origin: string;
  localDataRoot: string;
  stop: () => Promise<void>;
}> {
  for (const dir of ['home', 'data', 'config']) {
    fs.mkdirSync(path.join(profileDir, dir), { recursive: true });
  }
  const port = await freePort();
  const token = crypto.randomBytes(16).toString('hex');
  const env: NodeJS.ProcessEnv = { ...isolatedEnvironment(profileDir), STASHBASE_SHUTDOWN_TOKEN: token, STASHBASE_DEV_VITE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const localDataRoot = env.STASHBASE_LOCAL_DATA_ROOT!;

  const logFile = path.join(profileDir, 'host.log');
  const fd = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', `--port=${port}`], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  fs.closeSync(fd);

  const origin = `http://127.0.0.1:${port}`;
  const childExited = () => child.exitCode !== null || child.signalCode !== null;
  const stop = async () => {
    if (childExited()) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    await fetch(`${origin}/api/internal/shutdown`, {
      method: 'POST',
      headers: { 'x-stashbase-shutdown-token': token },
    }).catch(() => undefined);
    const closed = await Promise.race([exited.then(() => true), delay(15_000, undefined, { ref: false }).then(() => false)]);
    if (closed) return;
    try {
      if (process.platform === 'win32') {
        execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else if (child.pid) {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      // Already exited.
    }
    if (!childExited()) await exited;
  };

  const deadline = performance.now() + 60_000;
  try {
    for (;;) {
      if (childExited()) {
        const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-4000) : '';
        throw new Error(`Host exited early (${child.signalCode ?? child.exitCode}).\n${tail}`);
      }
      if (performance.now() > deadline) {
        const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-4000) : '';
        throw new Error(`Host did not answer /api/health within 60s.\n${tail}`);
      }
      try {
        const res = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) break;
      } catch {
        // Not listening yet.
      }
      await delay(100);
    }
  } catch (err) {
    await stop();
    throw err;
  }
  return { origin, localDataRoot, stop };
}

async function api<T = unknown>(
  origin: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const res = await fetch(`${origin}${route}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let json: unknown = text;
  try { json = JSON.parse(text); } catch { /* non-JSON body */ }
  return { status: res.status, json: json as T };
}

async function apiOk<T = unknown>(origin: string, method: string, route: string, body?: unknown): Promise<T> {
  const { status, json } = await api<T>(origin, method, route, body);
  assert.ok(
    status >= 200 && status < 300,
    `${method} ${route} expected 2xx, got ${status}: ${JSON.stringify(json).slice(0, 400)}`,
  );
  return json;
}

async function keywordSearch(
  origin: string,
  folder: string,
  query: string,
  extra: Record<string, unknown> = {},
): Promise<KeywordSearchResponse> {
  return apiOk<KeywordSearchResponse>(origin, 'POST', '/api/project/keyword-search', {
    folder,
    query,
    ...extra,
  });
}

function hitPaths(response: KeywordSearchResponse): string[] {
  return response.files.map((file) => file.path.replaceAll('\\', '/')).sort();
}

/** Seed a fresh, complete derived note for a PDF source in the isolated host's
 * app data dir so search & PDF page locator assertions run without needing
 * optional PyMuPDF/OCR packages in CI. */
function seedPreparedPdf(localDataRoot: string, pdfPath: string, derivedMarkdown: string): void {
  fs.mkdirSync(path.dirname(pdfPath), { recursive: true });
  fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
  const sourceTime = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(pdfPath, sourceTime, sourceTime);

  const canonical = filesystemPath.absolute(pdfPath);
  const key = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const derivedRoot = path.join(localDataRoot, 'derived.nosync');
  fs.mkdirSync(derivedRoot, { recursive: true });
  const manifestFile = path.join(derivedRoot, 'manifest.json');
  const manifest: Record<string, string> = fs.existsSync(manifestFile)
    ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    : {};
  manifest[key] = canonical;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  const noteFile = path.join(derivedRoot, `${key}.md`);
  fs.writeFileSync(noteFile, `${derivedMarkdown}\n<!-- stashbase-pdf-conversion: complete -->\n`, 'utf8');
  const derivedTime = new Date('2026-01-02T00:00:00Z');
  fs.utimesSync(noteFile, derivedTime, derivedTime);
}
/** Seed a fresh, complete derived note for a DOCX source, shaped like real
 * preparation output, so search assertions don't need to run Mammoth. */
function seedPreparedDocx(localDataRoot: string, docxPath: string, derivedMarkdown: string): void {
  fs.mkdirSync(path.dirname(docxPath), { recursive: true });
  fs.writeFileSync(docxPath, 'PK\x03\x04');
  const sourceTime = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(docxPath, sourceTime, sourceTime);

  const canonical = filesystemPath.absolute(docxPath);
  const key = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const derivedRoot = path.join(localDataRoot, 'derived.nosync');
  fs.mkdirSync(derivedRoot, { recursive: true });
  const manifestFile = path.join(derivedRoot, 'manifest.json');
  const manifest: Record<string, string> = fs.existsSync(manifestFile)
    ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    : {};
  manifest[key] = canonical;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  const noteFile = path.join(derivedRoot, `${key}.md`);
  fs.writeFileSync(noteFile, `${derivedMarkdown}\n\n${DOCX_COMPLETE_MARKER}\n`, 'utf8');
  const derivedTime = new Date('2026-01-02T00:00:00Z');
  fs.utimesSync(noteFile, derivedTime, derivedTime);
}

function seedPreparedAudio(localDataRoot: string, wavPath: string, derivedMarkdown: string): void {
  fs.mkdirSync(path.dirname(wavPath), { recursive: true });
  fs.writeFileSync(wavPath, 'RIFF....WAVEfmt dummy');
  const sourceTime = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(wavPath, sourceTime, sourceTime);

  const canonical = filesystemPath.absolute(wavPath);
  const key = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  const derivedRoot = path.join(localDataRoot, 'derived.nosync');
  fs.mkdirSync(derivedRoot, { recursive: true });
  const manifestFile = path.join(derivedRoot, 'manifest.json');
  const manifest: Record<string, string> = fs.existsSync(manifestFile)
    ? JSON.parse(fs.readFileSync(manifestFile, 'utf8'))
    : {};
  manifest[key] = canonical;
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

  const noteFile = path.join(derivedRoot, `${key}.md`);
  fs.writeFileSync(noteFile, `${derivedMarkdown}\n<!-- stashbase-audio-transcription: complete v1 -->\n`, 'utf8');
  const derivedTime = new Date('2026-01-02T00:00:00Z');
  fs.utimesSync(noteFile, derivedTime, derivedTime);
}

test('real host keyword search preserves isolation, query semantics, mutations, resilience, and MCP', { timeout: 120_000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-kw-e2e-'));
  const profileDir = path.join(scratch, 'profile');
  const projectsRoot = path.join(scratch, 'projects');
  fs.mkdirSync(projectsRoot, { recursive: true });

  const host = await startIsolatedHost(profileDir);
  t.after(async () => {
    await host.stop();
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const openAndSync = async (folder: string) => {
    await apiOk(host.origin, 'POST', '/api/projects/open', { path: folder });
    await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder, fresh: 'true' })}`);
  };

  // ---------- 1. Multi-project isolation, nested folders, hidden/symlink exclusion & removal ----------
  const alpha = path.join(projectsRoot, 'Alpha');
  const sub = path.join(alpha, 'SubProject');
  const beta = path.join(projectsRoot, 'Beta');
  const unicodeProject = path.join(projectsRoot, '项目 空间');
  const outsideFile = path.join(scratch, 'outside-secret.md');
  fs.mkdirSync(path.join(alpha, '.private'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.mkdirSync(unicodeProject, { recursive: true });

  fs.writeFileSync(path.join(alpha, 'own.md'), '# Alpha\n\nISOLATION_BEACON_42 alpha_only_marker\n');
  fs.writeFileSync(path.join(alpha, '.private', 'hidden.md'), 'ISOLATION_BEACON_42 hidden_dir_leak\n');
  fs.writeFileSync(path.join(sub, 'child.md'), '# Sub\n\nISOLATION_BEACON_42 child_only_marker\n');
  fs.writeFileSync(path.join(beta, 'other.md'), '# Beta\n\nISOLATION_BEACON_42 beta_only_marker\n');
  fs.writeFileSync(path.join(unicodeProject, 'note.md'), '# Unicode Folder\n\nunicode_folder_beacon\n');
  fs.writeFileSync(outsideFile, 'ISOLATION_BEACON_42 outside_symlink_leak\n');
  const hasOutsideSymlink = fileSymlink(outsideFile, path.join(alpha, 'escape-link.md'), t);

  // Open parent first, then nested child, sibling, and Unicode folder.
  await openAndSync(alpha);
  await openAndSync(sub);
  await openAndSync(beta);
  await openAndSync(unicodeProject);

  // Re-sync Alpha after SubProject is registered so nested ownership is respected.
  await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: alpha, fresh: 'true' })}`);

  // Shortcuts remain editable project files but must never leak into search.
  const endpoint = '/api/prompt-shortcuts';
  const draft = { folderPath: alpha, baseVersion: null, shortcut: { label: 'ISOLATION_BEACON_42' } };
  const unregistered = path.join(alpha, 'not-registered');
  fs.mkdirSync(unregistered);
  assert.equal((await api(host.origin, 'GET', endpoint + '?folder=' + encodeURIComponent(unregistered))).status, 404);
  assert.equal((await api(host.origin, 'PUT', endpoint, { ...draft, folderPath: unregistered })).status, 404);
  assert.equal(fs.existsSync(path.join(unregistered, '.shortcuts.json')), false);
  assert.equal((await api(host.origin, 'PUT', endpoint, {
    ...draft, shortcut: { ...draft.shortcut, files: ['own.md'] },
  })).status, 400);
  const saved = await apiOk<{ version: string }>(host.origin, 'PUT', endpoint, draft);
  assert.equal((await api(host.origin, 'PUT', endpoint, draft)).status, 409);
  const other = await apiOk<{ shortcuts: unknown[] }>(host.origin, 'GET', endpoint + '?folder=' + encodeURIComponent(beta));
  assert.deepEqual(other.shortcuts, []);

  const alphaHits = await keywordSearch(host.origin, alpha, 'ISOLATION_BEACON_42');
  assert.deepEqual(hitPaths(alphaHits), ['own.md'], 'Alpha search must exclude Beta, nested SubProject, hidden dirs, and outside symlinks');
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, alpha, 'beta_only_marker')), []);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, alpha, 'hidden_dir_leak')), []);
  await apiOk(host.origin, 'DELETE', endpoint, {
    folderPath: alpha, baseVersion: saved.version, shortcutId: 'isolation-beacon-42',
  });
  if (hasOutsideSymlink) {
    assert.deepEqual(hitPaths(await keywordSearch(host.origin, alpha, 'outside_symlink_leak')), []);
  }
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, sub, 'ISOLATION_BEACON_42')), ['child.md']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, beta, 'ISOLATION_BEACON_42')), ['other.md']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, unicodeProject, 'unicode_folder_beacon')), ['note.md']);

  // Trailing-space folder name (POSIX only; Windows strips trailing spaces from directory names).
  if (process.platform !== 'win32') {
    const trailing = path.join(projectsRoot, 'TrailingSpace ');
    fs.mkdirSync(trailing, { recursive: true });
    fs.writeFileSync(path.join(trailing, 'memo.md'), 'trailing_space_project_token\n');
    await openAndSync(trailing);
    assert.deepEqual(hitPaths(await keywordSearch(host.origin, trailing, 'trailing_space_project_token')), ['memo.md']);
  }

  // Removing parent project must reject future searches on parent while preserving nested child.
  await apiOk(host.origin, 'POST', '/api/projects/remove', { path: alpha });
  const removedSearch = await api(host.origin, 'POST', '/api/project/keyword-search', {
    folder: alpha,
    query: 'ISOLATION_BEACON_42',
  });
  assert.ok(removedSearch.status >= 400 && removedSearch.status < 500, `Expected 4xx for removed project, got ${removedSearch.status}`);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, sub, 'ISOLATION_BEACON_42')), ['child.md']);

  // ---------- 2. Query semantics, UTF-16 ranges, encodings, HTML stripping, PDF page locators, filters, resilience ----------
  const lab = path.join(projectsRoot, 'SearchLab');
  fs.mkdirSync(path.join(lab, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(lab, 'data'), { recursive: true });
  fs.mkdirSync(path.join(lab, 'web'), { recursive: true });
  fs.mkdirSync(path.join(lab, 'papers'), { recursive: true });

  const regexLiteral = 'price[0].calc(a+b)?$9*';
  fs.writeFileSync(
    path.join(lab, 'notes', 'semantics.md'),
    [
      '# Query Semantics',
      `Literal formula: ${regexLiteral} end`,
      'Case samples: QuartzToken and QUARTZTOKEN',
      'Word samples: flintlock vs (flint) here',
      'Chinese line: 这里是中文检索锚点用于高亮校验',
      'Accented line: Morning café review',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(lab, 'data', 'records.json'), JSON.stringify({ key: 'json_payload_beacon' }, null, 2));
  fs.writeFileSync(path.join(lab, 'data', 'table.csv'), 'col,val\nrow1,csv_cell_beacon\n');

  // Windows-1252 HTML: 0xe9 is 'é' in CP1252 (not valid UTF-8). Body matches, style/script/tags do not.
  const cp1252Html = Buffer.concat([
    Buffer.from(
      '<!doctype html><html><head><style>.trapstyle_xyz { color: red; }</style>'
      + '<script>const trapscript_xyz = 1;</script></head>'
      + '<body><div class="trapclass_xyz"><p>Legacy caf',
      'ascii',
    ),
    Buffer.from([0xe9]),
    Buffer.from(' win1252_html_beacon</p></div></body></html>', 'ascii'),
  ]);
  fs.writeFileSync(path.join(lab, 'web', 'legacy.html'), cp1252Html);

  // UTF-16 LE with BOM plain text.
  const utf16Text = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('Legacy UTF-16 line with utf16_txt_beacon\r\n', 'utf16le'),
  ]);
  fs.writeFileSync(path.join(lab, 'notes', 'legacy-utf16.txt'), utf16Text);

  // Poison / non-indexable files alongside healthy files.
  fs.writeFileSync(path.join(lab, 'notes', 'empty.md'), '');
  fs.writeFileSync(path.join(lab, 'notes', 'whitespace.txt'), '   \n\t  \n');
  fs.writeFileSync(path.join(lab, 'notes', 'undecodable.txt'), Buffer.from([0x6e, 0x65, 0x81, 0x64, 0x6c, 0x65]));
  fs.writeFileSync(path.join(lab, 'notes', 'clip.wav'), 'RIFF....WAVEfmt media_should_not_index');
  fs.writeFileSync(path.join(lab, 'notes', 'clip.SRT'), '\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\nZoë confirms the renewal\r\n');
  fs.writeFileSync(path.join(lab, 'notes', 'clip.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<v Noor>Zoë confirms the renewal\n');

  // Pre-prepared multi-page PDF with page markers.
  seedPreparedPdf(
    host.localDataRoot,
    path.join(lab, 'papers', 'brief.pdf'),
    [
      '<!-- stashbase-pdf-page: 1 -->',
      '# Page 1',
      'Abstract intro paragraph.',
      '',
      '<!-- stashbase-pdf-page: 2 -->',
      '# Page 2',
      'Findings mention pdf_page_two_beacon clearly.',
    ].join('\n'),
  );
  
  // Pre-prepared DOCX note shaped like real preparation output: current text
  // first, then headers/footers, then a lightweight pending-revision notice.
  seedPreparedDocx(
    host.localDataRoot,
    path.join(lab, 'proposals', 'quote.docx'),
    [
      'The price is NewQuote for all scope.',
      '',
      '## Headers and footers',
      '',
      '### Header (default), section 1',
      '',
      'docx_header_beacon',
      '',
      '### Footer (default), section 1',
      '',
      'docx_footer_beacon',
      '',
      '## Review notice',
      '',
      'This document has 2 pending tracked changes in Word (not yet accepted). The text above shows the current wording; review or accept changes in Word before treating it as final.',
    ].join('\n'),
  );


  // Pre-prepared WAV transcript with timestamp cues.
  seedPreparedAudio(
    host.localDataRoot,
    path.join(lab, 'notes', 'interview.wav'),
    '[00:12] Discussion about audio_transcript_beacon milestones.',
  );

  // Unreadable subtree (POSIX non-root only).
  const canChmodDeny = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  const lockedDir = path.join(lab, 'locked');
  if (canChmodDeny) {
    fs.mkdirSync(lockedDir, { recursive: true });
    fs.writeFileSync(path.join(lockedDir, 'recovered.md'), 'locked_dir_recovery_beacon\n');
    fs.chmodSync(lockedDir, 0o000);
    t.after(() => {
      try { fs.chmodSync(lockedDir, 0o755); } catch { /* already restored or removed */ }
    });
  }

  await openAndSync(lab);

  // Regex metacharacters match literally with exact UTF-16 range.
  const regexRes = await keywordSearch(host.origin, lab, regexLiteral);
  assert.deepEqual(hitPaths(regexRes), ['notes/semantics.md']);
  const regexMatch = regexRes.files[0]!.matches[0]!;
  assert.equal(regexMatch.text.slice(...regexMatch.ranges[0]!), regexLiteral);

  // Smart case vs case_strict.
  const smartRes = await keywordSearch(host.origin, lab, 'quartztoken', { case_strict: false });
  assert.equal(smartRes.files[0]?.matches[0]?.ranges.length, 2, 'lowercase query should match both QuartzToken and QUARTZTOKEN');
  const strictRes = await keywordSearch(host.origin, lab, 'QuartzToken', { case_strict: true });
  assert.equal(strictRes.files[0]?.matches[0]?.ranges.length, 1, 'case_strict query should match only QuartzToken');
  assert.equal(
    strictRes.files[0]!.matches[0]!.text.slice(...strictRes.files[0]!.matches[0]!.ranges[0]!),
    'QuartzToken',
  );

  // Whole word.
  const wholeRes = await keywordSearch(host.origin, lab, 'flint', { whole_word: true });
  assert.deepEqual(hitPaths(wholeRes), ['notes/semantics.md']);
  assert.equal(wholeRes.files[0]!.matches[0]!.ranges.length, 1, 'whole_word must skip flintlock and match (flint)');
  assert.equal(wholeRes.files[0]!.matches[0]!.text.slice(...wholeRes.files[0]!.matches[0]!.ranges[0]!), 'flint');

  // CJK & accented Unicode highlight UTF-16 indices.
  const cjkQuery = '中文检索锚点';
  const cjkRes = await keywordSearch(host.origin, lab, cjkQuery);
  assert.deepEqual(hitPaths(cjkRes), ['notes/semantics.md']);
  const cjkMatch = cjkRes.files[0]!.matches[0]!;
  assert.equal(cjkMatch.text.slice(...cjkMatch.ranges[0]!), cjkQuery);

  // Legacy encodings + HTML stripping.
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'win1252_html_beacon')), ['web/legacy.html']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'café')), ['notes/semantics.md', 'web/legacy.html']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'trapstyle_xyz')), []);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'trapscript_xyz')), []);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'trapclass_xyz')), []);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'utf16_txt_beacon')), ['notes/legacy-utf16.txt']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'media_should_not_index')), []);

  // Multi-format & PDF page locator (JSON and delimited CSV tables are searchable).
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'json_payload_beacon')), ['data/records.json']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'csv_cell_beacon')), ['data/table.csv']);
  const pdfRes = await keywordSearch(host.origin, lab, 'pdf_page_two_beacon');
  assert.deepEqual(hitPaths(pdfRes), ['papers/brief.pdf']);
  assert.equal(pdfRes.files[0]!.matches[0]!.pdfPage, 2, 'PDF keyword hit must report page 2');

  // DOCX header and footer lead back to the same .docx file; deleted old wording is not indexed.
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'docx_header_beacon')), ['proposals/quote.docx']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'docx_footer_beacon')), ['proposals/quote.docx']);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'docx_old_quote_beacon')), []);
  // Permission recovery on POSIX.
  if (canChmodDeny) {
    assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'locked_dir_recovery_beacon')), []);
    fs.chmodSync(lockedDir, 0o755);
    await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: lab, fresh: 'true' })}`);
    assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'locked_dir_recovery_beacon')), ['locked/recovered.md']);
  }

  // ---------- 3. File & folder mutations -> live search consistency ----------
  const mutDir = path.join(lab, 'mutable');
  fs.mkdirSync(mutDir, { recursive: true });
  const editRel = 'mutable/draft.md';
  fs.writeFileSync(path.join(lab, editRel), '# Draft\n\ninitial_edit_token\n');
  await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: lab, fresh: 'true' })}`);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'initial_edit_token')), [editRel]);

  // Edit via editor save route.
  await apiOk(host.origin, 'PUT', `/api/files/${editRel}?${new URLSearchParams({ folder: lab })}`, {
    content: '# Draft\n\nupdated_edit_token\n',
    overwrite: true,
  });
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'updated_edit_token')), [editRel]);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'initial_edit_token')), []);

  // Move / rename single file via project file move route.
  const movedRel = 'mutable/renamed.md';
  await apiOk(host.origin, 'PATCH', '/api/project/file/move', {
    path: path.join(lab, editRel),
    new_path: path.join(lab, movedRel),
    cascade: false,
  });
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'updated_edit_token')), [movedRel]);

  // Rename directory via folder PATCH route (active folder = lab).
  await apiOk(host.origin, 'POST', '/api/projects/open', { path: lab });
  await apiOk(host.origin, 'PATCH', `/api/folders/mutable?${new URLSearchParams({ folder: lab })}`, {
    new_name: 'renamed-dir',
    cascade: false,
  });
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'updated_edit_token')), ['renamed-dir/renamed.md']);

  // Delete single file via project delete route.
  await apiOk(
    host.origin,
    'DELETE',
    `/api/project/file?${new URLSearchParams({ path: path.join(lab, 'renamed-dir', 'renamed.md') })}`,
  );
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'updated_edit_token')), []);

  // Delete entire directory via folder DELETE route.
  fs.writeFileSync(path.join(lab, 'renamed-dir', 'inside.md'), 'folder_delete_beacon\n');
  await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: lab, fresh: 'true' })}`);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'folder_delete_beacon')), ['renamed-dir/inside.md']);
  await apiOk(host.origin, 'DELETE', `/api/folders/renamed-dir?${new URLSearchParams({ folder: lab })}`);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'folder_delete_beacon')), []);

  // External deletion must disappear from keyword search even BEFORE manual sync.
  const extGone = path.join(lab, 'notes', 'external-gone.md');
  fs.writeFileSync(extGone, 'external_delete_beacon\n');
  await apiOk(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: lab, fresh: 'true' })}`);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'external_delete_beacon')), ['notes/external-gone.md']);
  fs.rmSync(extGone);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'external_delete_beacon')), []);

  // ---------- 4. Real MCP search_project + read_file end-to-end (no mocked retrieval) ----------
  const [fromClient, fromServer] = InMemoryTransport.createLinkedPair();
  const mcpServer = createProjectMcpServer({ webBase: host.origin });
  const mcpClient = new Client({ name: 'keyword-e2e-client', version: '1.0.0' });
  t.after(async () => {
    await mcpClient.close();
    await mcpServer.close();
  });
  await mcpServer.connect(fromServer);
  await mcpClient.connect(fromClient);

  const parseMcpJson = <T>(toolResult: Awaited<ReturnType<Client['callTool']>>): T => {
    assert.notEqual(toolResult.isError, true, `MCP tool failed: ${JSON.stringify(toolResult)}`);
    const content = toolResult.content as Array<{ type: string; text?: string }>;
    const text = content.find((entry) => entry.type === 'text')?.text ?? '';
    return JSON.parse(text) as T;
  };

  const shortcutPath = path.join(lab, '.shortcuts.json');
  const content = JSON.stringify({ shortcuts: [{ label: 'MCP draft' }] });
  const write = await mcpClient.callTool({ name: 'write_file', arguments: { path: shortcutPath, content } });
  assert.notEqual(write.isError, true, JSON.stringify(write));
  const read = parseMcpJson<{ content: string }>(await mcpClient.callTool({
    name: 'read_file', arguments: { path: shortcutPath },
  }));
  assert.equal(read.content, content);

  // One late, wide entry must be recoverable by the same coordinates through
  // the document viewport, project search and the stdio MCP HTTP adapter.
  const workbook = 'annual-hours.xlsx';
  const ledger = path.join(lab, workbook);
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts/fixtures/manual-test/template/project-a/sources', workbook), ledger);
  const late = 'OK-SEP-742';
  const row = (await keywordSearch(host.origin, lab, late)).files.find(file => file.path === workbook)?.matches[0];
  assert.deepEqual([row?.sheet, row?.line, row?.column], ['Time log', 1001, 65]);
  const view = JSON.stringify({ sheet: row!.sheet, top: row!.line - 1, left: row!.column! - 1, rows: 1, columns: 1 });
  const viewport = await apiOk<{ workbook: { sheets: { rows: string[][] }[] } }>(
    host.origin, 'GET', '/api/file-preview/' + workbook + '?' + new URLSearchParams({ folder: lab, view }),
  );
  assert.equal(viewport.workbook.sheets[0].rows[0][0], 'Approved by Bram · OK-SEP-742');
  const results = parseMcpJson<{ hits: { fileName: string; sheet: string; range: string; startLine?: number }[] }>(
    await mcpClient.callTool({ name: 'search_project', arguments: { query: late, folder: lab, types: ['data'] } }),
  );
  const [hit] = results.hits;
  assert.deepEqual([hit.sheet, hit.range, hit.startLine], ['Time log', 'BM1001', undefined]);
  const cells = (sheet: string, range: string) => mcpClient.callTool({
    name: 'read_file', arguments: { path: hit.fileName, sheet, range },
  });
  assert.match(parseMcpJson<{ content: string }>(await cells(hit.sheet, hit.range)).content, /Approved by Bram · OK-SEP-742/);
  const fee = parseMcpJson<{ content: string; version?: string; partial: boolean }>(await cells(hit.sheet, 'B1001:G1001'));
  assert.match(fee.content, /NL-SEP-FINAL.*€280.00/);
  assert.match(fee.content, /G1001 .*E1001\*F1001/);
  assert.ok(fee.partial && !fee.version);
  await assert.rejects(cells('Voided entries', 'BM1001'), /worksheet is not available/);
  await assert.rejects(cells(hit.sheet, 'A1:BM1001'), /1000 rows by 64 columns/);
  assert.deepEqual(hitPaths(await keywordSearch(host.origin, lab, 'VOID-SEP-729')), []);
  assert.match(parseMcpJson<{ content: string }>(await cells('2026-09', 'D2')).content, /CLOSE-0926/);

  // Both searches point to the same raw subtitle lines, including cue headers in the offset.
  const query = 'Zoë confirms the renewal';
  const subtitles = await keywordSearch(host.origin, lab, query);
  assert.deepEqual(hitPaths(subtitles), ['notes/clip.SRT', 'notes/clip.vtt']);
  const cues = parseMcpJson<ProjectSearchResponse>(await mcpClient.callTool({
    name: 'search_project', arguments: { query, folder: lab, types: ['notes'] },
  }));
  assert.equal(cues.hits.length, 2);
  for (const hit of cues.hits) {
    const match = subtitles.files.find((file) => file.path === hit.path)?.matches[0];
    assert.equal(hit.startLine, match?.line);
    const cue = parseMcpJson<{ content: string }>(await mcpClient.callTool({
      name: 'read_file', arguments: { path: hit.fileName, offset: hit.startLine, limit: 1 },
    }));
    assert.ok(cue.content.includes(query));
  }

  // Type-filtered PDF search over real MCP -> returns pdfPage: 2.
  const mcpPdf = parseMcpJson<ProjectSearchResponse>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'pdf_page_two_beacon', folder: lab, mode: 'keyword', types: ['pdf'] },
  }));
  assert.equal(mcpPdf.hits.length, 1);
  assert.equal(mcpPdf.hits[0]?.path.replaceAll('\\', '/'), 'papers/brief.pdf');
  assert.equal(mcpPdf.hits[0]?.pdfPage, 2);

  
  // Same DOCX header text through the real search_project tool.
  const mcpDocx = parseMcpJson<ProjectSearchResponse>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'docx_header_beacon', folder: lab, mode: 'keyword' },
  }));
  assert.equal(mcpDocx.hits.length, 1);
  assert.equal(mcpDocx.hits[0]?.path.replaceAll('\\', '/'), 'proposals/quote.docx');

  // Scoped path_prefix search over real MCP -> returns only files under data/.
  const mcpScoped = parseMcpJson<ProjectSearchResponse>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'json_payload_beacon', folder: lab, mode: 'keyword', path_prefix: path.join(lab, 'data'), types: ['data'] },
  }));
  assert.deepEqual(mcpScoped.hits.map((hit) => hit.path.replaceAll('\\', '/')), ['data/records.json']);

  // Follow-up read_file on the prepared PDF hit returns derived content.
  const mcpRead = parseMcpJson<{ content: string; derived?: boolean }>(await mcpClient.callTool({
    name: 'read_file',
    arguments: { path: path.join(lab, 'papers', 'brief.pdf') },
  }));
  assert.equal(mcpRead.derived, true);
  assert.match(mcpRead.content, /pdf_page_two_beacon/);

  // Prepared WAV transcript hit over real MCP -> returns timestampMs and audio read_hint.
  const mcpAudio = parseMcpJson<{
    hits: Array<{ path: string; timestampMs?: number; read_hint?: string }>;
  }>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'audio_transcript_beacon', folder: lab, mode: 'keyword' },
  }));
  assert.equal(mcpAudio.hits.length, 1);
  assert.equal(mcpAudio.hits[0]?.path.replaceAll('\\', '/'), 'notes/interview.wav');
  assert.equal(mcpAudio.hits[0]?.timestampMs, 12_000);
  assert.match(mcpAudio.hits[0]?.read_hint ?? '', /recording.*timestampMs/i);

  const mcpAudioRead = parseMcpJson<{ content: string; derived?: boolean }>(await mcpClient.callTool({
    name: 'read_file',
    arguments: { path: path.join(lab, 'notes', 'interview.wav') },
  }));
  assert.equal(mcpAudioRead.derived, true);
  assert.match(mcpAudioRead.content, /audio_transcript_beacon/);

  // Generic UTF-8 engineering file (.kicad_sch) is searchable by directory and single-file path_prefix,
  // while unsupported binary files report skipped_unsupported_count + notice on 0-hit MCP searches.
  const circuitDir = path.join(lab, 'Buckconverter', 'v2');
  const schematicPath = path.join(circuitDir, 'Buckconvertv2.kicad_sch');
  fs.mkdirSync(circuitDir, { recursive: true });
  fs.writeFileSync(
    schematicPath,
    '(kicad_sch (version 20231120)\n  (property "Value" "BUCK_INDUCTOR_47UH")\n)\n',
    'utf8',
  );
  fs.writeFileSync(path.join(circuitDir, 'firmware.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
  fs.writeFileSync(path.join(circuitDir, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  const mcpCircuitDir = parseMcpJson<{
    hits: Array<{ path: string; startLine?: number }>;
    skipped_unsupported_count?: number;
    notice?: string;
  }>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'BUCK_INDUCTOR_47UH', folder: lab, path_prefix: circuitDir },
  }));
  assert.equal(mcpCircuitDir.hits.length, 1);
  assert.equal(mcpCircuitDir.hits[0]?.path.replaceAll('\\', '/'), 'Buckconverter/v2/Buckconvertv2.kicad_sch');
  assert.equal(mcpCircuitDir.hits[0]?.startLine, 2);
  assert.equal(mcpCircuitDir.skipped_unsupported_count, 2);
  assert.equal(mcpCircuitDir.notice, undefined);

  const mcpCircuitFile = parseMcpJson<{ hits: Array<{ path: string; startLine?: number }> }>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'BUCK_INDUCTOR_47UH', folder: lab, path_prefix: schematicPath },
  }));
  assert.equal(mcpCircuitFile.hits.length, 1);
  assert.equal(mcpCircuitFile.hits[0]?.startLine, 2);

  const mcpBinaryMiss = parseMcpJson<{
    hits: unknown[];
    skipped_unsupported_count?: number;
    notice?: string;
  }>(await mcpClient.callTool({
    name: 'search_project',
    arguments: { query: 'nonexistent_binary_token', folder: lab, path_prefix: path.join(circuitDir, 'firmware.bin') },
  }));
  assert.deepEqual(mcpBinaryMiss.hits, []);
  assert.equal(mcpBinaryMiss.skipped_unsupported_count, 1);
  assert.match(mcpBinaryMiss.notice ?? '', /binary or unsupported file\(s\).*skipped/i);
});
