import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ENCRYPTED_PPTX_FIXTURE,
  SAMPLE_PNG,
  samplePptxFixture,
} from './__tests__/pptx-fixtures.ts';
import {
  pptxAgentText,
  pptxFilePreviewFromBuffer,
  pptxFilePreviewFromPath,
  projectPptxMarkdown,
  readPptxFilePreview,
  readPptxMediaAsync,
} from './pptx-preview.ts';
import { DIRECTORY_LINK, fileSymlink } from './__tests__/filesystem-links.ts';
import { registerProjectFolderAsync, runWithFolderRoot } from './folder.ts';
import { readProjectFile } from './project-file-reader.ts';
import { grepFolder } from './retrieval/grep.ts';
import { createRetrieval } from './retrieval/index.ts';
import {
  externalFileGrant,
  readExternalPptxPreviewAsync,
  registerExternalFile,
  revokeExternalFile,
} from './external-files.ts';

function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pptx-'));
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('parses ordered slides, bullets, tables, SmartArt, speaker notes, and image metadata', async () => {
  const bytes = samplePptxFixture();
  const preview = await pptxFilePreviewFromBuffer(bytes, 'decks/roadmap.pptx');
  assert.equal(preview.kind, 'pptx');
  assert.equal(preview.presentation.slideCount, 2);
  assert.equal(preview.presentation.slides.length, 2);

  // Slide order follows presentation.xml (slide10 first, then slide2).
  const [first, second] = preview.presentation.slides;
  assert.equal(first.number, 1);
  assert.equal(first.title, 'Q4 Launch Roadmap');
  assert.deepEqual(first.blocks, [
    { kind: 'paragraph', text: 'Ship native PPTX reader', bullet: true },
    { kind: 'paragraph', text: 'Keyword search & slide jump', level: 1, bullet: true },
  ]);
  assert.equal(first.notes, 'Remember to mention Aurora milestone dates.');
  assert.deepEqual(first.images, [
    {
      id: 'ppt/media/chart.png',
      name: 'Architecture diagram',
      alt: 'System architecture overview',
      supported: true,
    },
    {
      id: 'ppt/media/legacy.emf',
      name: 'Legacy vector',
      supported: false,
    },
  ]);

  assert.equal(second.number, 2);
  assert.equal(second.title, 'Budget Summary');
  assert.deepEqual(second.blocks, [
    {
      kind: 'table',
      rows: [
        ['Region', 'Target'],
        ['Rotterdam', '420k'],
      ],
    },
    { kind: 'paragraph', text: 'Phase Alpha Discovery', bullet: true },
    { kind: 'paragraph', text: 'Phase Beta Rollout', bullet: true },
  ]);
});

test('rejects encrypted Compound File and malformed PPTX archives cleanly', async () => {
  const encrypted = await pptxFilePreviewFromBuffer(ENCRYPTED_PPTX_FIXTURE, 'locked.pptx');
  assert.equal(encrypted.kind, 'invalid-pptx');
  assert.match(encrypted.message ?? '', /password-protected|older PowerPoint/i);

  const corrupt = await pptxFilePreviewFromBuffer(Buffer.from('not a zip file'), 'broken.pptx');
  assert.equal(corrupt.kind, 'invalid-pptx');
});

test('extracts a single embedded raster image on demand and rejects unsupported or traversal entries', async () => {
  await withTempDir(async (dir) => {
    const filePath = path.join(dir, 'deck.pptx');
    fs.writeFileSync(filePath, samplePptxFixture());

    const png = await readPptxMediaAsync(filePath, 'ppt/media/chart.png');
    assert.ok(png);
    assert.equal(png.mime, 'image/png');
    assert.equal(png.bytes.equals(SAMPLE_PNG), true);

    // Non-raster EMF entry fails magic-byte validation.
    assert.equal(await readPptxMediaAsync(filePath, 'ppt/media/legacy.emf'), null);
    // Traversal / non-media entries are refused.
    assert.equal(await readPptxMediaAsync(filePath, 'ppt/presentation.xml'), null);
    assert.equal(await readPptxMediaAsync(filePath, '../secret.png'), null);
  });
});

test('projects deterministic Markdown with exact slide-to-line coordinates for read_file and keyword search', async () => {
  await withTempDir(async (dir) => {
    const folder = fs.realpathSync(dir);
    const deckAbs = path.join(folder, 'decks', 'roadmap.pptx');
    fs.mkdirSync(path.dirname(deckAbs), { recursive: true });
    fs.writeFileSync(deckAbs, samplePptxFixture());

    const preview = await pptxFilePreviewFromPath(deckAbs, 'decks/roadmap.pptx');
    assert.equal(preview.kind, 'pptx');
    const projection = projectPptxMarkdown('roadmap.pptx', preview.presentation);
    assert.equal(projection.content, pptxAgentText('roadmap.pptx', preview.presentation));
    assert.match(projection.content, /## Slide 1: Q4 Launch Roadmap/);
    assert.match(projection.content, /### Speaker Notes/);
    assert.match(projection.content, /\| Rotterdam \| 420k \|/);

    // Verify grepFolder returns exact slide numbers and read_file line numbers.
    const notesHit = await grepFolder('Aurora', folder, { caseStrict: false, wholeWord: false });
    assert.equal(notesHit.files.length, 1);
    assert.equal(notesHit.files[0].path, 'decks/roadmap.pptx');
    assert.equal(notesHit.files[0].matches[0].slide, 1);
    const matchedLine = notesHit.files[0].matches[0].line;
    assert.equal(projection.lines[matchedLine - 1]?.text.includes('Aurora'), true);

    // Multi-term AND across slide table + SmartArt on Slide 2.
    const slide2Hit = await grepFolder('Rotterdam Beta', folder, {
      caseStrict: false,
      wholeWord: false,
    });
    assert.equal(slide2Hit.files.length, 1);
    assert.ok(slide2Hit.files[0].matches.every((m) => m.slide === 2));

    // Search type category filtering includes `pptx` and excludes it when searching only `notes`.
    const retrieval = createRetrieval();
    const pptxOnly = await retrieval.search({ query: 'Rotterdam', folderRoot: folder, types: ['pptx'] });
    assert.equal(pptxOnly.hits.length, 1);
    assert.equal(pptxOnly.hits[0].slide, 2);
    assert.equal(pptxOnly.hits[0].heading, 'Slide 2');
    assert.equal(pptxOnly.hits[0].startLine, slide2Hit.files[0].matches[0].line);

    const notesOnly = await retrieval.search({ query: 'Rotterdam', folderRoot: folder, types: ['notes'] });
    assert.equal(notesOnly.hits.length, 0);

    // readProjectFile returns Markdown with line windows aligned to grep line numbers.
    await registerProjectFolderAsync(folder);
    const read = await readProjectFile(deckAbs);
    assert.equal(read.format, 'pptx-derived-md');
    assert.equal(read.sourceFormat, 'pptx');
    assert.equal(read.derived, true);
    assert.equal(read.content, projection.content);

    const windowed = await readProjectFile(deckAbs, { offset: matchedLine, limit: 1 });
    assert.equal(windowed.partial, true);
    assert.match(windowed.content, /Aurora/);
  });
});

test('supports external dropped .pptx files without copying into a project', async () => {
  await withTempDir(async (projectDir) => {
    await withTempDir(async (externalDir) => {
      const projectRoot = fs.realpathSync(projectDir);
      const externalFile = path.join(fs.realpathSync(externalDir), 'shared.pptx');
      fs.writeFileSync(externalFile, samplePptxFixture());

      await registerProjectFolderAsync(projectRoot);
      const opened = await runWithFolderRoot(projectRoot, () => registerExternalFile('win-pptx', externalFile));
      assert.equal(opened.kind, 'external');
      assert.equal(opened.format, 'pptx');
      try {
        const grant = externalFileGrant(opened.token, 'win-pptx');
        assert.ok(grant);
        const preview = await readExternalPptxPreviewAsync(grant);
        assert.ok(preview && preview.kind === 'pptx');
        assert.equal(preview.presentation.slideCount, 2);
      } finally {
        revokeExternalFile(opened.token, 'win-pptx');
      }
    });
  });
});

// The leaf check alone misses a linked intermediate directory: the deck is a
// regular file, but it lives outside the project. Directory links need no
// privilege (junctions on Windows), so this runs on every platform.
test('pptx preview refuses decks reached through a linked directory outside the project', async (t) => {
  await withTempDir(async (projectDir) => {
    await withTempDir(async (outsideDir) => {
      const projectRoot = fs.realpathSync(projectDir);
      const outside = fs.realpathSync(outsideDir);
      fs.writeFileSync(path.join(outside, 'secret.pptx'), samplePptxFixture());
      fs.symlinkSync(outside, path.join(projectRoot, 'linked'), DIRECTORY_LINK);
      fs.mkdirSync(path.join(projectRoot, 'real'));
      fs.writeFileSync(path.join(projectRoot, 'real', 'deck.pptx'), samplePptxFixture());
      fs.symlinkSync(path.join(projectRoot, 'real'), path.join(projectRoot, 'inside-link'), DIRECTORY_LINK);

      await registerProjectFolderAsync(projectRoot);
      const escaped = await runWithFolderRoot(projectRoot, () => readPptxFilePreview('linked/secret.pptx'));
      assert.equal(escaped.kind, 'symlink');
      assert.equal('presentation' in escaped, false);

      const escapedMissing = await runWithFolderRoot(projectRoot, () => readPptxFilePreview('linked/missing.pptx'));
      assert.equal(escapedMissing.kind, 'symlink');
      assert.equal('presentation' in escapedMissing, false);

      // A linked directory that stays inside the project keeps working, the
      // same containment rule the CSV table route already applies.
      const contained = await runWithFolderRoot(projectRoot, () => readPptxFilePreview('inside-link/deck.pptx'));
      assert.equal(contained.kind, 'pptx');

      if (fileSymlink('missing.pptx', path.join(projectRoot, 'dangling.pptx'), t)) {
        const dangling = await runWithFolderRoot(projectRoot, () => readPptxFilePreview('dangling.pptx'));
        assert.equal(dangling.kind, 'symlink');
      }
    });
  });
});
