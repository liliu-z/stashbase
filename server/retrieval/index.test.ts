import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { filesystemPath } from '../filesystem-path.ts';
import type { ExactSearchOptions } from './grep.ts';
import { createRetrieval } from './index.ts';

test('Retrieval normalizes keyword matches into file-grouped results and flat visible-source hits', async () => {
  const folderRoot = filesystemPath.absolute('/project');
  const retrieval = createRetrieval({
    grep: async () => ({
      files: [{
        path: 'notes/brief.md', totalMatches: 2,
        matches: [
          { line: 4, text: 'System architecture', ranges: [[7, 19]] },
          { line: 9, text: 'architecture diagram', ranges: [[0, 12]] },
        ],
      }],
      truncated: false,
    }),
  });

  const result = await retrieval.search({ query: 'architecture', folderRoot });

  assert.deepEqual(result, {
    hits: [
      { fileName: filesystemPath.join(folderRoot, 'notes/brief.md'), folder: folderRoot, path: 'notes/brief.md', chunkIndex: 0, content: 'System architecture', heading: '', startLine: 4, score: 0 },
      { fileName: filesystemPath.join(folderRoot, 'notes/brief.md'), folder: folderRoot, path: 'notes/brief.md', chunkIndex: 1, content: 'architecture diagram', heading: '', startLine: 9, score: 0 },
    ],
    files: [{
      path: 'notes/brief.md',
      totalMatches: 2,
      matches: [
        { line: 4, text: 'System architecture', ranges: [[7, 19]] },
        { line: 9, text: 'architecture diagram', ranges: [[0, 12]] },
      ],
    }],
    truncated: false,
  });
});

test('Retrieval allocates top_k round-robin across files and filters excluded paths before budgeting', async () => {
  const folderRoot = filesystemPath.absolute('/project');
  const retrieval = createRetrieval({
    grep: async () => ({
      files: [
        {
          path: '.env',
          totalMatches: 10,
          matches: Array.from({ length: 10 }, (_, idx) => ({ line: idx + 1, text: `secret token ${idx}`, ranges: [[7, 12]] as [number, number][] })),
        },
        {
          path: 'a.md',
          totalMatches: 40,
          matches: Array.from({ length: 40 }, (_, idx) => ({ line: idx + 1, text: `token ${idx}`, ranges: [[0, 5]] as [number, number][] })),
        },
        {
          path: 'z.md',
          totalMatches: 1,
          matches: [{ line: 3, text: 'token in z', ranges: [[0, 5]] as [number, number][] }],
        },
      ],
      truncated: false,
    }),
  });

  const result = await retrieval.search({
    query: 'token',
    folderRoot,
    topK: 8,
    excludePath: (abs) => abs.endsWith('/.env'),
  });

  assert.equal(result.hits.length, 8);
  assert.equal(result.truncated, true);
  assert.equal(result.hits.some((hit) => hit.fileName.endsWith('/.env')), false);
  assert.equal(result.hits[0]?.fileName, filesystemPath.join(folderRoot, 'a.md'));
  assert.equal(result.hits[1]?.fileName, filesystemPath.join(folderRoot, 'z.md'));
});

test('Retrieval matches filenames and content in a single directory traversal (including non-searchable visible files)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-file-match-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'sub-a', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sub-b'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sub-c'), { recursive: true });
  fs.writeFileSync(path.join(root, '开题报告.md'), '研究背景\n');
  fs.writeFileSync(path.join(root, 'sub-a', 'Quarterly Financial Report.md'), 'Numbers only\n');
  fs.writeFileSync(path.join(root, 'sub-b', 'budget-diagram.png'), 'raw png bytes');
  fs.writeFileSync(path.join(root, 'sub-c', 'notes.md'), 'Quarterly review notes\n');
  const retrieval = createRetrieval();

  let readdirCalls = 0;
  const origReaddir = fs.promises.readdir;
  const readdirMock = t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof origReaddir>) => {
    const target = String(args[0]);
    if (filesystemPath.contains(root, target)) readdirCalls += 1;
    return origReaddir(...args);
  });

  const combined = await retrieval.search({ query: 'Quarterly', folderRoot: root, topK: 8, includeFileMatches: true });
  readdirMock.mock.restore();
  // 5 directories total: root, sub-a, sub-a/deep, sub-b, sub-c — walked once, not twice.
  assert.equal(readdirCalls, 5);
  assert.equal(combined.hits.length, 1);
  assert.equal(combined.hits[0]?.path, 'sub-c/notes.md');
  assert.deepEqual(combined.fileMatches?.map((m) => m.path), ['sub-a/Quarterly Financial Report.md']);

  const chinese = await retrieval.search({ query: '开题报告', folderRoot: root, topK: 8, includeFileMatches: true });
  assert.equal(chinese.hits.length, 0);
  assert.deepEqual(chinese.fileMatches?.map((m) => m.path), ['开题报告.md']);

  const compact = await retrieval.search({ query: 'QuarterlyFinancial', folderRoot: root, topK: 8, includeFileMatches: true });
  assert.deepEqual(compact.fileMatches?.map((m) => m.path), ['sub-a/Quarterly Financial Report.md']);

  const acronym = await retrieval.search({ query: 'qfr', folderRoot: root, topK: 8, includeFileMatches: true });
  assert.deepEqual(acronym.fileMatches?.map((m) => m.path), ['sub-a/Quarterly Financial Report.md']);

  // Un-OCR'd image is still discoverable by filename even though skipped by content search.
  const imageByName = await retrieval.search({ query: 'budget-diagram', folderRoot: root, topK: 8, includeFileMatches: true });
  assert.equal(imageByName.hits.length, 0);
  assert.deepEqual(imageByName.fileMatches?.map((m) => m.path), ['sub-b/budget-diagram.png']);
});

test('Retrieval applies top_k to keyword hits and reports truncation', async () => {
  const retrieval = createRetrieval({
    grep: async () => ({
      files: [{
        path: 'notes/brief.md', totalMatches: 2,
        matches: [
          { line: 4, text: 'first match', ranges: [[0, 5]] },
          { line: 9, text: 'second match', ranges: [[0, 6]] },
        ],
      }],
      truncated: false,
    }),
  });

  const result = await retrieval.search({
    query: 'match',
    folderRoot: '/project',
    topK: 1,
  });

  assert.equal(result.hits.length, 1);
  assert.equal(result.hits[0]?.startLine, 4);
  assert.equal(result.truncated, true);
});

test('Retrieval passes exact scope and source filters to keyword search', async () => {
  let options: ExactSearchOptions | undefined;
  const retrieval = createRetrieval({
    grep: async (_query, _folder, requested) => {
      options = requested;
      return { files: [], truncated: false };
    },
  });

  await retrieval.search({
    query: 'Needle',
    folderRoot: '/project',
    pathPrefix: '/project/research',
    types: ['pdf', 'docx'],
    caseStrict: true,
    wholeWord: true,
  });

  assert.deepEqual(options, {
    caseStrict: true,
    wholeWord: true,
    pathPrefix: '/project/research',
    extensions: ['.pdf', '.docx'],
  });
});

test('keyword retrieval rejects deleted, cancelled, failed, stale, and incomplete prepared sources', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-retrieval-availability-'));
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--eval', `(async () => {
      const fs = require('node:fs');
      const os = require('node:os');
      const path = require('node:path');
      const assert = require('node:assert/strict');
      os.homedir = () => process.env.HOME;
      const { createRetrieval } = await import('./server/retrieval/index.ts');
      const { preparedTextCandidatePath } = await import('./server/conversion-dispatch.ts');
      const { DOCX_COMPLETE_MARKER } = await import('./server/docx.ts');
      const { AUDIO_COMPLETE_MARKER } = await import('./server/audio-transcription.ts');
      const { markCancelled, markFailed, clearRecord } = await import('./server/conversion-status.ts');
      const { closeStateDb } = await import('./server/state-db.ts');
      const { filesystemPath } = await import('./server/filesystem-path.ts');
      const { fileSymlink } = await import('./server/__tests__/filesystem-links.ts');
      const root = path.join(os.homedir(), 'project');
      fs.mkdirSync(root);
      const direct = path.join(root, 'note.md');
      fs.writeFileSync(direct, 'needle');
      let source = direct;
      const retrieval = createRetrieval();
      async function expectCount(count, label) {
        // Runs the real Node grep over these files.
        const result = await retrieval.search({ query: 'needle', folderRoot: root });
        assert.equal(result.hits.length, count, label);
        if (count) assert.equal(result.hits[0].fileName, filesystemPath.absolute(source));
      }
      try {
        await expectCount(1, 'live direct source');
        fs.rmSync(direct);
        await expectCount(0, 'external deletion');
        for (const [name, content] of [
          ['paper.pdf', 'needle<!-- stashbase-pdf-conversion: complete -->'],
          ['draft.docx', 'needle\\n\\n' + DOCX_COMPLETE_MARKER],
        ]) {
          source = path.join(root, name);
          fs.writeFileSync(source, 'source');
          fs.utimesSync(source, 100, 100);
          const prepared = preparedTextCandidatePath(source);
          fs.mkdirSync(path.dirname(prepared), { recursive: true });
          fs.writeFileSync(prepared, content);
          fs.utimesSync(prepared, 200, 200);
          await expectCount(1, name + ' current preparation');
          markCancelled(source);
          await expectCount(0, name + ' cancelled preparation');
          clearRecord(source);
          markFailed(source, 'conversion failed');
          await expectCount(0, name + ' failed preparation');
          clearRecord(source);
          fs.utimesSync(source, 300, 300);
          await expectCount(0, name + ' source newer than preparation');
          fs.utimesSync(source, 100, 100);
          fs.writeFileSync(prepared, 'partial output');
          await expectCount(0, name + ' incomplete preparation');
          fs.writeFileSync(prepared, content);
          fs.rmSync(prepared);
          await expectCount(0, name + ' missing preparation');
        }
        source = path.join(root, 'photo.png');
        fs.writeFileSync(source, 'image fixture');
        assert.equal(preparedTextCandidatePath(source), null);
        await expectCount(0, 'standalone images are excluded from retrieval');
        source = path.join(root, 'clip.mp3');
        fs.writeFileSync(source, 'audio fixture');
        assert.equal(preparedTextCandidatePath(source), null);
        await expectCount(0, 'unsupported media is excluded from retrieval');
        source = path.join(root, 'clip.wav');
        fs.writeFileSync(source, 'audio fixture');
        fs.utimesSync(source, 100, 100);
        const wavPrepared = preparedTextCandidatePath(source);
        assert.notEqual(wavPrepared, null);
        await expectCount(0, 'untranscribed audio is excluded from retrieval');
        fs.mkdirSync(path.dirname(wavPrepared), { recursive: true });
        fs.writeFileSync(wavPrepared, '[00:02] needle\\n\\n' + AUDIO_COMPLETE_MARKER);
        fs.utimesSync(wavPrepared, 200, 200);
        await expectCount(1, 'transcribed audio is included in retrieval');
        fs.rmSync(wavPrepared);
        await expectCount(0, 'deleted audio transcript is excluded from retrieval');
        source = path.join(root, '.private', 'hidden.md');
        fs.mkdirSync(path.dirname(source));
        fs.writeFileSync(source, 'needle');
        await expectCount(0, 'hidden directory');
        const outside = path.join(os.homedir(), 'outside.md');
        fs.writeFileSync(outside, 'needle');
        source = path.join(root, 'link.md');
        if (fileSymlink(outside, source, { diagnostic: console.log })) await expectCount(0, 'symlink outside project');
      } finally { closeStateDb(); }
    })().catch((error) => { console.error(error); process.exitCode = 1; });`], {
      cwd: path.resolve(import.meta.dirname, '../..'), encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HOME: home, USERPROFILE: home, STASHBASE_LOCAL_DATA_ROOT: path.join(home, 'data') },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
