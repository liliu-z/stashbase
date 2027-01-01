import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DIRECT_TEXT_EXTENSIONS,
  FILE_FORMAT_REGISTRY,
  IMAGE_SOURCE_EXTENSIONS,
  NOTE_EXTENSIONS,
  PLAIN_TEXT_EXTENSIONS,
  STRUCTURED_DATA_EXTENSIONS,
  TRANSCRIBABLE_MEDIA_EXTENSIONS,
  VIEWABLE_FILE_EXTENSIONS,
  fileCapabilitiesForPath,
  hasOnDemandDerivedSupport,
  isExternalFileViewerFormat,
  isGenericTextSearchCandidatePath,
  isKnownBinaryPath,
  isSearchableProjectFile,
  isTranscribableMediaPath,
  viewerFormatOfPath,
} from '../shared/file-formats.ts';
import {
  detectEditableTextFormat,
  detectFormat,
  detectViewerFormat,
  isConvertibleSource,
  isDocxFile,
  isNoteName,
  isPptxFile,
  isSearchableCandidateName,
  isSpreadsheetFile,
  matchNoteStem,
  searchExtensionsForTypes,
} from './format.ts';
import { hasCompatibleRenameExtension } from './routes/file-mutations.ts';

test('JSON is direct readable text without acquiring note or conversion behavior', () => {
  assert.ok(STRUCTURED_DATA_EXTENSIONS.includes('json'));
  assert.ok(DIRECT_TEXT_EXTENSIONS.includes('json'));
  assert.ok(VIEWABLE_FILE_EXTENSIONS.includes('json'));
  assert.equal((NOTE_EXTENSIONS as readonly string[]).includes('json'), false);
  assert.equal(detectFormat('nested/data.JSON'), 'json');
  assert.equal(detectFormat('C:\\Library\\nested\\data.JsOn'), 'json');
  assert.equal(isNoteName('data.json'), false);
  assert.equal(matchNoteStem('data.json'), null);
  assert.equal(isConvertibleSource('data.json'), false);
});

test('TXT is editable direct text without acquiring note-bundle behavior', () => {
  assert.ok(PLAIN_TEXT_EXTENSIONS.includes('txt'));
  assert.ok(DIRECT_TEXT_EXTENSIONS.includes('txt'));
  assert.ok(VIEWABLE_FILE_EXTENSIONS.includes('txt'));
  assert.equal((NOTE_EXTENSIONS as readonly string[]).includes('txt'), false);
  assert.equal(detectFormat('nested/readme.TXT'), 'txt');
  assert.equal(isNoteName('readme.txt'), false);
  assert.equal(matchNoteStem('readme.txt'), null);
  assert.equal(isConvertibleSource('readme.txt'), false);
});

test('JSON keeps its extension without regressing Markdown and HTML cross-format renames', () => {
  assert.equal(hasCompatibleRenameExtension('json', 'json', 'renamed.JSON'), true);
  assert.equal(hasCompatibleRenameExtension('json', 'json', 'renamed.html'), false);
  assert.equal(hasCompatibleRenameExtension('md', 'md', 'renamed.html'), true);
  assert.equal(hasCompatibleRenameExtension('html', 'html', 'renamed.md'), true);
  assert.equal(hasCompatibleRenameExtension('txt', 'txt', 'renamed.TXT'), true);
  assert.equal(hasCompatibleRenameExtension('txt', 'txt', 'renamed.md'), false);
});

test('TXT is case-insensitive direct text in the notes search category without note-bundle semantics', () => {
  assert.ok(PLAIN_TEXT_EXTENSIONS.includes('txt'));
  assert.ok(DIRECT_TEXT_EXTENSIONS.includes('txt'));
  assert.ok(VIEWABLE_FILE_EXTENSIONS.includes('txt'));
  assert.equal((NOTE_EXTENSIONS as readonly string[]).includes('txt'), false);
  assert.equal(detectFormat('notes/plain.txt'), 'txt');
  assert.equal(detectFormat('notes/MIXED.TxT'), 'txt');
  assert.equal(isNoteName('plain.txt'), false);
  assert.equal(matchNoteStem('plain.txt'), null);
  assert.equal(isConvertibleSource('plain.txt'), false);
  assert.ok(searchExtensionsForTypes(['notes'])?.includes('.txt'));
  assert.equal(searchExtensionsForTypes(['data'])?.includes('.txt'), false);
  for (const ext of ['.json', '.csv', '.tsv', '.xlsx', '.ods']) {
    assert.ok(searchExtensionsForTypes(['data'])?.includes(ext), `data search category should include ${ext}`);
  }
});

test('TXT keeps its extension across rename compatibility checks', () => {
  assert.equal(hasCompatibleRenameExtension('txt', 'txt', 'renamed.TXT'), true);
  assert.equal(hasCompatibleRenameExtension('txt', 'txt', 'renamed.md'), false);
});

test('FILE_FORMAT_REGISTRY is the single source of truth across server and renderer format queries', () => {
  // No duplicate extension across registry rows.
  const seen = new Set<string>();
  for (const row of FILE_FORMAT_REGISTRY) {
    for (const ext of row.extensions) {
      assert.equal(seen.has(ext), false, `duplicate extension in FILE_FORMAT_REGISTRY: ${ext}`);
      seen.add(ext);
    }
  }

  // Server predicates and shared capability lookups agree across every major format.
  assert.equal(fileCapabilitiesForPath('tables/model.xlsx')?.searchCategory, 'data');
  assert.equal(fileCapabilitiesForPath('tables/model.ods')?.searchKind, 'spreadsheet');
  assert.equal(isSpreadsheetFile('tables/model.xlsx'), true);
  for (const ext of IMAGE_SOURCE_EXTENSIONS) {
    assert.ok(
      VIEWABLE_FILE_EXTENSIONS.includes(ext),
      `VIEWABLE_FILE_EXTENSIONS should include image extension ${ext}`,
    );
  }
  assert.equal(isSpreadsheetFile('tables/~$model.xlsx'), false);
  assert.equal(isDocxFile('docs/~$report.docx'), false);
  assert.equal(isPptxFile('decks/q4.pptx'), true);
  assert.equal(isPptxFile('decks/~$q4.pptx'), false);
  assert.equal(viewerFormatOfPath('decks/q4.pptx'), 'pptx');
  assert.equal(viewerFormatOfPath('decks/~$q4.pptx'), 'generic');
  assert.equal(isExternalFileViewerFormat('pptx'), true);
  assert.equal(isSearchableProjectFile('decks/q4.pptx'), true);
  assert.equal(isSearchableProjectFile('decks/~$q4.pptx'), false);
  assert.equal(isSearchableCandidateName('decks/q4.pptx'), true);
  assert.equal(isConvertibleSource('decks/q4.pptx'), false);
  assert.deepEqual(searchExtensionsForTypes(['pptx']), ['.pptx']);
  assert.equal(viewerFormatOfPath('docs/~$report.docx'), 'generic');
  assert.equal(detectViewerFormat('docs/~$report.docx'), null);
  assert.equal(isSearchableProjectFile('tables/model.xlsx'), true);
  assert.equal(isSearchableProjectFile('tables/sheet.ods'), true);
  assert.equal(isSearchableProjectFile('tables/~$model.xlsx'), false);
  assert.equal(isSearchableProjectFile('src/index.ts'), true);
  assert.equal(isSearchableProjectFile('circuits/Buckconvertv2.kicad_sch'), true);
  assert.equal(isSearchableProjectFile('Makefile'), true);
  assert.equal(isSearchableProjectFile('archives/bundle.zip'), false);
  assert.equal(isSearchableProjectFile('legacy/old.doc'), false);
  assert.equal(isSearchableProjectFile('photos/board.png'), false);
  assert.equal(isGenericTextSearchCandidatePath('circuits/Buckconvertv2.kicad_sch'), true);
  assert.equal(isGenericTextSearchCandidatePath('Makefile'), true);
  assert.equal(isGenericTextSearchCandidatePath('notes/plan.md'), false);
  assert.equal(isGenericTextSearchCandidatePath('archives/bundle.zip'), false);
  assert.equal(isGenericTextSearchCandidatePath('legacy/old.doc'), false);
  assert.equal(isGenericTextSearchCandidatePath('tables/~$model.xlsx'), false);
  assert.equal(isKnownBinaryPath('archives/bundle.zip'), true);
  assert.equal(isKnownBinaryPath('circuits/Buckconvertv2.kicad_sch'), false);
  assert.equal(isSearchableCandidateName('tables/model.xlsx'), true);
  assert.equal(isSearchableCandidateName('tables/clients.csv'), true);
  assert.equal(isSearchableCandidateName('tables/~$model.xlsx'), false);
  assert.equal(isSearchableCandidateName('circuits/Buckconvertv2.kicad_sch'), false);
  assert.equal(isSearchableCandidateName('clips/audio.mp3'), true);
  assert.equal(detectEditableTextFormat('tables/clients.csv'), 'csv');
  assert.equal(detectEditableTextFormat('tables/model.xlsx'), null);
  assert.ok(TRANSCRIBABLE_MEDIA_EXTENSIONS.includes('wav'));
  assert.ok(TRANSCRIBABLE_MEDIA_EXTENSIONS.includes('mp3'));
  assert.ok(TRANSCRIBABLE_MEDIA_EXTENSIONS.includes('m4a'));
  assert.ok(TRANSCRIBABLE_MEDIA_EXTENSIONS.includes('mp4'));
  assert.equal(isTranscribableMediaPath('recordings/interview.WAV'), true);
  assert.equal(isTranscribableMediaPath('recordings/interview.mp3'), true);
  assert.equal(isTranscribableMediaPath('recordings/workshop.mp4'), true);
  assert.equal(isTranscribableMediaPath('notes/summary.md'), false);
  assert.equal(hasOnDemandDerivedSupport('recordings/interview.wav'), true);
  assert.equal(hasOnDemandDerivedSupport('recordings/interview.mp3'), true);
  assert.equal(hasOnDemandDerivedSupport('recordings/workshop.mp4'), true);
  assert.equal(fileCapabilitiesForPath('recordings/interview.wav')?.id, 'audio-video');
  assert.equal(fileCapabilitiesForPath('recordings/interview.wav')?.preparation, 'on-demand');
  assert.equal(fileCapabilitiesForPath('recordings/interview.wav')?.searchKind, 'on-demand');
  assert.equal(fileCapabilitiesForPath('recordings/interview.mp3')?.id, 'audio-video');
  assert.equal(fileCapabilitiesForPath('recordings/interview.mp3')?.preparation, 'on-demand');
  assert.equal(fileCapabilitiesForPath('recordings/interview.mp3')?.searchKind, 'on-demand');
  assert.equal(isConvertibleSource('recordings/interview.wav'), false);
  assert.equal(isConvertibleSource('recordings/interview.mp3'), false);
});
